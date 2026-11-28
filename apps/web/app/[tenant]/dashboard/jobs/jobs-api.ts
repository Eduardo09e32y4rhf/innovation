import { criterionPayload, questionPayload } from './payloads';
import { API_URL, ApiError, request } from '@/app/lib/api';
import { readAuthSession } from '@/app/lib/auth-session';

import type { CreatedRequest, DocumentsPayload } from './_components/documents-model';
import type {
  ApplicationDetail,
  ApplicationFilters,
  ApplicationsPayload,
  Criterion,
  HirePayload,
  HireResult,
  InterviewDefaults,
  InterviewPayload,
  InternalJob,
  InternalLookup,
  Job,
  JobPayload,
  Pipeline,
  Question,
  SavedView,
  Stage,
  Stats,
  Tag,
} from './types';

const enc = encodeURIComponent;

function query(filters: ApplicationFilters = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== null && String(value).trim() !== '') params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function download(path: string, fallbackName: string) {
  const token = readAuthSession().token;
  const response = await fetch(`${API_URL}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new ApiError(response.status, payload?.error?.message || payload?.message || 'Não foi possível baixar o arquivo.', payload);
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const encodedName = disposition.match(/filename="([^"]+)"/i)?.[1];
  const filename = encodedName ? decodeURIComponent(encodedName) : fallbackName;
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export type CandidateComparison = {
  job: { id: string; title: string };
  criteria: { id: string; name: string; weight: number }[];
  questions: { id: string; label: string; type: string }[];
  best: Record<string, string[]>;
  candidates: Array<{
    applicationId: string; name: string; email: string | null; stage: string | null; status: string; source: string | null; appliedAt: string; knockedOut: boolean;
    screeningScore: number | null; evaluationScore: number | null; evaluationsHidden: boolean; criteria: Record<string, { average: number | null; count: number }>;
    feedback: { authorName: string | null; recommendation: string; average: number | null; notes: string | null; interviewAt: string; mine: boolean }[]; feedbackHidden: number;
    answers: Record<string, string>; documents: { label: string; status: string }[];
  }>;
};

export type JobCosts = { costAmount: number | null; sources: { source: string; amount: number }[] };

export type TalentCard = {
  id: string; name: string; age: number | null; profession: string | null; skills: string[]; city: string | null; state: string | null; neighborhood: string | null;
  education: { level: string; status: string; course: string; school: string }[]; highestEducation: string | null;
  hasDriverLicense: boolean | null; driverLicenseCategory: string | null; hasResume: boolean; alreadyApplied: boolean; invites: { jobId: string; status: string }[];
};
export type TalentPage = { total: number; page: number; pageSize: number; truncated: boolean; items: TalentCard[] };
export type TalentFilters = { q?: string; city?: string; state?: string; education?: string; license?: string; category?: string; page?: number };

export const jobsApi = {
  talentSearch: (filters: TalentFilters) => request<TalentPage>(`/talent-pool${query(filters as unknown as ApplicationFilters)}`),
  talentInvite: (id: string, body: { jobId: string; message?: string }) => request<{ id: string; emailSent: boolean }>(`/talent-pool/${enc(id)}/invite`, { method: 'POST', body }),
  downloadTalentResume: (id: string, name = 'curriculo') => download(`/talent-pool/${enc(id)}/resume`, name),

  list: () => request<Job[]>('/jobs'),
  get: (id: string) => request<Job>(`/jobs/${enc(id)}`),
  titleSuggestions: () => request<{ titles: { title: string; source: 'company' | 'job'; department?: string | null }[] }>('/jobs/title-suggestions'),
  create: (payload: JobPayload) => request<Job>('/jobs', { method: 'POST', body: payload }),
  update: (id: string, payload: Partial<JobPayload>) => request<Job>(`/jobs/${enc(id)}`, { method: 'PATCH', body: payload }),
  remove: (id: string, mode: 'archive' | 'permanent' = 'archive') => request<{ deleted: boolean; archived?: boolean }>(`/jobs/${enc(id)}?mode=${mode}`, { method: 'DELETE' }),
  compare: (jobId: string, ids: string[]) => request<CandidateComparison>(`/jobs/${enc(jobId)}/compare?ids=${ids.map(enc).join(',')}`),
  history: (id: string) => request<{ id: string; action: string; label: string; createdAt: string; userName: string | null; metadata: Record<string, unknown> }[]>(`/jobs/${enc(id)}/history`),
  costs: (jobId: string) => request<JobCosts>(`/recruitment-metrics/jobs/${enc(jobId)}/costs`),
  saveCosts: (jobId: string, body: { costAmount?: number | null; sources: { source: string; amount: number }[] }) => request<JobCosts>(`/recruitment-metrics/jobs/${enc(jobId)}/costs`, { method: 'PUT', body }),
  metricsCsv: (params: { from: string; to: string; jobId?: string }) => download(`/recruitment-metrics/export${query(params as unknown as ApplicationFilters)}`, 'relatorio-recrutamento.csv'),
  duplicate: (id: string) => request<Job>(`/jobs/${enc(id)}/duplicate`, { method: 'POST', body: {} }),
  rescore: (id: string) => request<{ queued: number }>(`/jobs/${enc(id)}/rescore`, { method: 'POST', body: {} }),

  internalJobs: () => request<InternalJob[]>('/internal-jobs'),
  internalLookup: (registration: string) => request<InternalLookup>(`/internal-jobs/lookup?registration=${enc(registration)}`),
  internalApply: (jobId: string, body: { registration: string; phone?: string; email?: string; coverLetter?: string }) => request<{ received: boolean; applicationId: string; rhNotified: boolean }>(`/internal-jobs/${enc(jobId)}/apply`, { method: 'POST', body }),

  stats: () => request<Stats>('/jobs/stats'),
  talent: (q = '') => request<{ id: string; name: string; email?: string | null; phone?: string | null; status: string; applications: { id: string; jobId: string; status: string; job: { title: string } }[] }[]>(`/jobs/talent${q ? `?q=${enc(q)}` : ''}`),

  pipeline: () => request<Pipeline>('/jobs/pipeline'),
  savePipeline: (stages: Stage[], name?: string) => request<Pipeline>('/jobs/pipeline', { method: 'PUT', body: { name, stages: stages.map(({ id, name, color, kind, automation, automationConfig, notifyCandidate, candidateLabel, slaDays }) => ({ id, name, color, kind, automation, automationConfig, notifyCandidate, candidateLabel, slaDays: slaDays ?? null })) } }),

  questions: (jobId: string) => request<(Question & { id: string })[]>(`/jobs/${enc(jobId)}/questions`),
  saveQuestions: (jobId: string, questions: Question[]) => request<(Question & { id: string })[]>(`/jobs/${enc(jobId)}/questions`, { method: 'PUT', body: { questions: questions.map(questionPayload) } }),
  criteria: (jobId: string) => request<(Criterion & { id: string })[]>(`/jobs/${enc(jobId)}/criteria`),
  saveCriteria: (jobId: string, criteria: Criterion[]) => request<(Criterion & { id: string })[]>(`/jobs/${enc(jobId)}/criteria`, { method: 'PUT', body: { criteria: criteria.map(criterionPayload) } }),

  applications: (jobId: string, filters?: ApplicationFilters) => request<ApplicationsPayload>(`/jobs/${enc(jobId)}/applications${query(filters)}`),
  application: (id: string) => request<ApplicationDetail>(`/jobs/applications/${enc(id)}`),
  move: (id: string, body: { stageId: string; note?: string; rejectionReason?: string; rejectionCode?: string }) => request<import('./types').MoveApplicationResult>(`/jobs/applications/${enc(id)}/stage`, { method: 'PATCH', body }),
  bulk: (body: { ids: string[]; action: 'MOVE' | 'TAG_ADD' | 'TAG_REMOVE' | 'FAVORITE'; stageId?: string; tagId?: string; value?: boolean; rejectionReason?: string; rejectionCode?: string }) =>
    request<{ moved?: number; failed?: number; errors?: string[]; updated?: number }>('/jobs/applications/bulk', { method: 'POST', body }),
  favorite: (id: string, favorite: boolean) => request<unknown>(`/jobs/applications/${enc(id)}/favorite`, { method: 'PATCH', body: { favorite } }),
  addNote: (id: string, body: string) => request<unknown>(`/jobs/applications/${enc(id)}/notes`, { method: 'POST', body: { body } }),
  saveEvaluations: (id: string, evaluations: { criterionId: string; score: number; comment?: string }[]) =>
    request<ApplicationDetail>(`/jobs/applications/${enc(id)}/evaluations`, { method: 'PUT', body: { evaluations } }),
  addInterview: (id: string, body: InterviewPayload) =>
    request<{ id: string; emailed: boolean; emailRequested: boolean }>(`/jobs/applications/${enc(id)}/interviews`, { method: 'POST', body }),
  removeInterview: (id: string, interviewId: string) => request<{ deleted: boolean; emailed?: boolean }>(`/jobs/applications/${enc(id)}/interviews/${enc(interviewId)}`, { method: 'DELETE' }),
  interviewDefaults: (id: string) => request<InterviewDefaults>(`/jobs/applications/${enc(id)}/interview-defaults`),
  setTags: (id: string, tagIds: string[]) => request<unknown>(`/jobs/applications/${enc(id)}/tags`, { method: 'PUT', body: { tagIds } }),
  hire: (applicationId: string, payload: HirePayload) => request<HireResult>(`/jobs/applications/${enc(applicationId)}/hire`, { method: 'POST', body: payload }),

  tags: () => request<Tag[]>('/jobs/tags'),
  createTag: (name: string, color?: string) => request<Tag>('/jobs/tags', { method: 'POST', body: { name, color } }),
  deleteTag: (id: string) => request<unknown>(`/jobs/tags/${enc(id)}`, { method: 'DELETE' }),

  views: () => request<SavedView[]>('/jobs/views'),
  createView: (name: string, filters: ApplicationFilters) => request<SavedView>('/jobs/views', { method: 'POST', body: { name, filters } }),
  deleteView: (id: string) => request<unknown>(`/jobs/views/${enc(id)}`, { method: 'DELETE' }),

  recruiters: (jobId: string) => request<{ userId: string; name: string; role: string; assignedAt: string }[]>(`/jobs/${enc(jobId)}/recruiters`),
  eligibleRecruiters: () => request<{ id: string; name: string; role: string }[]>('/jobs/recruiters/eligible'),
  assignRecruiters: (jobId: string, userIds: string[]) => request<{ userId: string }[]>(`/jobs/${enc(jobId)}/recruiters`, { method: 'PUT', body: { userIds } }),

  // Documentos do candidato (RH e RH - R&S). O token do link so volta na criacao.
  documentKit: (applicationId: string) => request<{ configured: boolean; employmentType: string | null; items: Array<{ label: string; required: boolean; docType: string }> }>(`/jobs/applications/${enc(applicationId)}/document-kit`),
  documents: (applicationId: string) => request<DocumentsPayload>(`/jobs/applications/${enc(applicationId)}/documents`),
  createDocumentRequest: (applicationId: string, items: string[], expiresInDays?: number, sendEmail?: boolean) => request<CreatedRequest>(`/jobs/applications/${enc(applicationId)}/document-requests`, { method: 'POST', body: { items, expiresInDays, sendEmail } }),
  revokeDocumentRequest: (requestId: string) => request<{ revoked: boolean }>(`/jobs/document-requests/${enc(requestId)}`, { method: 'DELETE' }),
  reviewDocument: (documentId: string, decision: 'APPROVED' | 'RETURNED', reason?: string, expiresAt?: string) => request<{ id: string; status: string; emailed?: boolean }>(`/jobs/documents/${enc(documentId)}/review`, { method: 'POST', body: { decision, reason, ...(expiresAt ? { expiresAt } : {}) } }),
  reissueDocumentRequest: (requestId: string, expiresInDays?: number, sendEmail?: boolean) => request<CreatedRequest>(`/jobs/document-requests/${enc(requestId)}/reissue`, { method: 'POST', body: { expiresInDays, sendEmail } }),
  selectApplication: (applicationId: string) => request<{ selected: boolean }>(`/jobs/applications/${enc(applicationId)}/select`, { method: 'POST', body: {} }),
  forwardApplication: (applicationId: string) => request<{ forwarded: boolean; alreadyForwarded: boolean }>(`/jobs/applications/${enc(applicationId)}/forward`, { method: 'POST', body: {} }),
  downloadDocument: (documentId: string, name = 'documento') => download(`/jobs/documents/${enc(documentId)}/download`, name),

  downloadResume: (applicationId: string, name = 'curriculo') => download(`/jobs/applications/${enc(applicationId)}/resume`, name),
  exportCsv: (jobId: string, filters?: ApplicationFilters) => download(`/jobs/${enc(jobId)}/applications/export${query(filters)}`, 'candidatos.csv'),
};
