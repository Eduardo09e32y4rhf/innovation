import { admissionPrefill } from './candidate-account.rules';
import { onboardingTasksFromDocs } from './onboarding-from-hire';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

const PUBLIC_JOB_SELECT = {
  id: true,
  title: true,
  description: true,
  translations: true,
  location: true,
  employmentType: true,
  salaryRange: true,
  benefits: true,
  requirements: true,
  department: true,
  workMode: true,
  seniority: true,
  openings: true,
  salaryMin: true,
  salaryMax: true,
  salaryHidden: true,
  pcd: true,
  deadline: true,
  createdAt: true,
  updatedAt: true,
  companyId: true,
} satisfies Prisma.JobSelect;

const PUBLIC_COMPANY_SELECT = { id: true, name: true, slug: true, logoUrl: true, primaryColor: true, city: true, state: true };
const ACTIVE_COMPANY: Prisma.CompanyWhereInput = {
  isActive: true,
  status: 'ACTIVE',
  billingStatus: { notIn: ['CANCELED', 'PENDING_PAYMENT'] },
};
/** Empresa que pode publicar vagas: ativa, sem pendencia de pagamento e com o modulo de recrutamento. */
const PUBLIC_JOB_COMPANY: Prisma.CompanyWhereInput = { ...ACTIVE_COMPANY, activeModules: { has: 'recruitment' } };

const openJob = () => ({
  status: 'OPEN' as const,
  OR: [{ deadline: null }, { deadline: { gte: new Date() } }],
});

/** Politica unica de disponibilidade: catalogo, empresa, detalhe e candidatura usam esta mesma condicao. */
export const availablePublicJob = () => ({ ...openJob(), isInternal: false, isTest: false, company: PUBLIC_JOB_COMPANY });

/** Vaga encerrada ha menos de 30 dias: continua visivel por link (sem aceitar candidatos) e no painel da empresa. */
const recentlyClosedJob = () => ({ status: { in: ['CLOSED', 'FILLED'] as Array<'CLOSED' | 'FILLED'> }, confidential: false, isInternal: false, isTest: false, closedAt: { gte: new Date(Date.now() - 30 * 86_400_000) }, company: PUBLIC_JOB_COMPANY });

const PUBLIC_QUESTION_SELECT = { id: true, label: true, type: true, required: true, options: true, translations: true } satisfies Prisma.JobQuestionSelect;

@Injectable()
export class JobsRepository {
  constructor(private readonly prisma: PrismaService) {}

  list(companyId: string, jobScope: Prisma.JobWhereInput = {}) {
    return this.prisma.job.findMany({
      where: { companyId, ...jobScope },
      include: { _count: { select: { applications: true, questions: true } } },
      orderBy: { createdAt: 'desc' },
    });
  }

  applicationCountsByJob(companyId: string) {
    return this.prisma.application.groupBy({ by: ['jobId', 'status'], where: { companyId }, _count: true });
  }

  applicationMatchCountsByJob(companyId: string) {
    return this.prisma.application.groupBy({ by: ['jobId', 'matchingFit'], where: { companyId }, _count: true });
  }

  async applicationIdsForRescore(companyId: string, jobId: string, afterId?: string, take = 500) {
    const rows = await this.prisma.application.findMany({
      where: { companyId, jobId, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take,
    });
    return rows.map(({ id }) => id);
  }

  find(companyId: string, id: string) {
    return this.prisma.job.findFirst({
      where: { companyId, id },
      include: { _count: { select: { applications: true } } },
    });
  }

  /**
   * Vagas abertas no mes vs. contratadas. So o plano R&S limita por vaga (a quantidade contratada, 50 ou mais, e o limite
   * mensal; quem quer mais aumenta a quantidade e paga o adicional). Os demais planos nao tem limite de vagas aqui.
   */
  async monthlyJobQuota(companyId: string): Promise<{ limit: number; used: number; extraPrice: number | null } | null> {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { platformPlan: { select: { code: true, includedUnits: true, userMonthlyPrice: true } }, subscription: { select: { seatQuantity: true } } },
    });
    if (company?.platformPlan?.code !== 'RS') return null;
    const limit = Math.max(company.subscription?.seatQuantity ?? 0, company.platformPlan.includedUnits ?? 0);
    const now = new Date();
    const used = await this.prisma.job.count({ where: { companyId, createdAt: { gte: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) } } });
    const extra = Number(company.platformPlan.userMonthlyPrice ?? 0);
    return { limit, used, extraPrice: extra > 0 ? extra : null };
  }

  async titleSources(companyId: string) {
    const [custom, employees, jobs] = await Promise.all([
      this.prisma.companyPosition.findMany({ where: { companyId }, select: { name: true }, take: 500 }),
      this.prisma.employee.findMany({ where: { companyId, position: { not: '' } }, select: { position: true }, distinct: ['position'], take: 500 }),
      this.prisma.job.findMany({ where: { companyId }, select: { title: true, department: true }, orderBy: { createdAt: 'desc' }, take: 300 }),
    ]);
    return { custom, employees, jobs };
  }

  create(companyId: string, data: any) {
    return this.prisma.job.create({ data: { ...data, companyId } });
  }

  update(companyId: string, id: string, data: any) {
    return this.prisma.job.updateMany({ where: { companyId, id }, data });
  }

  delete(companyId: string, id: string) {
    return this.prisma.job.deleteMany({ where: { companyId, id } });
  }

  /** Antes de apagar a vaga de vez: quantos contratados, e os arquivos (curriculos e documentos) a remover do disco. */
  async permanentDeletePlan(companyId: string, jobId: string) {
    const [hired, apps, docs] = await Promise.all([
      this.prisma.application.count({ where: { companyId, jobId, status: 'HIRED' } }),
      this.prisma.application.findMany({ where: { companyId, jobId, resumeUrl: { not: null } }, select: { resumeUrl: true } }),
      this.prisma.recruitmentDocument.findMany({ where: { companyId, application: { jobId } }, select: { fileKey: true } }),
    ]);
    return { hired, resumeKeys: apps.map((row) => row.resumeUrl as string), documentKeys: docs.map((row) => row.fileKey) };
  }

  /** Copia os responsaveis (JobRecruiter) de uma vaga para outra, sem repetir `exceptUserId`. */
  async copyRecruiters(companyId: string, fromJobId: string, toJobId: string, exceptUserId?: string) {
    const rows = await this.prisma.jobRecruiter.findMany({ where: { companyId, jobId: fromJobId, ...(exceptUserId ? { userId: { not: exceptUserId } } : {}) }, select: { userId: true } });
    if (!rows.length) return 0;
    const result = await this.prisma.jobRecruiter.createMany({ data: rows.map((row) => ({ companyId, jobId: toJobId, userId: row.userId, assignedById: exceptUserId ?? null })), skipDuplicates: true });
    return result.count;
  }

  audit(companyId: string, userId: string, action: string, entityId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { companyId, userId, action, entity: 'Job', entityId, metadata: metadata as any } });
  }

  /** RS-D-19: trilha de auditoria de arquivo enviado por candidato (hash, tamanho, IP, user agent, rotulo). */
  auditCandidateUpload(companyId: string, input: { action: string; label: string; entityId: string; sha256: string; size: number; mime: string; ip?: string; userAgent?: string }) {
    return this.prisma.auditLog.create({
      data: { companyId, userId: null, action: input.action, entity: 'Application', entityId: input.entityId, metadata: { label: input.label, sha256: input.sha256, size: input.size, mime: input.mime }, ipAddress: input.ip ?? null, userAgent: input.userAgent?.slice(0, 400) ?? null },
    });
  }

  application(companyId: string, id: string) {
    return this.prisma.application.findFirst({
      where: { companyId, id },
      include: {
        candidate: { include: { admittedEmployee: true } },
        job: true,
      },
    });
  }

  async publicCompany(companyKey: string) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(companyKey);
    return this.prisma.company.findFirst({
      where: {
        ...ACTIVE_COMPANY,
        OR: [{ slug: companyKey }, ...(isUuid ? [{ id: companyKey }] : [])],
      },
      select: PUBLIC_COMPANY_SELECT,
    });
  }

  publicJobs(companyId: string) {
    return this.prisma.job.findMany({
      where: { companyId, ...availablePublicJob(), confidential: false },
      select: PUBLIC_JOB_SELECT,
      orderBy: { createdAt: 'desc' },
    });
  }

  publicJobsCatalog() {
    return this.prisma.job.findMany({
      where: { ...availablePublicJob(), confidential: false },
      select: { ...PUBLIC_JOB_SELECT, company: { select: PUBLIC_COMPANY_SELECT } },
      orderBy: { createdAt: 'desc' },
    });
  }

  publicJob(companyId: string, jobId: string) {
    return this.prisma.job.findFirst({
      where: { companyId, id: jobId, ...availablePublicJob() },
      select: { ...PUBLIC_JOB_SELECT, questions: { select: PUBLIC_QUESTION_SELECT, orderBy: { position: 'asc' } } },
    });
  }

  /** Vaga encerrada recentemente (para mostrar o aviso de encerrada em vez de 404). */
  publicRecentlyClosedById(jobId: string) {
    return this.prisma.job.findFirst({
      where: { id: jobId, ...recentlyClosedJob() },
      select: { ...PUBLIC_JOB_SELECT, closedAt: true, company: { select: { id: true, name: true, slug: true, logoUrl: true, primaryColor: true } } },
    });
  }

  /** Detalhe publico: so campos da lista de permissao (nada de pipelineId, status ou criterios internos). */
  publicJobById(jobId: string) {
    return this.prisma.job.findFirst({
      where: { id: jobId, ...availablePublicJob() },
      select: {
        ...PUBLIC_JOB_SELECT,
        company: { select: { id: true, name: true, slug: true, logoUrl: true, primaryColor: true } },
        questions: { select: PUBLIC_QUESTION_SELECT, orderBy: { position: 'asc' } },
      },
    });
  }

  /** Uso interno da candidatura: precisa dos criterios (knockout/scoreRule), que nunca saem pela API publica. */
  jobForApplication(jobId: string) {
    return this.prisma.job.findFirst({
      where: { id: jobId, ...availablePublicJob() },
      select: {
        id: true,
        companyId: true,
        title: true,
        company: { select: { name: true } },
        screeningMinScore: true,
        screeningAction: true,
        questions: { select: { ...PUBLIC_QUESTION_SELECT, knockout: true, scoreRule: true }, orderBy: { position: 'asc' } },
      },
    });
  }
  async allPublicJobs() {
    const jobs = await this.prisma.job.findMany({
      where: { ...availablePublicJob(), confidential: false },
      select: { ...PUBLIC_JOB_SELECT, company: { select: PUBLIC_COMPANY_SELECT } },
      orderBy: { createdAt: 'desc' },
    });
    const companies = await this.prisma.company.findMany({
      where: ACTIVE_COMPANY,
      select: PUBLIC_COMPANY_SELECT,
      orderBy: { name: 'asc' },
    });
    return { jobs, companies };
  }

  async apply(
    companyId: string,
    jobId: string,
    data: any,
    resume: { key: string; name: string; type: string; size: number },
    extra: {
      answers: { questionId: string; value: string }[];
      score: number | null;
      knockedOut: boolean;
      knockoutReason: string | null;
      rejectOnKnockout: boolean;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${companyId}:${data.email}`}))`;

      // Revalida no momento transacional: vaga encerrada/indisponivel entre a leitura e a gravacao nao recebe candidatura.
      const job = await tx.job.findFirst({ where: { id: jobId, companyId, ...availablePublicJob() }, select: { pipelineId: true } });
      if (!job) throw new NotFoundException('Vaga nao encontrada ou encerrada.');

      let candidate = await tx.candidate.findFirst({
        where: { companyId, email: { equals: data.email, mode: 'insensitive' } },
      });
      let mismatch: string | null = null;

      if (!candidate) {
        candidate = await tx.candidate.create({
          data: { companyId, name: data.name, email: data.email, phone: data.phone, linkedinUrl: data.linkedinUrl, status: 'NEW' },
        });
      } else {
        const duplicate = await tx.application.findFirst({ where: { companyId, candidateId: candidate.id, jobId } });
        if (duplicate) return { duplicate: true as const, application: duplicate };
        // RS-C-12: so quem provou a posse do e-mail (conta verificada) atualiza nome/telefone; os demais so completam campos vazios.
        // O resultado pertence a cada candidatura: nova candidatura nao reverte o estado consolidado do candidato.
        const verified = Boolean(data.ownerVerified);
        mismatch = !verified && (candidate.name !== data.name || (candidate.phone ?? '') !== (data.phone ?? ''))
          ? `Nome/telefone informados nesta candidatura diferem do cadastro (nome: ${String(data.name).slice(0, 80)}; telefone: ${String(data.phone ?? '').slice(0, 20)}). Cadastro mantido; confirme com o candidato.`
          : null;
        candidate = await tx.candidate.update({
          where: { id: candidate.id },
          data: verified
            ? { name: data.name, phone: data.phone, linkedinUrl: data.linkedinUrl ?? candidate.linkedinUrl }
            : { phone: candidate.phone ?? data.phone, linkedinUrl: candidate.linkedinUrl ?? data.linkedinUrl },
        });
      }

      const pipelineId =
        job?.pipelineId ??
        (await tx.hiringPipeline.findFirst({ where: { companyId, isDefault: true }, select: { id: true } }))?.id ??
        null;
      const stages = pipelineId ? await tx.pipelineStage.findMany({ where: { pipelineId }, orderBy: { position: 'asc' } }) : [];
      const firstStage = stages.find((stage) => stage.kind === 'APPLIED') ?? stages[0];

      // Quem decide se o candidato passa ou nao e sempre o RH: mesmo reprovado numa pergunta eliminatoria, a
      // candidatura entra na etapa normal (nunca auto-move para "Reprovados"). knockedOut/score/knockoutReason
      // ficam gravados como sinalizacao para o RH avaliar, sem decidir por ele.
      const stage = firstStage;

      const application = await tx.application.create({
        data: {
          companyId,
          candidateId: candidate.id,
          portalAccountId: data.ownerVerified ? data.portalAccountId ?? null : null,
          jobId,
          status: 'APPLIED',
          source: data.source ?? 'CAREERS_PORTAL',
          linkedinUrl: data.linkedinUrl,
          coverLetter: data.coverLetter,
          resumeUrl: resume.key,
          resumeName: resume.name,
          resumeType: resume.type,
          resumeSize: resume.size,
          consentGiven: Boolean(data.consent),
          consentAt: data.consent ? new Date() : null,
          stageId: stage?.id,
          stageMovedAt: new Date(),
          score: extra.score,
          postalCode: typeof data.postalCode === 'string' ? data.postalCode.replace(/\D/g, '').slice(0, 8) : null,
          salaryExpectation: data.salaryExpectation !== undefined && data.salaryExpectation !== null ? data.salaryExpectation : null,
          availableFrom: data.availableFrom ? new Date(data.availableFrom) : null,
          yearsExperience: data.yearsExperience ?? null,
          reportedSkills: Array.isArray(data.reportedSkills) ? data.reportedSkills.map((skill: unknown) => String(skill).trim().slice(0, 80)).filter(Boolean).slice(0, 40) : [],
          knockedOut: extra.knockedOut,
          knockoutReason: extra.knockoutReason,
          rejectionReason: null,
          answers: extra.answers.length ? { create: extra.answers } : undefined,
          events: {
            create: [
              { type: 'APPLIED', toStage: firstStage?.name ?? null, note: 'Candidatura recebida pelo portal' },
              ...(mismatch ? [{ type: 'DATA_MISMATCH', note: mismatch }] : []),
            ],
          },
        },
      });

      return { duplicate: false as const, application };
    });
  }

  async jobRecruiterIds(companyId: string, jobId: string): Promise<string[]> {
    const rows = await this.prisma.jobRecruiter.findMany({ where: { companyId, jobId }, select: { userId: true } });
    return rows.map((row) => row.userId);
  }

  async offerStatuses(companyId: string, applicationId: string): Promise<string[]> {
    const rows = await this.prisma.jobOffer.findMany({ where: { companyId, applicationId }, select: { status: true } });
    return rows.map((row) => row.status);
  }

  /** Marca a vaga como FILLED quando as contratações atingem `openings`; devolve as candidaturas ativas a rejeitar. */
  async fillJobAfterHire(companyId: string, applicationId: string) {
    return this.prisma.$transaction(async (tx) => {
      const app = await tx.application.findFirst({ where: { companyId, id: applicationId }, select: { jobId: true, job: { select: { id: true, title: true, openings: true, status: true, pipelineId: true } } } });
      if (!app) return null;
      const { job } = app;
      const hired = await tx.application.count({ where: { companyId, jobId: job.id, status: 'HIRED' } });
      if (hired < (job.openings ?? 1) || job.status === 'FILLED') return { filled: false, jobId: job.id, title: job.title, pending: [] as { id: string; rejectedStageId: string }[] };
      await tx.job.update({ where: { id: job.id }, data: { status: 'FILLED', closedAt: new Date() } });
      const pipelineId = job.pipelineId ?? (await tx.hiringPipeline.findFirst({ where: { companyId, isDefault: true }, select: { id: true } }))?.id;
      const rejected = pipelineId ? await tx.pipelineStage.findFirst({ where: { pipelineId, kind: 'REJECTED' }, orderBy: { position: 'asc' }, select: { id: true } }) : null;
      const open = rejected ? await tx.application.findMany({ where: { companyId, jobId: job.id, status: { notIn: ['HIRED', 'REJECTED'] } }, select: { id: true } }) : [];
      return { filled: true, jobId: job.id, title: job.title, pending: open.map((row) => ({ id: row.id, rejectedStageId: rejected!.id })) };
    });
  }

  async hire(companyId: string, applicationId: string, actorId: string, data: any) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const application = await tx.application.findFirst({
          where: { companyId, id: applicationId },
          include: { candidate: { include: { admittedEmployee: true } }, job: true, stage: true },
        });
        if (!application) return null;
        if (application.candidate.admittedEmployee) {
          return { employee: application.candidate.admittedEmployee, alreadyHired: true };
        }

        const preset = data.clinicPresetId
          ? await tx.asoClinicPreset.findFirst({ where: { companyId, id: data.clinicPresetId, active: true } })
          : await tx.asoClinicPreset.findFirst({ where: { companyId, active: true }, orderBy: { createdAt: 'asc' } });

        // Candidato com conta na Área do candidato e com o aceite de compartilhar na admissão: o RH não digita de novo o que ele já informou.
        const account = application.candidate.email
          ? await tx.candidateAccount.findFirst({ where: { email: { equals: application.candidate.email, mode: 'insensitive' }, admissionShareConsent: true, verifiedAt: { not: null } } })
          : null;
        const prefill: any = admissionPrefill(account);
        const cpfTaken = prefill.cpfDigits
          ? await tx.employee.findFirst({ where: { cpf: { in: [prefill.cpfDigits, prefill.cpfMasked] } }, select: { id: true } })
          : null;

        const notes = [
          'Origem: Portal de Vagas / ATS.',
          account ? 'Dados básicos (CPF, endereço e formação) preenchidos pelo próprio candidato na Área do candidato, com o aceite de compartilhar na admissão. Confira e complete o restante.' : null,
          application.coverLetter ? `Apresentacao: ${application.coverLetter}` : null,
        ]
          .filter(Boolean)
          .join('\n\n');

        const employee = await tx.employee.create({
          data: {
            ...(prefill.secondaryData ? Object.fromEntries(Object.entries(prefill.secondaryData).filter(([, value]) => value !== undefined)) : {}),
            ...(prefill.cpfMasked && !cpfTaken ? { cpf: prefill.cpfMasked } : {}),
            companyId,
            originCandidateId: application.candidate.id,
            name: application.candidate.name,
            email: application.candidate.email,
            phone: application.candidate.phone,
            position: application.job.title,
            department: data.department?.trim() || application.job.department || 'A definir',
            salary: data.salary !== undefined ? String(data.salary) : undefined,
            admissionDate: data.admissionDate ? new Date(data.admissionDate) : new Date(),
            contractType: data.contractType,
            workScheduleRuleId: data.workScheduleRuleId,
            observations: notes || undefined,
            status: 'ONBOARDING',
          },
        });

        await tx.employeeAsoRecord.create({
          data: {
            companyId,
            employeeId: employee.id,
            asoType: 'ADMISSIONAL',
            status: preset ? 'SCHEDULED' : 'PENDING',
            clinicName: preset?.name,
            doctorName: preset?.doctorName,
            createdBy: actorId,
          },
        });

        if (application.resumeUrl) {
          await tx.attachment.create({
            data: {
              companyId,
              ownerType: 'EMPLOYEE',
              ownerId: employee.id,
              fileName: application.resumeName || 'curriculo',
              fileType: application.resumeType || 'application/octet-stream',
              fileSize: application.resumeSize || 0,
              fileUrl: `/jobs/applications/${application.id}/resume`,
              storageKey: application.resumeUrl,
              uploadedByUserId: actorId,
            },
          });
        }

        // RS-D-02: documentos aprovados entram no dossiê do colaborador como referência ao arquivo único (cifrado, só RH, com auditoria de leitura).
        const approvedDocs = await tx.recruitmentDocument.findMany({ where: { companyId, applicationId: application.id, status: 'APPROVED', supersededAt: null }, select: { id: true, label: true, fileName: true, mimeType: true, size: true } });
        if (approvedDocs.length) {
          await tx.attachment.createMany({
            data: approvedDocs.map((doc) => ({ companyId, ownerType: 'EMPLOYEE' as const, ownerId: employee.id, fileName: `${doc.label} - ${doc.fileName}`.slice(0, 200), fileType: doc.mimeType, fileSize: doc.size, fileUrl: `/jobs/documents/${doc.id}/download`, storageKey: null, uploadedByUserId: actorId })),
          });
        }

        // RS-R-04 / RS-D-18: o onboarding nasce na contratação (um por colaborador), com envios já concluídos para o que foi aprovado.
        const flow = await tx.onboardingFlow.upsert({
          where: { companyId_employeeId: { companyId, employeeId: employee.id } },
          create: { companyId, employeeId: employee.id, status: 'PENDING' },
          update: {},
          select: { id: true },
        });
        const existingTasks = await tx.onboardingTask.count({ where: { flowId: flow.id } });
        if (!existingTasks) {
          await tx.onboardingTask.createMany({ data: onboardingTasksFromDocs(approvedDocs.map((doc) => doc.label)).map((task) => ({ ...task, companyId, flowId: flow.id })) });
          if (approvedDocs.length) {
            await tx.onboardingDocument.createMany({ data: approvedDocs.map((doc) => ({ companyId, flowId: flow.id, name: doc.label, fileUrl: `/jobs/documents/${doc.id}/download`, required: true, uploadedAt: new Date() })) });
          }
        }

        const pipelineId =
          application.stage?.pipelineId ??
          application.job.pipelineId ??
          (await tx.hiringPipeline.findFirst({ where: { companyId, isDefault: true }, select: { id: true } }))?.id;
        const hiredStage = pipelineId
          ? await tx.pipelineStage.findFirst({ where: { pipelineId, kind: 'HIRED' }, orderBy: { position: 'asc' } })
          : null;

        await tx.application.update({
          where: { id: application.id },
          data: { status: 'HIRED', stageId: hiredStage?.id ?? application.stageId, stageMovedAt: new Date(), rejectionReason: null },
        });
        await tx.applicationEvent.create({
          data: {
            applicationId: application.id,
            userId: actorId,
            type: 'HIRED',
            fromStage: application.stage?.name ?? null,
            toStage: hiredStage?.name ?? 'Contratado',
            note: 'Admissão iniciada',
          },
        });
        await tx.candidate.update({ where: { id: application.candidate.id }, data: { status: 'HIRED' } });

        return { employee, alreadyHired: false };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const application = await this.application(companyId, applicationId);
        if (application?.candidate.admittedEmployee) {
          return { employee: application.candidate.admittedEmployee, alreadyHired: true };
        }
      }
      throw error;
    }
  }
}
