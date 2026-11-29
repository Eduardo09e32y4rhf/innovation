import { turnstileHeaders } from '@/app/lib/turnstile';
import { createSingleFlight, mutationFlightKey } from '@/app/lib/single-flight';
import { normalizeJobTranslations, normalizeQuestionTranslations, type JobTranslations, type QuestionTranslations } from './job-translations';

export const CAREERS_API_URL = process.env.NEXT_PUBLIC_API_URL || '/api';
export const MAX_RESUME_SIZE = 5 * 1024 * 1024;
export const ACCEPTED_RESUME_EXTENSIONS = ['pdf', 'docx'] as const;

export type PublicCompany = {
  id: string;
  name: string;
  slug?: string | null;
  logoUrl?: string | null;
  primaryColor?: string | null;
  description?: string | null;
  city?: string | null;
  state?: string | null;
};

export type PublicJob = {
  id: string;
  companyId: string;
  title: string;
  description: string;
  location?: string | null;
  employmentType?: string | null;
  salaryRange?: string | null;
  benefits: string[];
  status: 'OPEN' | 'CLOSED' | string;
  department?: string | null;
  workMode?: string | null;
  seniority?: string | null;
  openings: number;
  requirements: string[];
  salaryMin?: number | null;
  salaryMax?: number | null;
  salaryHidden: boolean;
  pcd: boolean;
  deadline?: string | null;
  questions: PublicQuestion[];
  translations?: JobTranslations | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  company?: PublicCompany | null;
  /** Vaga encerrada ainda visível (até 30 dias): não recebe candidaturas. */
  closed?: boolean;
  closedAt?: string | null;
};

export type PublicQuestion = {
  id: string;
  label: string;
  type: 'TEXT' | 'LONG' | 'SELECT' | 'MULTI' | 'YESNO' | 'NUMBER';
  required: boolean;
  options: string[];
  translations?: QuestionTranslations | null;
};

export type PublicJobsResult = {
  company: PublicCompany;
  jobs: PublicJob[];
};

export type JobApplicationInput = {
  name: string;
  email: string;
  phone: string;
  linkedinUrl?: string;
  coverLetter?: string;
  postalCode?: string;
  salaryExpectation?: string;
  availableFrom?: string;
  yearsExperience?: string;
  reportedSkills?: string;
  consent: boolean;
  website?: string;
  source?: string;
  gender?: string;
  race?: string;
  pcd?: string;
  talentPoolOptIn?: boolean;
  sensitiveConsent?: boolean;
  resume: File;
  answers?: Record<string, string | string[]>;
};

export function normalizeInternationalPhone(value: string): string {
  const trimmed = value.trim();
  let digits = trimmed.replace(/\D/g, '');

  if (trimmed.startsWith('00')) {
    digits = digits.slice(2);
  } else if (!trimmed.startsWith('+') && digits.length >= 10 && digits.length <= 11) {
    digits = `55${digits}`;
  }

  return digits;
}

export function isValidInternationalPhoneInput(value: string): boolean {
  const trimmed = value.trim();
  if (value.length > 40 || !/^\+?[\d\s().-]+$/.test(trimmed)) return false;
  const rawDigits = trimmed.replace(/\D/g, '');
  const hasCountryCodeWithoutPrefix = rawDigits.startsWith('55') && [12, 13].includes(rawDigits.length);
  if (!trimmed.startsWith('+') && !trimmed.startsWith('00') && !hasCountryCodeWithoutPrefix && ![10, 11].includes(rawDigits.length)) {
    return false;
  }
  const digits = normalizeInternationalPhone(value);
  return digits.length >= 8 && digits.length <= 15;
}

export class CareersApiError extends Error {
  status: number;
  fields: Record<string, string>;

  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'CareersApiError';
    this.status = status;
    this.fields = fields;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unwrap(value: unknown): unknown {
  const record = asRecord(value);
  if (!record) return value;
  if ('success' in record && 'data' in record) return unwrap(record.data);
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizeCompany(value: unknown, fallbackId: string): PublicCompany {
  const record = asRecord(value) ?? {};
  const name =
    optionalString(record.name) ??
    optionalString(record.tradeName) ??
    optionalString(record.legalName) ??
    'Empresa';

  return {
    id: optionalString(record.id) ?? fallbackId,
    name,
    slug: optionalString(record.slug),
    logoUrl: optionalString(record.logoUrl),
    primaryColor: optionalString(record.primaryColor),
    description: optionalString(record.description),
    city: optionalString(record.city),
    state: optionalString(record.state),
  };
}

function normalizeBenefits(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }

  if (typeof value === 'string') {
    return value
      .split(/[\n,;]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

function normalizeQuestions(value: unknown): PublicQuestion[] {
  if (!Array.isArray(value)) return [];
  const types = ['TEXT', 'LONG', 'SELECT', 'MULTI', 'YESNO', 'NUMBER'];
  return value
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .map((item) => ({
      id: optionalString(item.id) ?? '',
      label: optionalString(item.label) ?? '',
      type: (types.includes(String(item.type)) ? item.type : 'TEXT') as PublicQuestion['type'],
      required: Boolean(item.required),
      options: Array.isArray(item.options) ? item.options.filter((option): option is string => typeof option === 'string') : [],
      translations: normalizeQuestionTranslations(item.translations),
    }))
    .filter((item) => item.id && item.label);
}

function normalizeJob(value: unknown, fallbackCompanyId: string): PublicJob | null {
  const record = asRecord(value);
  if (!record) return null;

  const id = optionalString(record.id);
  const title = optionalString(record.title);
  if (!id || !title) return null;

  const companyRecord = asRecord(record.company);
  const companyId =
    optionalString(record.companyId) ??
    optionalString(companyRecord?.id) ??
    fallbackCompanyId;

  return {
    id,
    companyId,
    title,
    description: optionalString(record.description) ?? '',
    location: optionalString(record.location),
    employmentType: optionalString(record.employmentType),
    salaryRange: optionalString(record.salaryRange),
    benefits: normalizeBenefits(record.benefits),
    status: optionalString(record.status) ?? 'OPEN',
    department: optionalString(record.department),
    workMode: optionalString(record.workMode),
    seniority: optionalString(record.seniority),
    openings: typeof record.openings === 'number' && record.openings > 0 ? record.openings : 1,
    requirements: normalizeBenefits(record.requirements),
    salaryMin: typeof record.salaryMin === 'number' ? record.salaryMin : null,
    salaryMax: typeof record.salaryMax === 'number' ? record.salaryMax : null,
    salaryHidden: Boolean(record.salaryHidden),
    pcd: Boolean(record.pcd),
    deadline: optionalString(record.deadline),
    questions: normalizeQuestions(record.questions),
    translations: normalizeJobTranslations(record.translations),
    createdAt: optionalString(record.createdAt),
    updatedAt: optionalString(record.updatedAt),
    company: companyRecord ? normalizeCompany(companyRecord, companyId) : null,
    closed: record.closed === true || record.acceptsApplications === false,
    closedAt: optionalString(record.closedAt),
  };
}

const publicFlight = createSingleFlight();

/** Envios idênticos em andamento (duplo clique em candidatar-se, cadastrar, entrar) compartilham uma única requisição. */
export function fetchPublic(path: string, init?: RequestInit): Promise<unknown> {
  const key = mutationFlightKey(init?.method, path, init?.body);
  if (key === null) return fetchPublicOnce(path, init);
  return publicFlight.run(key, () => fetchPublicOnce(path, init));
}

async function fetchPublicOnce(path: string, init?: RequestInit): Promise<unknown> {
  let response: Response;

  try {
    response = await fetch(`${CAREERS_API_URL}${path}`, {
      ...init,
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        ...turnstileHeaders(init?.method, path),
        ...init?.headers,
      },
    });
  } catch {
    throw new CareersApiError(
      0,
      'Não foi possível conectar ao portal de vagas. Verifique sua conexão e tente novamente.',
    );
  }

  const raw = await response.text();
  let body: unknown = null;

  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }

  if (!response.ok) {
    const record = asRecord(body);
    const nestedError = asRecord(record?.error);
    const rawMessage = nestedError?.message ?? record?.message;
    const message = Array.isArray(rawMessage)
      ? rawMessage.join(', ')
      : optionalString(rawMessage);

    const rawFields = asRecord(nestedError?.fields ?? record?.fields);
    const fields = Object.fromEntries(
      Object.entries(rawFields ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );

    throw new CareersApiError(
      response.status,
      message ??
        (response.status === 404
          ? 'A vaga ou empresa informada não foi encontrada.'
          : response.status === 429
            ? 'Muitas tentativas em pouco tempo. Aguarde um minuto e tente novamente.'
            : 'Não foi possível concluir a solicitação. Tente novamente.'),
      fields,
    );
  }

  return unwrap(body);
}

export type GlobalCareersResult = {
  companies: PublicCompany[];
  jobs: PublicJob[];
};

export async function getPublicJobs(companyId: string): Promise<PublicJobsResult> {
  const payload = await fetchPublic(`/public/jobs/company/${encodeURIComponent(companyId)}`);
  const record = asRecord(payload);
  const rawJobs = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.jobs)
      ? record.jobs
      : Array.isArray(record?.items)
        ? record.items
        : [];

  const jobs = rawJobs
    .map((job) => normalizeJob(job, companyId))
    .filter((job): job is PublicJob => Boolean(job))
    .filter((job) => job.status === 'OPEN');

  const companySource =
    record?.company ??
    jobs.find((job) => job.company)?.company ??
    { id: companyId, name: 'Carreiras' };

  return {
    company: normalizeCompany(companySource, companyId),
    jobs,
  };
}

export async function getPublicJobsCatalog(): Promise<{ jobs: PublicJob[] }> {
  const payload = await fetchPublic('/public/jobs');
  const record = asRecord(payload);
  const rawJobs = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.jobs)
      ? record.jobs
      : Array.isArray(record?.items)
        ? record.items
        : [];

  return {
    jobs: rawJobs
      .map((job) => normalizeJob(job, optionalString(asRecord(job)?.companyId) ?? 'catalog'))
      .filter((job): job is PublicJob => Boolean(job))
      .filter((job) => job.status === 'OPEN'),
  };
}

export async function getAllPublicJobs(): Promise<{ companies: PublicCompany[]; jobs: PublicJob[] }> {
  const payload = await fetchPublic('/public/jobs');
  const record = asRecord(payload);
  const rawJobs = Array.isArray(payload)
    ? payload
    : Array.isArray(record?.jobs)
      ? record.jobs
      : Array.isArray(record?.items)
        ? record.items
        : [];

  const jobs = rawJobs
    .map((job) => normalizeJob(job, optionalString(asRecord(job)?.companyId) ?? 'catalog'))
    .filter((job): job is PublicJob => Boolean(job))
    .filter((job) => job.status === 'OPEN');

  const companies = Array.from(
    new Map(
      jobs
        .map((job) => job.company)
        .filter((company): company is PublicCompany => Boolean(company))
        .map((company) => [company.id, company] as const),
    ).values(),
  );

  return { companies, jobs };
}

export async function getPublicJobById(jobId: string): Promise<PublicJob> {
  const payload = await fetchPublic(`/public/jobs/${encodeURIComponent(jobId)}`);
  const record = asRecord(payload);
  const jobRecord = asRecord(record?.job) ?? asRecord(payload);
  const fallbackCompanyId = optionalString(jobRecord?.companyId) ?? optionalString(asRecord(jobRecord?.company)?.id) ?? 'catalog';
  const job = normalizeJob(jobRecord ?? payload, fallbackCompanyId);

  if (!job || job.status !== 'OPEN') {
    throw new CareersApiError(404, 'Esta vaga não está disponível para candidaturas.');
  }

  return job;
}

export async function getPublicJob(companyId: string, jobId: string): Promise<PublicJob> {
  const job = await getPublicJobById(jobId);
  if (job.companyId !== companyId && job.company?.slug !== companyId) {
    throw new CareersApiError(404, 'Esta vaga não pertence à empresa informada.');
  }

  return job;
}

export async function applyToPublicJob(
  jobId: string,
  input: JobApplicationInput,
  token?: string | null,
): Promise<{ message: string }> {
  const formData = new FormData();
  formData.append('name', input.name.trim());
  formData.append('email', input.email.trim().toLowerCase());
  formData.append('phone', `+${normalizeInternationalPhone(input.phone)}`);
  if (input.linkedinUrl?.trim()) {
    formData.append('linkedinUrl', input.linkedinUrl.trim());
  }
  if (input.coverLetter?.trim()) {
    formData.append('coverLetter', input.coverLetter.trim());
  }
  if (input.postalCode?.trim()) formData.append('postalCode', input.postalCode.replace(/\D/g, '').slice(0, 8));
  if (input.salaryExpectation?.trim()) formData.append('salaryExpectation', input.salaryExpectation.trim());
  if (input.availableFrom?.trim()) formData.append('availableFrom', input.availableFrom.trim());
  if (input.yearsExperience?.trim()) formData.append('yearsExperience', input.yearsExperience.trim());
  if (input.reportedSkills?.trim()) formData.append('reportedSkills', JSON.stringify(input.reportedSkills.split(',').map((item) => item.trim()).filter(Boolean).slice(0, 40)));
  if (input.website?.trim()) {
    formData.append('website', input.website.trim());
  }
  formData.append('consent', String(Boolean(input.consent)));
  if (input.talentPoolOptIn) formData.append('talentPoolOptIn', 'true');
  if (input.sensitiveConsent) formData.append('sensitiveConsent', 'true');
  if (input.source) formData.append('source', input.source);
  for (const key of ['gender', 'race', 'pcd'] as const) { if (input[key]) formData.append(key, input[key] as string); }
  if (input.answers && Object.keys(input.answers).length) {
    formData.append('answers', JSON.stringify(input.answers));
  }
  formData.append('resume', input.resume, input.resume.name);

  const payload = await fetchPublic(`/public/jobs/${encodeURIComponent(jobId)}/apply`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: formData,
  });
  const record = asRecord(payload);

  return {
    message:
      optionalString(record?.message) ??
      'Candidatura enviada com sucesso. Boa sorte no processo seletivo!',
  };
}

export function validateResume(file: File | null): string | null {
  if (!file) return 'Selecione seu currículo em PDF ou DOCX.';

  const extension = file.name.split('.').pop()?.toLowerCase();
  if (!extension || !ACCEPTED_RESUME_EXTENSIONS.includes(extension as 'pdf' | 'docx')) {
    return 'Formato inválido. Envie um arquivo PDF ou DOCX.';
  }

  if (file.size > MAX_RESUME_SIZE) {
    return 'O currículo deve ter no máximo 5 MB.';
  }

  // Browser MIME values vary by OS; the API verifies the actual file signature.
  return null;
}

export function companyInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join('');
}

export function safeAccentColor(color?: string | null): string {
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : '#0f766e';
}

export function workModeLabel(mode?: string | null): string | null {
  const labels: Record<string, string> = { PRESENCIAL: 'Presencial', ONSITE: 'Presencial', ON_SITE: 'Presencial', HIBRIDO: 'Híbrido', HYBRID: 'Híbrido', REMOTO: 'Remoto', REMOTE: 'Remoto' };
  return mode ? labels[mode.toUpperCase()] ?? mode : null;
}

export function publicSalaryLabel(job: Pick<PublicJob, 'salaryMin' | 'salaryMax' | 'salaryRange' | 'salaryHidden'>): string | null {
  if (job.salaryHidden) return null;
  const money = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
  if (job.salaryMin && job.salaryMax) return `${money(job.salaryMin)} a ${money(job.salaryMax)}`;
  if (job.salaryMin) return `A partir de ${money(job.salaryMin)}`;
  if (job.salaryMax) return `Até ${money(job.salaryMax)}`;
  return job.salaryRange ?? null;
}

export function employmentTypeLabel(type?: string | null): string {
  const labels: Record<string, string> = {
    CLT: 'CLT',
    PJ: 'Pessoa jurídica',
    INTERNSHIP: 'Estágio',
    ESTAGIO: 'Estágio',
    TEMPORARY: 'Temporário',
    TEMPORARIO: 'Temporário',
    APPRENTICE: 'Jovem aprendiz',
    JOVEM_APRENDIZ: 'Jovem aprendiz',
    FULL_TIME: 'Tempo integral',
    PART_TIME: 'Meio período',
  };

  if (!type) return 'A combinar';
  return labels[type.toUpperCase()] ?? type.replaceAll('_', ' ');
}

/** Origem do clique (?src= ou ?utm_source=) para medir qual canal traz candidatos. */
export function readTrafficSource(search: string): string | undefined {
  const params = new URLSearchParams(search);
  const value = (params.get('src') ?? params.get('utm_source') ?? '').trim().slice(0, 40);
  return value || undefined;
}

/** Link de divulgação por canal: o mesmo endereço da vaga com ?src=canal. */
export function trackedJobUrl(baseUrl: string, channel: string): string {
  const url = new URL(baseUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set('src', channel);
  return url.toString();
}

/** Dados estruturados schema.org/JobPosting (Google for Jobs). */
export function jobPostingJsonLd(job: PublicJob, pageUrl: string): Record<string, unknown> {
  const employment: Record<string, string> = { CLT: 'FULL_TIME', PJ: 'CONTRACTOR', ESTAGIO: 'INTERN', TEMPORARIO: 'TEMPORARY', PART_TIME: 'PART_TIME' };
  const remote = String(job.workMode ?? '').toUpperCase() === 'REMOTE' || String(job.workMode ?? '').toUpperCase() === 'REMOTO';
  const salaryVisible = !job.salaryHidden && (job.salaryMin || job.salaryMax);
  return {
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: job.title,
    description: [job.description, ...(job.requirements.length ? ['Requisitos: ' + job.requirements.join('; ')] : []), ...(job.benefits.length ? ['Benefícios: ' + job.benefits.join('; ')] : [])].join('\n\n'),
    datePosted: job.createdAt ?? undefined,
    validThrough: job.deadline ?? undefined,
    employmentType: employment[String(job.employmentType ?? '').toUpperCase()] ?? undefined,
    hiringOrganization: { '@type': 'Organization', name: job.company?.name ?? 'Empresa' },
    jobLocationType: remote ? 'TELECOMMUTE' : undefined,
    jobLocation: job.location ? { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: job.location, addressCountry: 'BR' } } : undefined,
    baseSalary: salaryVisible ? { '@type': 'MonetaryAmount', currency: 'BRL', value: { '@type': 'QuantitativeValue', minValue: job.salaryMin ?? undefined, maxValue: job.salaryMax ?? undefined, unitText: 'MONTH' } } : undefined,
    totalJobOpenings: job.openings > 1 ? job.openings : undefined,
    directApply: true,
    url: pageUrl,
  };
}

export type CandidateStatus = { job: string; company: string; appliedAt: string; status: string; statusLabel: string; stage: string | null; timeline: Array<{ at: string; label: string }>; retentionUntil?: string | null };

export async function getCandidateStatus(token: string): Promise<CandidateStatus> {
  return (await fetchPublic(`/public/candidate-status/${encodeURIComponent(token)}`)) as CandidateStatus;
}

export async function sendPrivacyRequest(input: { email: string; type: 'ACCESS' | 'CORRECTION' | 'DELETION'; message?: string }): Promise<void> {
  await fetchPublic('/public/candidate-requests', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}

export async function confirmPrivacyRequest(token: string): Promise<{ confirmed: boolean; type: string; deadlineDays: number }> {
  return (await fetchPublic('/public/candidate-requests/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })) as { confirmed: boolean; type: string; deadlineDays: number };
}

export async function consentAction(action: 'confirm' | 'revoke', token: string): Promise<{ purpose: string }> {
  return (await fetchPublic(`/public/consents/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })) as { purpose: string };
}
