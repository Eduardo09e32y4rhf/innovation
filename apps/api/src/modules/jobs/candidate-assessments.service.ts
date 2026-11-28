import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { CandidatePortalAssessment, Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { MailService } from '../mail/mail.service';
import { candidateAssessmentStageEmail } from '../mail/mail-templates';
import { BANK_VERSION } from './candidate-question-bank';
import { availablePublicJob } from './jobs.repository';
import { isUUID } from 'class-validator';
import { ASSESSMENT_KINDS, ASSESSMENT_LABELS, ASSESSMENT_PREREQUISITES, assessmentKind, ESSAY_PROMPT, ESSAY_RUBRIC, essayWordCount, gradeAssessment, publicQuestions, REQUIRED_ASSESSMENTS, selectAssessmentQuestions, validateAssessmentAnswers, type AssessmentKind, type AssessmentQuestion } from './candidate-assessment.rules';
import type { SaveCandidateAssessmentDto } from './dto/candidate-assessment.dto';

const REUSE_MONTHS = 6;
const reuseCutoff = () => { const date = new Date(); date.setMonth(date.getMonth() - REUSE_MONTHS); return date; };

@Injectable()
export class CandidateAssessmentsService {
  private readonly logger = new Logger(CandidateAssessmentsService.name);
  constructor(private readonly prisma: PrismaService, private readonly mail: MailService) {}

  async list(accountId: string, jobId: string, notify = true) {
    await this.checkJob(accountId, jobId);
    if (!notify) return this.preview(accountId, jobId);
    const rows = await Promise.all(ASSESSMENT_KINDS.map(kind => this.ensureForJob(accountId, jobId, kind)));
    await this.unlockFollowingStages(accountId, jobId, rows);
    return this.summaries(rows);
  }

  private async preview(accountId: string, jobId: string) {
    const select = { kind: true, status: true, score: true, completedAt: true, sourceAssessmentId: true, shareConsent: true };
    const current = await this.prisma.candidatePortalAssessment.findMany({ where: { accountId, jobId }, select });
    const cutoff = reuseCutoff();
    const rows = await Promise.all(ASSESSMENT_KINDS.map(async kind => {
      const local = current.find(row => row.kind === kind);
      if (local?.status === 'IN_PROGRESS' || (local?.completedAt && local.completedAt >= cutoff)) return local;
      const reusable = await this.prisma.candidatePortalAssessment.findFirst({
        where: { accountId, kind, status: 'COMPLETED', completedAt: { gte: cutoff } }, orderBy: { completedAt: 'desc' }, select: { ...select, id: true },
      });
      return reusable ? { ...reusable, sourceAssessmentId: reusable.id, shareConsent: false }
        : { kind, status: 'NOT_STARTED', score: null, completedAt: null, sourceAssessmentId: null, shareConsent: false };
    }));
    return this.summaries(rows);
  }

  private summaries(rows: Pick<CandidatePortalAssessment, 'kind' | 'status' | 'score' | 'completedAt' | 'sourceAssessmentId' | 'shareConsent'>[]) {
    const completed = new Set(rows.filter(row => row.status === 'COMPLETED').map(row => row.kind));
    return ASSESSMENT_KINDS.map(kind => {
      const row = rows.find(item => item.kind === kind)!;
      const prerequisites = ASSESSMENT_PREREQUISITES[kind] ?? [];
      return { kind, title: ASSESSMENT_LABELS[kind], required: REQUIRED_ASSESSMENTS.includes(kind), available: row.status === 'COMPLETED' || prerequisites.every(required => completed.has(required)), status: row.status, score: row.score, completedAt: row.completedAt, shareConsent: row.shareConsent, reused: Boolean(row.sourceAssessmentId), expiresAt: row.completedAt ? this.expiry(row.completedAt) : null };
    });
  }

  private expiry(completedAt: Date) { const date = new Date(completedAt); date.setMonth(date.getMonth() + REUSE_MONTHS); return date; }

  private findForJob(accountId: string, jobId: string, kind: AssessmentKind) {
    return this.prisma.candidatePortalAssessment.findUnique({ where: { accountId_jobId_kind: { accountId, jobId, kind } } });
  }

  private async checkJob(accountId: string, jobId: string) {
    if (isUUID(jobId)) {
      const job = await this.prisma.job.findFirst({
        where: { id: jobId, OR: [availablePublicJob(), { candidatePortalAssessments: { some: { accountId } } }] },
        select: { id: true },
      });
      if (job) return;
    }
    throw new NotFoundException('Vaga não encontrada.');
  }

  private async ensureForJob(accountId: string, jobId: string, kind: AssessmentKind): Promise<CandidatePortalAssessment> {
    const existing = await this.findForJob(accountId, jobId, kind);
    const cutoff = reuseCutoff();
    if (existing?.status === 'IN_PROGRESS' || (existing?.completedAt && existing.completedAt >= cutoff)) return existing;
    const reusable = await this.prisma.candidatePortalAssessment.findFirst({ where: { accountId, kind, status: 'COMPLETED', completedAt: { gte: cutoff } }, orderBy: { completedAt: 'desc' } });
    if (existing?.status === 'NOT_STARTED' && !reusable) return existing;
    const data: Prisma.CandidatePortalAssessmentUncheckedCreateInput = reusable
      ? { accountId, jobId, kind, bankVersion: reusable.bankVersion, sourceAssessmentId: reusable.id, questions: reusable.questions as Prisma.InputJsonValue, answers: reusable.answers as Prisma.InputJsonValue, essay: reusable.essay, score: reusable.score, completedAt: reusable.completedAt, shareConsent: false, status: 'COMPLETED', notificationSentAt: null }
      : { accountId, jobId, kind, bankVersion: BANK_VERSION, questions: selectAssessmentQuestions(kind), answers: {}, essay: '', score: null, shareConsent: false, sourceAssessmentId: null, completedAt: null, status: 'NOT_STARTED', notificationSentAt: null };
    if (existing) {
      await this.prisma.candidatePortalAssessment.updateMany({
        where: { id: existing.id, status: existing.status, revision: existing.revision },
        data: { ...data, revision: { increment: 1 } },
      });
      return this.prisma.candidatePortalAssessment.findUniqueOrThrow({ where: { id: existing.id } });
    }
    try {
      return await this.prisma.candidatePortalAssessment.create({ data });
    } catch (error) {
      if ((error as { code?: string }).code !== 'P2002') throw error;
      return this.prisma.candidatePortalAssessment.findUniqueOrThrow({ where: { accountId_jobId_kind: { accountId, jobId, kind } } });
    }
  }

  private present(row: CandidatePortalAssessment) {
    const kind = assessmentKind(row.kind);
    return { id: row.id, kind, title: ASSESSMENT_LABELS[kind], status: row.status, revision: row.revision, questions: publicQuestions(row.questions as AssessmentQuestion[]), answers: row.answers, essay: row.essay, score: row.score, shareConsent: row.shareConsent, completedAt: row.completedAt, prompt: kind === 'ESSAY' ? ESSAY_PROMPT : null, rubric: kind === 'ESSAY' ? ESSAY_RUBRIC : [], required: REQUIRED_ASSESSMENTS.includes(kind), reused: Boolean(row.sourceAssessmentId), expiresAt: row.completedAt ? this.expiry(row.completedAt) : null };
  }

  async start(accountId: string, jobId: string, rawKind: string) {
    const kind = assessmentKind(rawKind);
    await this.checkJob(accountId, jobId);
    const row = await this.ensureForJob(accountId, jobId, kind);
    if (row.status === 'COMPLETED') return this.present(row);
    const prerequisites = ASSESSMENT_PREREQUISITES[kind] ?? [];
    if (prerequisites.length) {
      const previous = await Promise.all(prerequisites.map(required => this.ensureForJob(accountId, jobId, required)));
      if (previous.some(item => item.status !== 'COMPLETED')) throw new BadRequestException('Conclua as etapas anteriores desta vaga antes de iniciar esta avaliação.');
    }
    if (row.status === 'NOT_STARTED') {
      await this.prisma.candidatePortalAssessment.updateMany({ where: { id: row.id, status: 'NOT_STARTED', revision: row.revision }, data: { status: 'IN_PROGRESS' } });
      return this.present(await this.prisma.candidatePortalAssessment.findUniqueOrThrow({ where: { id: row.id } }));
    }
    return this.present(row);
  }

  async save(accountId: string, jobId: string, rawKind: string, dto: SaveCandidateAssessmentDto) {
    const kind = assessmentKind(rawKind);
    const row = await this.findForJob(accountId, jobId, kind);
    if (!row) throw new NotFoundException('Inicie a avaliação desta vaga primeiro.');
    if (row.status === 'COMPLETED') throw new ConflictException('Esta avaliação desta vaga já foi concluída.');
    if (row.status !== 'IN_PROGRESS') throw new BadRequestException('Inicie esta etapa antes de salvar respostas.');
    const questions = row.questions as AssessmentQuestion[];
    const answers = validateAssessmentAnswers(questions, dto.answers, dto.complete);
    const essay = dto.essay.trim();
    if (kind !== 'ESSAY' && essay) throw new BadRequestException('Este questionário não recebe redação.');
    if (kind === 'ESSAY' && dto.complete && (essayWordCount(essay) < 150 || essayWordCount(essay) > 600)) throw new BadRequestException('A redação deve ter entre 150 e 600 palavras.');
    const data = { answers, essay, shareConsent: dto.shareConsent, revision: { increment: 1 }, status: dto.complete ? 'COMPLETED' : 'IN_PROGRESS', completedAt: dto.complete ? new Date() : null, score: dto.complete && (kind === 'PORTUGUESE' || kind === 'MATH') ? gradeAssessment(questions, answers) : null };
    const updated = await this.prisma.candidatePortalAssessment.updateMany({ where: { id: row.id, accountId, jobId, revision: dto.revision, status: 'IN_PROGRESS' }, data });
    if (!updated.count) throw new ConflictException('Outra aba atualizou esta avaliação. Reabra a avaliação para carregar a versão salva.');
    const saved = await this.prisma.candidatePortalAssessment.findUniqueOrThrow({ where: { id: row.id } });
    if (dto.complete) await this.unlockFollowingStages(accountId, jobId);
    return this.present(saved);
  }

  private async sendStageNotice(accountId: string, jobId: string, stageRow: CandidatePortalAssessment, stage: 'ESSAY' | 'PREFERENCES') {
    if (stageRow.status !== 'NOT_STARTED') return;
    const claimedAt = new Date();
    const claim = await this.prisma.candidatePortalAssessment.updateMany({ where: { id: stageRow.id, notificationSentAt: null }, data: { notificationSentAt: claimedAt } });
    if (!claim.count) return;
    try {
      const account = await this.prisma.candidateAccount.findUnique({ where: { id: accountId }, select: { email: true, name: true, verifiedAt: true } });
      if (!account?.email || !account.verifiedAt) throw new Error('Candidato sem e-mail confirmado.');
      const origin = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'https://innovationia.com.br').replace(/\/$/, '');
      const result = await this.mail.send(account.email, candidateAssessmentStageEmail({ name: account.name || 'candidato', stage, url: `${origin}/carreira/avaliacoes?jobId=${encodeURIComponent(jobId)}` }));
      if (!result.sent) throw new Error(result.error || 'E-mail não enviado.');
    } catch (error) {
      await this.prisma.candidatePortalAssessment.updateMany({ where: { id: stageRow.id, notificationSentAt: claimedAt }, data: { notificationSentAt: null } });
      this.logger.warn(`Aviso de etapa da avaliação não enviado: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async unlockFollowingStages(accountId: string, jobId: string, existingRows?: CandidatePortalAssessment[]) {
    try {
      const rows = existingRows ?? await Promise.all(ASSESSMENT_KINDS.map(kind => this.ensureForJob(accountId, jobId, kind)));
      const completed = new Set(rows.filter(row => row.status === 'COMPLETED').map(row => row.kind));
      const essay = rows.find(row => row.kind === 'ESSAY')!;
      if (completed.has('PORTUGUESE') && completed.has('MATH')) await this.sendStageNotice(accountId, jobId, essay, 'ESSAY');
      if (completed.has('ESSAY') && !rows.some(row => ['CULTURE', 'WORK_STYLE'].includes(row.kind) && row.notificationSentAt)) {
        const preferences = rows.find(row => ['CULTURE', 'WORK_STYLE'].includes(row.kind) && row.status === 'NOT_STARTED');
        if (preferences) await this.sendStageNotice(accountId, jobId, preferences, 'PREFERENCES');
      }
    } catch (error) {
      this.logger.warn(`Próxima etapa da avaliação não liberada: ${error instanceof Error ? error.message : error}`);
    }
  }

  async share(accountId: string, jobId: string, rawKind: string, shareConsent: boolean) {
    const kind = assessmentKind(rawKind);
    const result = await this.prisma.candidatePortalAssessment.updateMany({ where: { accountId, jobId, kind, status: 'COMPLETED' }, data: { shareConsent, revision: { increment: 1 } } });
    if (!result.count) throw new NotFoundException('Avaliação concluída desta vaga não encontrada.');
    return { shareConsent };
  }

  async sharedForApplication(companyId: string, applicationId: string) {
    const application = await this.prisma.application.findFirst({ where: { id: applicationId, companyId, anonymizedAt: null }, select: { portalAccountId: true, jobId: true } });
    if (!application) throw new NotFoundException('Candidatura não encontrada.');
    if (!application.portalAccountId) return [];
    const account = await this.prisma.candidateAccount.findUnique({ where: { id: application.portalAccountId }, select: { id: true, verifiedAt: true } });
    if (!account?.verifiedAt) return [];
    const rows = await this.prisma.candidatePortalAssessment.findMany({ where: { accountId: account.id, jobId: application.jobId, status: 'COMPLETED', shareConsent: true, completedAt: { gte: reuseCutoff() } } });
    return rows.map(row => ({ kind: row.kind, title: ASSESSMENT_LABELS[row.kind as AssessmentKind], score: row.score, completedAt: row.completedAt, essay: row.kind === 'ESSAY' ? row.essay : null, rubric: row.kind === 'ESSAY' ? ESSAY_RUBRIC : [], preferences: ['CULTURE', 'WORK_STYLE'].includes(row.kind) ? (row.questions as AssessmentQuestion[]).map(question => ({ text: question.text, answer: question.options[(row.answers as Record<string, number>)[question.id]] })) : [] }));
  }
}
