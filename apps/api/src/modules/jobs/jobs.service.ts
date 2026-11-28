import { ALLOW, inspectFile, sanitizeFileName } from '../../common/utils/file-validation';
import { normalizeRequiredDocuments } from './recruitment-doc-types';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import { createHash, randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ApplyJobDto } from './dto/apply-job.dto';
import { CreateJobDto, UpdateJobDto } from './dto/create-job.dto';
import { RecruitmentDocumentsService } from './recruitment-documents.service';
import { HireCandidateDto } from './dto/hire-candidate.dto';
import type { Prisma } from '@prisma/client';
import { JobsRepository } from './jobs.repository';
import { JobsStorageService } from './jobs-storage.service';
import { RecruitmentService } from './recruitment.service';
import { jobLifecycle, statusChange } from './job-lifecycle';
import { normalizeAnswerValue, validateAnswerShape, type RuleQuestion } from './recruitment-rules';
import { normalizeSource } from './application-source';
import { normalizeInternationalPhone } from './international-phone';
import { RecruitmentPrivacyService } from './recruitment-privacy.service';
import { JobWorkflowService } from './job-workflow.service';
import { assertResumeClean, CandidateDocumentScanner } from './candidate-document-scanner.service';
import { CandidateConsentService } from './candidate-consent.service';
import { JobAuditService } from './job-audit.service';
import { RecruiterNotifierService } from './recruiter-notifier.service';
import { buildJobFeedJson, buildJobFeedXml, type FeedJob } from './job-feed';
import { appBase } from './recruitment-tokens';
import { changedFields, statusAction } from './job-audit';

const MAX_RESUME_SIZE = 5 * 1024 * 1024;

/** Contexto da candidatura: quem prova posse do e-mail (conta verificada) e a origem tecnica da requisicao. */
export type ApplyContext = {
  /** Conta do candidato com e-mail verificado: so ela pode atualizar nome/telefone de um cadastro existente e ver o 409 de duplicidade. */
  ownerVerified?: boolean;
  portalAccountId?: string;
  /** IP (clientIp) e user agent da requisicao: prova de consentimento e trilha de upload (RS-D-06, RS-D-19). */
  ip?: string;
  userAgent?: string;
};

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);

  constructor(
    private readonly repository: JobsRepository,
    private readonly storage: JobsStorageService,
    private readonly recruitment: RecruitmentService,
    private readonly privacy: RecruitmentPrivacyService,
    private readonly workflow: JobWorkflowService,
    private readonly documents: RecruitmentDocumentsService,
    private readonly scanner?: CandidateDocumentScanner,
    private readonly consents?: CandidateConsentService,
    @Optional() private readonly audit?: JobAuditService,
    @Optional() private readonly notifier?: RecruiterNotifierService,
    @Optional() @InjectQueue('application-matching') private readonly matchingQueue?: Queue,
  ) {}

  async list(companyId: string, jobScope: Prisma.JobWhereInput = {}) {
    const [jobs, counts, matchCounts] = await Promise.all([
      this.repository.list(companyId, jobScope),
      this.repository.applicationCountsByJob(companyId),
      this.repository.applicationMatchCountsByJob?.(companyId) ?? Promise.resolve([]),
    ]);
    return jobs.map((job) => {
      const rows = counts.filter((row) => row.jobId === job.id);
      const by = (status: string) => rows.find((row) => row.status === status)?._count ?? 0;
      const fitRows = matchCounts.filter((row) => row.jobId === job.id);
      const fitBy = (fit: string) => fitRows.find((row) => row.matchingFit === fit)?._count ?? 0;
      return {
        ...job,
        lifecycle: jobLifecycle(job),
        matchSummary: {
          strong: fitBy('STRONG'),
          good: fitBy('GOOD'),
          attention: fitBy('ATTENTION'),
          low: fitBy('LOW'),
          pending: Math.max(0, (job._count?.applications ?? 0) - fitRows.filter((row) => row.matchingFit !== null).reduce((sum, row) => sum + row._count, 0)),
        },
        pipeline: {
          new: by('APPLIED'),
          inProgress: by('SCREENING') + by('INTERVIEW') + by('OFFER'),
          hired: by('HIRED'),
          rejected: by('REJECTED'),
        },
      };
    });
  }

  async rescore(companyId: string, jobId: string) {
    if (!this.matchingQueue) throw new ServiceUnavailableException('A fila de análise de compatibilidade está indisponível.');
    const timestamp = Date.now();
    const batchSize = 500;
    let afterId: string | undefined;
    let queued = 0;
    while (true) {
      const ids = await this.repository.applicationIdsForRescore(companyId, jobId, afterId, batchSize);
      if (!ids.length) break;
      await this.matchingQueue.addBulk(ids.map((applicationId) => ({
        name: 'score',
        data: { companyId, applicationId },
        opts: { jobId: `match-${applicationId}-${timestamp}`, attempts: 5, backoff: { type: 'exponential' as const, delay: 5_000 }, removeOnComplete: 1000, removeOnFail: 2000 },
      })));
      queued += ids.length;
      afterId = ids[ids.length - 1];
      if (ids.length < batchSize) break;
    }
    return { queued };
  }

  async get(companyId: string, id: string) {
    const job = await this.repository.find(companyId, id);
    if (!job) throw new NotFoundException('Vaga nao encontrada.');
    return { ...job, lifecycle: jobLifecycle(job) };
  }

  private async assertJobQuota(companyId: string) {
    const quota = await this.repository.monthlyJobQuota(companyId);
    if (quota && quota.used >= quota.limit) {
      const price = quota.extraPrice ? ` (cada vaga extra custa ${quota.extraPrice.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })} por mês)` : '';
      throw new BadRequestException({ code: 'JOB_QUOTA_REACHED', message: `Seu plano R&S inclui ${quota.limit} vagas por mês e todas já foram abertas. Aumente a quantidade contratada em Faturas${price} para abrir mais.` });
    }
  }

  async create(companyId: string, dto: CreateJobDto, actorId?: string) {
    await this.assertJobQuota(companyId);
    const gate = await this.workflow.prepare(companyId, { currentStatus: null, nextStatus: dto.status ?? 'OPEN', department: dto.department, openings: dto.openings });
    const job = await this.repository.create(companyId, { ...this.normalizeJob(dto), status: gate.status });
    if (gate.startApproval) await this.workflow.startApproval(companyId, job.id, gate.steps, actorId);
    await this.audit?.record(companyId, actorId, 'JOB_CREATED', job.id, { title: job.title, status: job.status });
    const created = statusAction(null, job.status);
    if (created) await this.audit?.record(companyId, actorId, created, job.id, { from: null, to: job.status });
    return job;
  }

  async update(companyId: string, id: string, dto: UpdateJobDto, actorId?: string) {
    const current = await this.get(companyId, id);
    // Encerrar grava a data; reativar vale por 30 dias e NAO conta como vaga nova no limite do plano (nao passa por assertJobQuota).
    const change = dto.status ? statusChange(current, dto.status) : { ok: true as const, data: {} };
    if (!change.ok) throw new BadRequestException({ code: 'JOB_REACTIVATION_EXPIRED', message: change.message });
    const gate = await this.workflow.prepare(companyId, { currentStatus: current.status, nextStatus: dto.status, department: dto.department ?? current.department, openings: dto.openings ?? current.openings, jobId: id });
    const result = await this.repository.update(companyId, id, { ...this.normalizeJob(dto), ...change.data, ...(dto.status ? { status: gate.status } : {}) });
    if (!result.count) throw new NotFoundException('Vaga nao encontrada.');
    if (gate.startApproval) await this.workflow.startApproval(companyId, id, gate.steps, actorId);
    const finalStatus = dto.status ? gate.status : current.status;
    const moved = statusAction(current.status, finalStatus);
    if (moved) await this.audit?.record(companyId, actorId, moved, id, { from: current.status, to: finalStatus });
    const fields = changedFields(current as unknown as Record<string, unknown>, dto as unknown as Record<string, unknown>);
    if (fields.length) await this.audit?.record(companyId, actorId, 'JOB_UPDATED', id, { fields });
    return this.get(companyId, id);
  }

  async duplicate(companyId: string, id: string, actorId?: string) {
    await this.assertJobQuota(companyId);
    const job = await this.get(companyId, id);
    const [questions, criteria] = await Promise.all([
      this.recruitment.getQuestions(companyId, id),
      this.recruitment.getCriteria(companyId, id),
    ]);
    const deadlineStillValid = Boolean(job.deadline && new Date(job.deadline).getTime() > Date.now());
    const copy = await this.repository.create(companyId, {
      title: `${job.title} (cópia)`,
      description: job.description,
      translations: job.translations,
      location: job.location,
      employmentType: job.employmentType,
      salaryRange: job.salaryRange,
      benefits: job.benefits,
      requirements: job.requirements,
      department: job.department,
      workMode: job.workMode,
      seniority: job.seniority,
      openings: job.openings,
      salaryMin: job.salaryMin,
      salaryMax: job.salaryMax,
      salaryHidden: job.salaryHidden,
      pipelineId: job.pipelineId,
      interviewGuide: job.interviewGuide ?? [],
      requiredDocuments: normalizeRequiredDocuments(job.requiredDocuments) as any,
      screeningMinScore: job.screeningMinScore,
      screeningAction: job.screeningAction,
      isInternal: job.isInternal,
      confidential: job.confidential,
      pcd: job.pcd,
      costAmount: job.costAmount,
      // Prazo so e copiado se ainda esta no futuro: uma copia nasceria ja expirada (o RH define o novo prazo).
      deadline: deadlineStillValid ? job.deadline : null,
      status: 'DRAFT',
    });
    // Responsaveis (RS-R-15): quem duplica e atribuido pelo controller (RH_RS), por isso nao entra na copia.
    await this.repository.copyRecruiters(companyId, id, copy.id, actorId);
    if (questions.length) {
      await this.recruitment.saveQuestions(companyId, copy.id, {
        questions: questions.map((question) => ({
          label: question.label,
          type: question.type as any,
          required: question.required,
          options: question.options,
          translations: question.translations as any,
          knockout: question.knockout as any,
          scoreRule: question.scoreRule as any,
        })),
      });
    }
    if (criteria.length) {
      await this.recruitment.saveCriteria(companyId, copy.id, {
        criteria: criteria.map((item) => ({ name: item.name, weight: item.weight })),
      });
    }
    await this.audit?.record(companyId, actorId, 'JOB_DUPLICATED', copy.id, { sourceJobId: id, title: copy.title });
    return Object.assign(copy, { deadlineReset: Boolean(job.deadline) && !deadlineStillValid });
  }

  /** Cargos para o titulo da vaga: cargos cadastrados, cargos dos funcionarios e titulos de vagas anteriores. */
  async titleSuggestions(companyId: string) {
    const { custom, employees, jobs } = await this.repository.titleSources(companyId);
    const seen = new Set<string>();
    const titles: { title: string; source: 'company' | 'job'; department?: string | null }[] = [];
    const add = (title: string | null | undefined, source: 'company' | 'job', department?: string | null) => {
      const clean = String(title ?? '').replace(/\s*\(c[oó]pia\)\s*$/i, '').trim();
      const key = clean.toLowerCase();
      if (!clean || seen.has(key)) return;
      seen.add(key);
      titles.push({ title: clean, source, department });
    };
    for (const job of jobs) add(job.title, 'job', job.department);
    for (const row of custom) add(row.name, 'company');
    for (const row of employees) add(row.position, 'company');
    return { titles };
  }

  /**
   * Arquivar (padrao): encerra a vaga, sai das abertas e pode ser reativada em ate 30 dias; candidaturas preservadas.
   * Permanente: apaga a vaga, candidaturas, avaliacoes, entrevistas e arquivos. Nao tem volta; bloqueia se houver contratado.
   */
  async delete(companyId: string, id: string, actorId?: string, mode: 'archive' | 'permanent' = 'archive') {
    const job = await this.get(companyId, id);
    if (mode === 'permanent') {
      const plan = await this.repository.permanentDeletePlan(companyId, id);
      if (plan.hired > 0) throw new BadRequestException('Esta vaga tem candidato contratado e não pode ser excluída de vez, para manter o histórico da admissão. Arquive a vaga.');
      const result = await this.repository.delete(companyId, id);
      if (!result.count) throw new NotFoundException('Vaga nao encontrada.');
      for (const key of [...plan.resumeKeys, ...plan.documentKeys]) await this.storage.remove(key).catch(() => undefined);
      if (actorId) await this.repository.audit(companyId, actorId, 'JOB_DELETED_PERMANENTLY', id, { title: job.title, applications: job._count.applications }).catch(() => undefined);
      return { deleted: true, archived: false };
    }
    if (job._count.applications === 0 && job.status === 'DRAFT') {
      await this.repository.delete(companyId, id);
      await this.audit?.record(companyId, actorId, 'JOB_DELETED_PERMANENTLY', id, { title: job.title, applications: 0, draft: true });
      return { deleted: true, archived: false };
    }
    if (job.status !== 'CLOSED' && job.status !== 'FILLED') await this.repository.update(companyId, id, { status: 'CLOSED', closedAt: new Date() });
    await this.audit?.record(companyId, actorId, 'JOB_ARCHIVED', id, { title: job.title, from: job.status });
    return { deleted: false, archived: true };
  }

  async hire(companyId: string, applicationId: string, actorId: string, dto: HireCandidateDto) {
    if (!dto.department?.trim() || !dto.contractType?.trim() || !dto.admissionDate) {
      throw new BadRequestException('Informe departamento, tipo de contrato e data de admissao antes de contratar o candidato.');
    }
    await this.assertAcceptedOffer(companyId, applicationId, actorId, dto);
    await this.assertHiringDocuments(companyId, applicationId, actorId, dto);
    const result = await this.repository.hire(companyId, applicationId, actorId, dto);
    if (!result) throw new NotFoundException('Candidatura nao encontrada.');
    if (!result.alreadyHired) {
      await this.recruitment.completeWorkflow?.(applicationId, 'COMPLETE_ADMISSION', 'Admissão concluída e funcionário criado.');
      void this.sendWelcomeWithRetry(companyId, actorId, applicationId, dto);
      await this.closeJobIfFilled(companyId, applicationId, actorId);
    }
    return result;
  }

  // RS-C-13: se houve proposta, ao menos uma precisa estar ACEITA; sem nenhuma proposta registrada (módulo opcional) segue livre.
  private async assertAcceptedOffer(companyId: string, applicationId: string, actorId: string, dto: HireCandidateDto) {
    const statuses: string[] = await this.repository.offerStatuses(companyId, applicationId);
    if (!statuses.length || statuses.includes('ACCEPTED')) return;
    if (!dto.skipOfferCheck) throw new BadRequestException('A proposta ainda não foi aceita pelo candidato. Aguarde o aceite ou registre uma exceção com justificativa.');
    const reason = dto.skipOfferReason?.trim() ?? '';
    if (reason.length < 10) throw new BadRequestException('Informe a justificativa (mínimo de 10 caracteres) para contratar sem proposta aceita.');
    await this.repository.audit(companyId, actorId, 'HIRE_OFFER_OVERRIDE', applicationId, { statuses, reason });
  }

  // O e-mail de boas-vindas não pode se perder em silêncio: até 3 tentativas com espera crescente; a falha final fica no histórico (HIRED_EMAIL).
  private async sendWelcomeWithRetry(companyId: string, actorId: string, applicationId: string, dto: HireCandidateDto) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      if (await this.documents.sendHireWelcome(companyId, actorId, applicationId, dto.admissionDate, dto.contractType)) return;
    }
  }

  // RS-D-03: documentos obrigatórios da vaga precisam estar aprovados; exceção só com justificativa, e fica na auditoria.
  private async assertHiringDocuments(companyId: string, applicationId: string, actorId: string, dto: HireCandidateDto) {
    const kit = await this.documents.hiringKitStatus(applicationId, companyId);
    if (!kit.missing.length) return;
    if (!dto.skipDocumentCheck) {
      throw new BadRequestException(`Faltam documentos obrigatórios aprovados: ${kit.missing.join(', ')}. Aprove-os ou registre uma exceção com justificativa.`);
    }
    const reason = dto.skipDocumentReason?.trim() ?? '';
    if (reason.length < 10) throw new BadRequestException('Informe a justificativa (mínimo de 10 caracteres) para contratar com documentos pendentes.');
    await this.repository.audit(companyId, actorId, 'HIRE_DOCUMENTS_OVERRIDE', applicationId, { missing: kit.missing, reason });
  }

  // RS-R-02: ao atingir o número de vagas, a vaga vira FILLED e os demais candidatos ativos recebem a devolutiva.
  // Falha em um candidato não desfaz a contratação (já commitada) nem impede os outros.
  private async closeJobIfFilled(companyId: string, applicationId: string, actorId: string) {
    try {
      const fill = await this.repository.fillJobAfterHire(companyId, applicationId);
      if (!fill?.filled) return;
      let rejected = 0;
      for (const item of fill.pending) {
        try {
          await this.recruitment.moveApplication(companyId, actorId, item.id, { stageId: item.rejectedStageId, rejectionCode: 'VAGA_PREENCHIDA', rejectionReason: 'A vaga foi preenchida por outro candidato.' });
          rejected += 1;
        } catch {
          // a candidatura segue ativa para o RH tratar manualmente
        }
      }
      await this.repository.audit(companyId, actorId, 'JOB_FILLED', fill.jobId, { title: fill.title, rejected, pending: fill.pending.length });
    } catch {
      // o fechamento pode ser refeito pelo RH; a contratação já está salva
    }
  }

  // ─── Portal público ─────────────────────────────────────────────
  private toPublicJob<T extends Record<string, any>>(job: T) {
    const publicPayload = { ...job };
    delete publicPayload.salaryTarget;
    delete publicPayload.salaryTolerance;
    delete publicPayload.hardSalary;
    delete publicPayload.matchWeights;
    const { salaryHidden, salaryMin, salaryMax, salaryRange, ...rest } = publicPayload;
    return {
      ...rest,
      salaryRange: salaryHidden ? null : salaryRange ?? null,
      salaryMin: salaryHidden ? null : salaryMin ?? null,
      salaryMax: salaryHidden ? null : salaryMax ?? null,
      salaryHidden: Boolean(salaryHidden),
      questions: Array.isArray(job.questions)
        ? job.questions.map(({ knockout, scoreRule, ...question }: any) => question)
        : undefined,
    };
  }

  async publicJobs(companyKey: string) {
    const company = await this.repository.publicCompany(companyKey);
    if (!company) throw new NotFoundException('Empresa nao encontrada.');
    const jobs = await this.repository.publicJobs(company.id);
    return { company, jobs: jobs.map((job) => this.toPublicJob(job)) };
  }

  /** Feed de vagas abertas da empresa (XML estilo Indeed ou JSON). Mesmas regras da lista publica: sem confidenciais, sem internas, salario oculto respeitado. */
  async publicFeed(companyKey: string, format: 'xml' | 'json') {
    const { company, jobs } = await this.publicJobs(companyKey);
    const base = appBase();
    const feedJobs = jobs as unknown as FeedJob[];
    return format === 'xml' ? buildJobFeedXml(company, feedJobs, base) : buildJobFeedJson(company, feedJobs, base);
  }

  async publicJobsCatalog() {
    const jobs = await this.repository.publicJobsCatalog();
    return { jobs: jobs.map((job) => this.toPublicJob(job)) };
  }

  async publicJob(companyKey: string, jobId: string) {
    const company = await this.repository.publicCompany(companyKey);
    if (!company) throw new NotFoundException('Empresa nao encontrada.');
    const job = await this.repository.publicJob(company.id, jobId);
    if (!job) throw new NotFoundException('Vaga nao encontrada ou encerrada.');
    return { company, job: this.toPublicJob(job) };
  }

  async publicJobById(jobId: string) {
    const job = await this.repository.publicJobById(jobId);
    if (!job) {
      // Encerrada ha menos de 30 dias: continua visivel, mas nao recebe candidaturas.
      const closed = await this.repository.publicRecentlyClosedById(jobId);
      if (!closed) throw new NotFoundException('Vaga nao encontrada ou encerrada.');
      const { company: closedCompany, closedAt, ...closedDetails } = closed;
      return { company: closedCompany, job: { ...this.toPublicJob(closedDetails), company: closedCompany, closed: true, acceptsApplications: false, closedAt } };
    }
    const { company, ...details } = job;
    return { company, job: { ...this.toPublicJob(details), company } };
  }

  async allPublicJobs() {
    const { jobs, companies } = await this.repository.allPublicJobs();
    return { jobs: jobs.map((job) => this.toPublicJob(job)), companies };
  }

  private parseAnswers(raw: unknown): Record<string, unknown> {
    if (!raw) return {};
    if (typeof raw === 'object') return raw as Record<string, unknown>;
    try {
      const parsed = JSON.parse(String(raw));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      throw new BadRequestException('Respostas do formulario invalidas.');
    }
  }

  async apply(
    jobId: string,
    raw: Record<string, unknown>,
    file?: { buffer: Buffer; filename: string; mimetype?: string },
    context: ApplyContext = {},
  ) {
    const { answers: rawAnswers, ...rawFields } = raw || {};
    const cleanedRaw = Object.fromEntries(
      Object.entries(rawFields).map(([k, v]) => [k, typeof v === 'string' && v.trim() === '' ? undefined : v]),
    );
    const dto = plainToInstance(ApplyJobDto, cleanedRaw);
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length) {
      const messages = errors.flatMap((error) => Object.values(error.constraints ?? {}));
      const fieldLabels: Record<string, string> = { name: 'nome', email: 'e-mail', phone: 'telefone', linkedinUrl: 'LinkedIn', coverLetter: 'apresentacao', consent: 'consentimento' };
      const fields = errors.map((error) => fieldLabels[error.property] ?? error.property);
      throw new BadRequestException({
        message: `Revise os campos: ${fields.join(', ')}. ${messages[0] ?? ''}`.trim(),
        fields: Object.fromEntries(errors.map((error) => [error.property, Object.values(error.constraints ?? {})[0] ?? 'Valor invalido'])),
      });
    }
    if (dto.website) return { received: true };
    // RS-D-06: dados sensiveis de diversidade so com consentimento proprio.
    if ((dto.gender || dto.race || dto.pcd) && !dto.sensitiveConsent) {
      throw new BadRequestException({ message: 'Para informar gênero, cor ou raça e deficiência, marque a autorização específica de dados de diversidade.', fields: { sensitiveConsent: 'Autorização obrigatória' } });
    }
    if (!file?.buffer?.length) throw new BadRequestException('Envie seu curriculo em PDF ou DOCX.');
    if (file.buffer.length > MAX_RESUME_SIZE) throw new BadRequestException('O curriculo deve ter no maximo 5 MB.');

    const checked = inspectFile(file.buffer, { allow: ALLOW.RESUME, maxBytes: MAX_RESUME_SIZE, filename: file.filename });
    if (!checked.ok) throw new BadRequestException(checked.code === 'UNSAFE' ? checked.message : 'Curriculo invalido. Envie um arquivo PDF ou DOCX verdadeiro.');
    const format = { extension: checked.extension, mime: checked.mime };
    // RS-C-03: antivirus antes de gravar (fail-closed em producao).
    await assertResumeClean(this.scanner, file.buffer);

    const job = await this.repository.jobForApplication(jobId);
    if (!job) throw new NotFoundException('Vaga nao encontrada ou encerrada.');

    const questions: RuleQuestion[] = job.questions.map((question: any) => ({
      id: question.id,
      label: question.label,
      type: question.type,
      required: question.required,
      options: question.options,
      knockout: question.knockout,
      scoreRule: question.scoreRule,
    }));
    const submitted = this.parseAnswers(rawAnswers);
    const answerValues = new Map<string, string>();
    for (const question of questions) {
      const value = normalizeAnswerValue(question, submitted[question.id]);
      const problem = validateAnswerShape(question, value);
      if (problem) throw new BadRequestException({ message: problem, fields: { [`question:${question.id}`]: problem } });
      if (value) answerValues.set(question.id, value);
    }
    const evaluation = await this.recruitment.evaluateApplication(questions, answerValues, { minScore: job.screeningMinScore, action: job.screeningAction });

    const normalizedEmail = dto.email.trim().toLowerCase();
    const safeName = dto.name.trim();
    const hash = createHash('sha256').update(file.buffer).digest('hex');
    const storageKey = `${job.companyId}/${job.id}/${randomUUID()}-${hash.slice(0, 12)}.${format.extension}`;
    await this.storage.save(storageKey, file.buffer);

    try {
      const result = await this.repository.apply(
        job.companyId,
        job.id,
        { ...dto, phone: normalizeInternationalPhone(dto.phone), source: normalizeSource(dto.source), name: safeName, email: normalizedEmail, ownerVerified: Boolean(context.ownerVerified), portalAccountId: context.ownerVerified ? context.portalAccountId : undefined },
        {
          key: storageKey,
          name: this.safeFileName(file.filename, format.extension),
          type: format.mime,
          size: file.buffer.length,
        },
        {
          answers: [...answerValues].map(([questionId, value]) => ({ questionId, value })),
          score: evaluation.scored ? evaluation.score : null,
          knockedOut: evaluation.knockedOut,
          knockoutReason: evaluation.reason,
          rejectOnKnockout: evaluation.reject,
        },
      );
      if (result.duplicate) {
        await this.storage.remove(storageKey);
        if (context.ownerVerified) throw new ConflictException('Voce ja se inscreveu nesta vaga. Sua candidatura esta em analise.');
        // RS-C-12: quem nao provou a posse do e-mail recebe a mesma resposta de uma candidatura nova (sem enumerar e-mails);
        // o dono do e-mail e avisado por mensagem.
        await this.privacy.notifyDuplicateApply(result.application.id);
        return { received: true };
      }
      await this.privacy.afterApply(result.application.id, dto.sensitiveConsent ? { gender: dto.gender, race: dto.race, pcd: dto.pcd } : {});
      await this.afterApplyProof(result.application.id, job, dto, normalizedEmail, safeName, hash, { size: file.buffer.length, mime: format.mime }, context);
      void this.matchingQueue?.add('score', { companyId: job.companyId, applicationId: result.application.id }, {
        jobId: `match-${result.application.id}-${Date.now()}`,
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: 1000,
        removeOnFail: 2000,
      }).catch((error: unknown) => this.logger.warn(`Análise da candidatura ${result.application.id} ficou pendente: ${error instanceof Error ? error.message : String(error)}`));
      // RS-xx: quem decide se o candidato passa ou nao e sempre o RH, mesmo quando ele nao atende a uma pergunta
      // eliminatoria — por isso a candidatura nunca auto-rejeita (ver jobs.repository.ts apply()) e o aviso abaixo
      // sempre dispara, inclusive para quem seria reprovado automaticamente pela triagem.
      void this.notifyNewApplication(job, safeName);
      return context.ownerVerified ? { received: true, applicationId: result.application.id } : { received: true };
    } catch (error) {
      if (!(error instanceof ConflictException)) await this.storage.remove(storageKey);
      throw error;
    }
  }

  // RS-R-03: quem conduz a vaga sabe na hora que chegou candidatura (e-mail aos responsáveis + sino do RH). Falha não derruba a candidatura.
  private async notifyNewApplication(job: { id: string; companyId: string; title?: string }, name: string) {
    if (!this.notifier) return;
    try {
      const userIds = await this.repository.jobRecruiterIds(job.companyId, job.id);
      await this.notifier.notify({ companyId: job.companyId, jobId: job.id, userIds, title: `Nova candidatura: ${name}`, lines: [`${name} se candidatou à vaga ${job.title ?? ''}. Abra a vaga para analisar o currículo.`.replace('  ', ' ')], priority: 'LOW', kind: 'APPLICATION_RECEIVED', cta: 'Ver candidatura' });
    } catch {
      // o aviso é complementar; a candidatura já foi registrada
    }
  }

  /** RS-D-06 + RS-D-19: livro de consentimentos (com recibo) e trilha de auditoria do envio do curriculo. Nunca derruba a candidatura. */
  private async afterApplyProof(
    applicationId: string,
    job: { id: string; companyId: string; title?: string; company?: { name?: string } | null },
    dto: ApplyJobDto,
    email: string,
    name: string,
    sha256: string,
    file: { size: number; mime: string },
    context: ApplyContext,
  ) {
    try {
      await this.consents?.recordApplication({
        email, name, applicationId, companyId: job.companyId, jobTitle: job.title ?? 'Vaga', company: job.company?.name ?? 'Empresa',
        talentPoolOptIn: Boolean(dto.talentPoolOptIn), sensitive: Boolean(dto.sensitiveConsent && (dto.gender || dto.race || dto.pcd)), ip: context.ip, userAgent: context.userAgent,
      });
      await this.repository.auditCandidateUpload?.(job.companyId, { action: 'CANDIDATE_RESUME_UPLOADED', label: 'CURRICULO_CANDIDATURA', entityId: applicationId, sha256, size: file.size, mime: file.mime, ip: context.ip, userAgent: context.userAgent });
    } catch (error) {
      this.logger.error(`Prova de consentimento/auditoria do curriculo falhou (${applicationId}): ${error instanceof Error ? error.message : error}`);
    }
  }

  async resume(companyId: string, applicationId: string) {
    const application = await this.repository.application(companyId, applicationId);
    if (!application?.resumeUrl) throw new NotFoundException('Curriculo nao encontrado.');
    return {
      stream: this.storage.stream(application.resumeUrl),
      name: application.resumeName || 'curriculo',
      type: application.resumeType || 'application/octet-stream',
    };
  }

  private normalizeJob(dto: CreateJobDto | UpdateJobDto) {
    const { deadline, salaryMin, salaryMax, ...rest } = dto;
    // Campo apagado na edicao chega vazio/null e precisa limpar o banco (antes o valor antigo voltava).
    const optional = (value: string | null | undefined) => (value === undefined ? undefined : String(value ?? '').trim() || null);
    const normalizeTranslation = (value: NonNullable<typeof dto.translations>['en']) => value && ({
      ...(value.title !== undefined ? { title: value.title.trim() } : {}),
      ...(value.description !== undefined ? { description: value.description.trim() } : {}),
      ...(value.requirements !== undefined ? { requirements: value.requirements.map((item) => item.trim()).filter(Boolean) } : {}),
      ...(value.benefits !== undefined ? { benefits: value.benefits.map((item) => item.trim()).filter(Boolean) } : {}),
    });
    if (salaryMin != null && salaryMax != null && salaryMin > salaryMax) {
      throw new BadRequestException('A faixa salarial minima nao pode ser maior que a maxima.');
    }
    const salaryTarget = dto.salaryTarget;
    if (salaryTarget != null && ((salaryMin != null && salaryTarget < salaryMin) || (salaryMax != null && salaryTarget > salaryMax))) {
      throw new BadRequestException('O salario alvo precisa ficar dentro da faixa salarial informada.');
    }
    return {
      ...rest,
      title: dto.title?.trim(),
      description: dto.description?.trim(),
      translations: dto.translations ? {
        ...(dto.translations.en ? { en: normalizeTranslation(dto.translations.en) } : {}),
        ...(dto.translations.es ? { es: normalizeTranslation(dto.translations.es) } : {}),
      } : undefined,
      location: dto.location === undefined ? undefined : optional(dto.location?.split(/[?|]/).map(part => part.trim()).filter(part => !/^(remoto|remote|híbrido|hybrid|presencial|onsite)$/i.test(part)).filter((part, index, all) => all.indexOf(part) === index).join(' ? ')),
      employmentType: optional(dto.employmentType),
      salaryRange: optional(dto.salaryRange),
      department: optional(dto.department),
      seniority: optional(dto.seniority),
      ...('workMode' in dto ? { workMode: optional((dto as { workMode?: string | null }).workMode) } : dto.location && /^(remoto|remote)$/i.test(dto.location.trim()) ? { workMode: 'REMOTE' } : {}),
      benefits: dto.benefits?.map((item) => item.trim()).filter(Boolean),
      interviewGuide: dto.interviewGuide?.map((item) => item.trim()).filter(Boolean),
      ...(dto.requiredDocuments !== undefined ? { requiredDocuments: normalizeRequiredDocuments(dto.requiredDocuments) as any } : {}),
      requirements: dto.requirements?.map((item) => item.trim()).filter(Boolean),
      salaryMin,
      salaryMax,
      ...(deadline !== undefined ? { deadline: deadline ? new Date(deadline) : null } : {}),
    };
  }

  private detectResumeFormat(buffer: Buffer, filename?: string) {
    const checked = inspectFile(buffer, { allow: ALLOW.RESUME, maxBytes: MAX_RESUME_SIZE, filename });
    return checked.ok ? { extension: checked.extension, mime: checked.mime } : null;
  }

  private safeFileName(original: string, extension: string) {
    return sanitizeFileName(original, extension, 'curriculo');
  }
}
