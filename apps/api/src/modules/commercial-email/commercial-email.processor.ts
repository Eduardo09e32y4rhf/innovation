import { Process, Processor } from '@nestjs/bull';
import { Job } from 'bull';
import { Injectable, Logger } from '@nestjs/common';
import { EmailRecipientStatus } from '@prisma/client';
import { outboundFetch } from '../../common/http/outbound';
import { PrismaService } from '../../database/prisma.service';
import { escapeHtml, layout } from '../mail/mail-templates';

function firstNameFromEmail(email: string) {
  const localPart = email.split('@')[0] ?? '';
  const firstPart = localPart.split(/[._+-]/)[0]?.replace(/\d.*$/, '') || localPart;
  return firstPart ? firstPart.charAt(0).toLocaleUpperCase('pt-BR') + firstPart.slice(1) : 'Olá';
}

@Injectable()
@Processor('commercial-email')
export class CommercialEmailProcessor {
  private readonly logger = new Logger(CommercialEmailProcessor.name);
  constructor(private readonly prisma: PrismaService) {}

  @Process('send-commercial-email')
  async send(job: Job<{ recipientId: string; rawToken?: string }>) {
    const recipient = await this.prisma.emailRecipient.findUnique({ where: { id: job.data.recipientId }, include: { campaign: true } });
    if (!recipient || recipient.status !== EmailRecipientStatus.QUEUED) return;
    const origin = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://innovationia.com.br').replace(/\/$/, '');
    const trialUrl = job.data.rawToken ? `${origin}/teste/${encodeURIComponent(job.data.rawToken)}` : origin;
    const unsubscribeUrl = `${origin}/api/commercial/email/unsubscribe?e=${encodeURIComponent(recipient.email)}`;
    const name = firstNameFromEmail(recipient.email);
    const text = recipient.campaign.bodyText.replace(/\{\s*Nome\s*\}/gi, name).replace(/\{\s*Link(?:\s+de\s+)?Teste\s*\}/gi, trialUrl);
    const safeBody = escapeHtml(recipient.campaign.bodyText)
      .replace(/\{\s*Nome\s*\}/gi, escapeHtml(name))
      .replace(/\{\s*Link(?:\s+de\s+)?Teste\s*\}/gi, `<a href="${escapeHtml(trialUrl)}">${escapeHtml(trialUrl)}</a>`)
      .replace(/\r?\n/g, '<br>');
    const html = recipient.campaign.type === 'TRIAL_INVITE'
      ? layout('Você foi convidado para conhecer a Innovation', `<p>Olá, ${escapeHtml(name)}!</p><p>A Innovation RH Connect ajuda empresas a organizar seu processo de recrutamento e seleção em um só lugar. Este convite dá acesso a um período de teste gratuito de 30 dias.</p><div style="background:#f8f5fc;border-left:4px solid #8b00c5;padding:14px 16px;margin:20px 0"><strong>Como começar</strong><ol style="padding-left:20px;margin-bottom:0"><li>Use o botão para validar seu convite.</li><li>Continue para o cadastro da empresa.</li><li>Informe o e-mail que recebeu este convite e conclua seus dados para ativar o teste.</li></ol></div><div style="margin-top:24px">${safeBody}</div>`, { label: 'Validar convite e fazer cadastro', url: trialUrl })
      : layout(recipient.campaign.subject, `<div style="line-height:1.6">${safeBody}</div>`);
    const htmlWithUnsubscribe = html.replace('</body>', `<p style="text-align:center;font-size:11px;color:#777">N\u00e3o deseja receber mensagens? <a href="${escapeHtml(unsubscribeUrl)}">Descadastrar</a></p></body>`);
    try {
      if (!process.env.RESEND_API_KEY || !process.env.MAIL_FROM) throw new Error('RESEND_API_KEY e MAIL_FROM precisam estar configurados para campanhas.');
      const response = await outboundFetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `campaign-${recipient.campaignId}-recipient-${recipient.id}` }, body: JSON.stringify({ from: process.env.MAIL_FROM, to: [recipient.email], subject: recipient.campaign.subject, html: htmlWithUnsubscribe, text: `${text}\n\n${recipient.campaign.type === 'TRIAL_INVITE' ? `Innovation RH Connect ajuda empresas a organizar recrutamento e seleção. Valide seu convite e continue para o cadastro da empresa usando este e-mail.\n${trialUrl}\n\n` : ''}Descadastrar: ${unsubscribeUrl}` }) }, { timeoutMs: 12_000 });
      const result: any = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`Resend ${response.status}: ${String(result.message ?? 'falha no envio').slice(0, 240)}`);
      const now = new Date();
      await this.prisma.emailRecipient.update({ where: { id: recipient.id }, data: { status: EmailRecipientStatus.SENT, resendEmailId: result.id ?? null, sentAt: now } });
      if (recipient.campaign.type === 'TRIAL_INVITE') await this.prisma.trialInvite.upsert({ where: { email: recipient.email }, update: { lastInviteSentAt: now }, create: { email: recipient.email, lastInviteSentAt: now } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const maxAttempts = Number(job.opts.attempts ?? 1);
      if (job.attemptsMade + 1 >= maxAttempts) await this.prisma.emailRecipient.update({ where: { id: recipient.id }, data: { status: EmailRecipientStatus.FAILED, error: message.slice(0, 500) } });
      this.logger.error(`Falha no envio do convite ${recipient.id}: ${message}`);
      throw error;
    }
  }
}
