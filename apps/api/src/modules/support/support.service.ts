import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { SupportRepository } from './support.repository';
import { SELF_SERVICE_ROLES, SupportAuthorizationService } from './support-authorization.service';
import { SupportSlaService } from './support-sla.service';
import { SupportTicketPriority } from '@prisma/client';
import type { JwtUser } from '../../common/types/auth.types';
import { ListSupportTicketsQueryDto } from './dto/list-support-tickets-query.dto';
import { SupportNotificationService } from './support-notification.service';

@Injectable()
export class SupportService {
  constructor(
    private readonly repository: SupportRepository,
    private readonly authService: SupportAuthorizationService,
    private readonly slaService: SupportSlaService,
    @Optional() private readonly notifier?: SupportNotificationService,
  ) {}

  async createTicket(actor: JwtUser, data: any) {
    await this.authService.assertCanCreateTicket(actor, data.affectedUserId, data.affectedEmployeeId);
    // Chamado de funcionario sempre fica em nome dele: e assim que ele o encontra e acompanha na lista.
    if (actor.role === 'FUNCIONARIO' || SELF_SERVICE_ROLES.includes(actor.role)) data = { ...data, affectedUserId: actor.sub };

    const ticketNumber = await this.repository.generateTicketNumber();
    
    let initialPriority: SupportTicketPriority = SupportTicketPriority.NORMAL;
    if (data.priority) {
      initialPriority = data.priority;
    } else if (data.impact?.includes('toda empresa') || data.impact?.includes('perda de dados') || data.category === 'SECURITY') {
      initialPriority = SupportTicketPriority.CRITICAL;
    } else if (data.impact?.includes('Alguns usuários')) {
      initialPriority = SupportTicketPriority.HIGH;
    } else if (data.category === 'FEATURE_REQUEST') {
      initialPriority = SupportTicketPriority.LOW;
    }

    const { firstResponseDueAt, resolutionDueAt } = this.slaService.calculateDueDates(initialPriority);

    const ticket = await this.repository.createTicket({
      ...data,
      ticketNumber,
      companyId: actor.companyId,
      createdByUserId: actor.sub,
      priority: initialPriority,
      firstResponseDueAt,
      resolutionDueAt,
      source: 'AUTHENTICATED'
    });

    await this.repository.createEvent({
      ticketId: ticket.id,
      actorUserId: actor.sub,
      eventType: 'TICKET_CREATED',
      metadata: { source: 'WEB_APP', category: data.category }
    });

    return this.serializeTicket(ticket);
  }

  async listTickets(actor: JwtUser, query?: ListSupportTicketsQueryDto) {
    const baseWhere = await this.authService.buildTicketListWhere(actor);
    const where: any = { ...baseWhere };

    if (query?.status) where.status = query.status;
    if (query?.priority) where.priority = query.priority;
    if (query?.category) where.category = query.category;
    // companyId sempre vem do token para clientes. Apenas DEV pode consultar o
    // atendimento de outra empresa no painel de plataforma.
    if (query?.companyId && actor.role === 'DEV') where.companyId = query.companyId;
    if (query?.search) {
      const searchConditions = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
        { ticketNumber: { contains: query.search, mode: 'insensitive' } },
      ];
      if (where.OR) {
        where.AND = [
          { OR: where.OR },
          { OR: searchConditions },
        ];
        delete where.OR;
      } else {
        where.OR = searchConditions;
      }
    }

    return this.repository.findTickets(where);
  }

  async listPlatformTickets(actor: JwtUser, query?: ListSupportTicketsQueryDto) {
    this.authService.assertCanViewPlatformSupport(actor);
    const where: any = {};
    if (query?.status) where.status = query.status;
    if (query?.priority) where.priority = query.priority;
    if (query?.category) where.category = query.category;
    if (query?.companyId) where.companyId = query.companyId;
    if (query?.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
        { ticketNumber: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    return this.repository.findTickets(where);
  }

  async getTicket(actor: JwtUser, id: string) {
    const isPlatformUser = actor.role === 'DEV' || actor.role === 'COMERCIAL';
    const ticket = isPlatformUser 
      ? await this.repository.findPlatformTicketById(id)
      : await this.repository.findClientTicketById(id, actor.companyId);

    if (!ticket) throw new NotFoundException('Chamado não encontrado.');
    await this.authService.assertCanViewTicket(actor, ticket);
    return ticket;
  }

  async addMessage(actor: JwtUser, id: string, message: string, visibility: 'PUBLIC' | 'INTERNAL' = 'PUBLIC') {
    const ticket = await this.getTicket(actor, id);
    if (visibility === 'INTERNAL') {
      this.authService.assertCanCreateInternalNote(actor);
    } else {
      await this.authService.assertCanReplyTicket(actor, ticket);
    }

    const msg = await this.repository.createMessage({
      ticketId: id,
      authorUserId: actor.sub,
      message,
      visibility,
      authorName: actor.name,
      authorEmail: actor.email
    });

    await this.repository.createEvent({
      ticketId: id,
      actorUserId: actor.sub,
      eventType: visibility === 'PUBLIC' ? 'PUBLIC_REPLY' : 'INTERNAL_NOTE',
    });

    const updateData: any = {};
    if (visibility === 'PUBLIC') {
      if (actor.role === 'DEV' || actor.role === 'COMERCIAL') {
        updateData.lastDevReplyAt = new Date();
        if (!ticket.firstRespondedAt) updateData.firstRespondedAt = new Date();
        if (ticket.status === 'NEW' || ticket.status === 'TRIAGE') updateData.status = 'IN_PROGRESS';
      } else {
        updateData.lastCustomerReplyAt = new Date();
      }
    }
    
    if (Object.keys(updateData).length > 0) {
      await this.repository.updateTicket(id, updateData);
    }
    if (visibility === 'PUBLIC' && (actor.role === 'DEV' || actor.role === 'COMERCIAL')) await this.notifier?.notifyPlatformReply(id);

    return msg;
  }

  async closeTicket(actor: JwtUser, id: string) {
    const ticket = await this.getTicket(actor, id);
    await this.authService.assertCanCloseTicket(actor, ticket);

    await this.repository.updateTicket(id, {
      status: 'CLOSED',
      closedAt: new Date()
    });

    await this.repository.createEvent({
      ticketId: id,
      actorUserId: actor.sub,
      eventType: 'TICKET_CLOSED',
    });
    if (actor.role === 'DEV') await this.notifier?.notifyStatusChange(id, 'CLOSED');
  }

  async reopenTicket(actor: JwtUser, id: string) {
    const ticket = await this.getTicket(actor, id);
    await this.authService.assertCanCloseTicket(actor, ticket);

    await this.repository.updateTicket(id, {
      status: 'IN_PROGRESS',
      closedAt: null,
      resolvedAt: null
    });

    await this.repository.createEvent({
      ticketId: id,
      actorUserId: actor.sub,
      eventType: 'TICKET_REOPENED',
    });
  }

  private serializeTicket(ticket: any) {
    const serializeAttachment = (attachment: any) => ({
      ...attachment,
      sizeBytes: Number(attachment.sizeBytes ?? 0),
    });
    return {
      ...ticket,
      attachments: (ticket.attachments ?? []).map(serializeAttachment),
      messages: (ticket.messages ?? []).map((message: any) => ({
        ...message,
        attachments: (message.attachments ?? []).map(serializeAttachment),
      })),
    };
  }
}
