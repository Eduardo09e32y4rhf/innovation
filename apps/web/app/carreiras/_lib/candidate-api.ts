import { fetchPublic } from './public-jobs';
import type { candidateProfileStrength } from '../../../../api/src/modules/jobs/candidate-profile-strength';
import type { JobTranslations } from './job-translations';

/** Cliente da Área do candidato (/candidate-portal). A sessão é separada do login de empresa. */
const TOKEN_KEY = 'ir_candidate_token';
export const CANDIDATE_SESSION_EVENT = 'candidate-session-change';
let memoryToken: string | null = null;
let memoryOnly = false;

export function getCandidateToken(): string | null {
  if (memoryOnly) return memoryToken;
  try { return window.localStorage.getItem(TOKEN_KEY); } catch { return memoryToken; }
}
export function setCandidateToken(token: string | null) {
  memoryToken = token;
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token); else window.localStorage.removeItem(TOKEN_KEY);
    memoryOnly = false;
  } catch { memoryOnly = true; }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CANDIDATE_SESSION_EVENT));
}

export type EducationItem = { level: string; status: string; course: string; school: string };
export type PortalAssessmentSummary = { kind: string; title: string; required: boolean; available?: boolean; status: string; score?: number | null; shareConsent?: boolean; reused?: boolean; expiresAt?: string | null };
export type PortalAssessment = PortalAssessmentSummary & { id: string; revision: number; questions: { id: string; text: string; options: string[] }[]; answers: Record<string, number>; essay: string; prompt: string | null; rubric: string[] };
export const EDUCATION_LEVELS = ['Ensino fundamental', 'Ensino médio', 'Técnico', 'Superior', 'Pós-graduação'] as const;
export const EDUCATION_STATUS = ['Completo', 'Cursando', 'Incompleto'] as const;

export type ExperienceItem = { role: string; company: string; start: string | null; end: string | null; current: boolean; description: string };

export type CandidateProfile = {
  email: string; emailVerified: boolean; name: string | null; cpf: string | null; phone: string | null;
  cep: string | null; street: string | null; streetNumber: string | null; addressComplement: string | null; neighborhood: string | null; city: string | null; state: string | null;
  birthDate: string | null; profession: string | null; skills: string[]; hasDriverLicense: boolean | null; driverLicenseCategory: string[]; talentPoolConsent: boolean;
  education: EducationItem[];
  about: string | null; experience: ExperienceItem[];
  resume: { name: string | null; type: string | null; size: number | null } | null;
  consent: boolean; admissionShareConsent: boolean;
  completeness: { percent: number; missing: string[]; complete: boolean };
  checklist: { key: string; label: string; done: boolean }[];
  languages?: string[];
  strength?: ReturnType<typeof candidateProfileStrength>;
  xp: number;
};

export type CareerMatch = { met: string[]; partial: string[]; hasProfile: boolean; missingMandatory: boolean; score: number; level: 'ideal' | 'warn' | 'bad'; missing: string[]; requirements: { label: string; must: boolean; met: boolean }[] };
export type CareerJob = import('./public-jobs').PublicJob & { match: CareerMatch };

export const LICENSE_CATEGORIES = ['A', 'B', 'AB', 'C', 'D', 'E', 'AC', 'AD', 'AE'] as const;

export type CandidateInvite = { id: string; status: 'SENT' | 'APPLIED' | 'DECLINED'; message: string | null; createdAt: string; jobId: string; companyId: string; job: string; translations?: JobTranslations | null; company: string; open: boolean };

export type CandidateApplication = {
  id: string; jobId: string; job: string; translations?: JobTranslations | null; company: string; appliedAt: string; status: string; statusLabel: string; stage: string | null; closed: boolean; isFinal: boolean;
  timeline: { at: string; label: string }[];
  funnel: { status: string; stage: string; count: number | null; label: string }[] | null;
  /** Proxima entrevista ja enviada por e-mail ao candidato. */
  interview?: { scheduledAt: string; mode: 'PRESENCIAL' | 'ONLINE' | null; location: string | null; meetingUrl: string | null; durationMinutes: number | null } | null;
};

async function authed<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getCandidateToken();
  const isForm = typeof FormData !== 'undefined' && init.body instanceof FormData;
  return fetchPublic(`/candidate-portal${path}`, {
    ...init,
    headers: { ...(isForm || init.body == null ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
  }) as Promise<T>;
}

async function careerAuthed<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getCandidateToken();
  return fetchPublic(path, {
    ...init,
    headers: { ...(init.body == null ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
  }) as Promise<T>;
}

export const candidateApi = {
  assessments: (jobId: string, preview = false) => authed<PortalAssessmentSummary[]>(`/assessments?jobId=${encodeURIComponent(jobId)}${preview ? '&preview=1' : ''}`),
  startAssessment: (jobId: string, kind: string) => authed<PortalAssessment>(`/assessments/${encodeURIComponent(kind)}/start?jobId=${encodeURIComponent(jobId)}`, { method: 'POST' }),
  saveAssessment: (jobId: string, kind: string, data: { revision: number; answers: Record<string, number>; essay: string; complete: boolean; shareConsent: boolean }) => authed<PortalAssessment>(`/assessments/${encodeURIComponent(kind)}?jobId=${encodeURIComponent(jobId)}`, { method: 'PUT', body: JSON.stringify(data) }),
  shareAssessment: (jobId: string, kind: string, shareConsent: boolean) => authed<{ shareConsent: boolean }>(`/assessments/${encodeURIComponent(kind)}/sharing?jobId=${encodeURIComponent(jobId)}`, { method: 'PUT', body: JSON.stringify({ shareConsent }) }),
  register: (email: string, password: string, name?: string) => authed<{ token: string; expiresAt: string }>('/auth/register', { method: 'POST', body: JSON.stringify({ email, password, name: name || undefined }) }),
  login: (email: string, password: string) => authed<{ token: string; expiresAt: string }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  forgotPassword: (email: string) => authed<{ sent: boolean }>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (email: string, code: string, password: string) => authed<{ token: string; expiresAt: string }>('/auth/reset-password', { method: 'POST', body: JSON.stringify({ email, code, password }) }),
  verifyEmail: (code: string) => authed<CandidateProfile>('/auth/verify-email', { method: 'POST', body: JSON.stringify({ code }) }),
  resendVerification: () => authed<{ sent: boolean; alreadyVerified?: boolean }>('/auth/resend-verification', { method: 'POST' }),
  logout: () => authed<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  me: () => authed<CandidateProfile>('/me'),
  cep: (cep: string) => authed<{ street: string; neighborhood: string; city: string; state: string }>(`/cep/${encodeURIComponent(cep.replace(/\D/g, ''))}`),
  update: (data: Partial<Omit<CandidateProfile, 'email' | 'resume' | 'completeness' | 'checklist'>>) => authed<CandidateProfile>('/me', { method: 'PUT', body: JSON.stringify(data) }),
  uploadResume: (file: File) => { const body = new FormData(); body.append('resume', file, file.name); return authed<CandidateProfile>('/me/resume', { method: 'PUT', body }); },
  remove: () => authed<{ deleted: boolean }>('/me', { method: 'DELETE' }),
  invites: () => authed<CandidateInvite[]>('/invites'),
  declineInvite: (id: string) => authed<{ ok: boolean }>(`/invites/${encodeURIComponent(id)}/decline`, { method: 'POST' }),
  applications: () => authed<{ applications: CandidateApplication[]; appliedJobIds: string[] }>('/applications'),
  savedJobs: () => authed<{ jobs: import('./public-jobs').PublicJob[] }>('/saved-jobs'),
  saveJob: (id: string) => authed<{ saved: boolean }>(`/saved-jobs/${encodeURIComponent(id)}`, { method: 'POST' }),
  unsaveJob: (id: string) => authed<{ saved: boolean }>(`/saved-jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  missions: () => authed<{ xp: number; missions: { key: string; title: string; xp: number; done: boolean }[] }>('/missions'),
  careerJobs: () => careerAuthed<{ jobs: CareerJob[] }>('/careers/jobs?withMatch=1'),
  match: (id: string) => careerAuthed<CareerMatch>(`/careers/jobs/${encodeURIComponent(id)}/match`),
  simulateMatch: (id: string, hypothetical: { edu?: string; cnh?: string[]; skills?: string[] }) => careerAuthed<CareerMatch>(`/careers/jobs/${encodeURIComponent(id)}/match/simulate`, { method: 'POST', body: JSON.stringify(hypothetical) }),
  withdraw: (applicationId: string) => authed<{ withdrawn: boolean }>(`/applications/${encodeURIComponent(applicationId)}/withdraw`, { method: 'POST' }),
  applyWithProfile: (jobId: string, input: { answers: Record<string, string | string[]>; coverLetter?: string; consent: boolean; source?: string }) =>
    authed<{ received: boolean; applicationId?: string }>(`/jobs/${encodeURIComponent(jobId)}/apply`, { method: 'POST', body: JSON.stringify(input) }),
};

/** Sessão inválida/expirada: limpa o token e manda para o login. */
export function isUnauthorized(error: unknown) {
  return typeof error === 'object' && error !== null && (error as { status?: number }).status === 401;
}
