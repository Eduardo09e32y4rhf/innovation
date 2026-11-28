export type MatchVerdict = 'ok' | 'warn' | 'fail';
export type MatchFit = 'STRONG' | 'GOOD' | 'ATTENTION' | 'LOW';

export interface MatchCriterionResult {
  key: 'distance' | 'salary' | 'requirements' | 'experience' | 'availability';
  score: number;
  weight: number;
  verdict: MatchVerdict;
  reason: string;
}

export interface MatchResult {
  score: number | null;
  fit: MatchFit | null;
  criteria: MatchCriterionResult[];
  flags: string[];
}

export interface MatchRequirement {
  name: string;
  value?: string | null;
  kind?: string | null;
  required?: boolean;
  isMandatory?: boolean;
  minYears?: number | null;
}

export interface MatchJob {
  workMode?: string | null;
  urgency?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  maxRadiusKm?: number | null;
  hardRadius?: boolean;
  salaryMin?: number | null;
  salaryTarget?: number | null;
  salaryMax?: number | null;
  salaryTolerance?: number | null;
  hardSalary?: boolean;
  desiredStartDate?: Date | string | null;
  matchWeights?: unknown;
  requirements?: string[] | null;
  criteria?: MatchRequirement[] | null;
}

export interface MatchCandidate {
  latitude?: number | null;
  longitude?: number | null;
  salaryExpectation?: number | null;
  availableFrom?: Date | string | null;
  yearsExperience?: number | null;
  skills?: string[] | null;
  driverLicenseCategory?: string[] | null;
  education?: Array<{ level?: string; course?: string; status?: string }> | null;
}

export const DEFAULT_MATCH_WEIGHTS = {
  distance: 20,
  salary: 25,
  requirements: 30,
  experience: 15,
  availability: 10,
} as const;

function normalized(value: unknown): string {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLocaleLowerCase('pt-BR');
}

function money(value: number): string {
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 2 });
}

export function haversineKm(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const radians = (value: number) => value * Math.PI / 180;
  const dLat = radians(b.latitude - a.latitude);
  const dLng = radians(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function weightsFrom(value: unknown, urgency: string | null | undefined): Record<keyof typeof DEFAULT_MATCH_WEIGHTS, number> {
  const supplied = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const weights: Record<keyof typeof DEFAULT_MATCH_WEIGHTS, number> = {
    distance: DEFAULT_MATCH_WEIGHTS.distance,
    salary: DEFAULT_MATCH_WEIGHTS.salary,
    requirements: DEFAULT_MATCH_WEIGHTS.requirements,
    experience: DEFAULT_MATCH_WEIGHTS.experience,
    availability: DEFAULT_MATCH_WEIGHTS.availability,
  };
  for (const key of Object.keys(weights) as Array<keyof typeof DEFAULT_MATCH_WEIGHTS>) {
    const numeric = Number(supplied[key]);
    if (Number.isFinite(numeric)) weights[key] = Math.max(0, Math.min(100, numeric));
  }
  if (urgency === 'CRITICAL') weights.availability *= 2;
  if (urgency === 'HIGH') weights.availability *= 1.5;
  return weights;
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function fitFor(score: number): MatchFit {
  if (score >= 80) return 'STRONG';
  if (score >= 65) return 'GOOD';
  if (score >= 45) return 'ATTENTION';
  return 'LOW';
}

export function scoreApplicationMatch(job: MatchJob, candidate: MatchCandidate): MatchResult {
  const weights = weightsFrom(job.matchWeights, job.urgency);
  const criteria: MatchCriterionResult[] = [];
  const flags = new Set<string>();

  const isRemote = ['REMOTE', 'REMOTO'].includes(normalized(job.workMode).toUpperCase());
  if (!isRemote && Number(job.maxRadiusKm) > 0) {
    if (Number.isFinite(job.latitude) && Number.isFinite(job.longitude) && Number.isFinite(candidate.latitude) && Number.isFinite(candidate.longitude)) {
      const distance = haversineKm(
        { latitude: Number(job.latitude), longitude: Number(job.longitude) },
        { latitude: Number(candidate.latitude), longitude: Number(candidate.longitude) },
      );
      const radius = Number(job.maxRadiusKm);
      const score = distance <= radius * 0.5 ? 100
        : distance <= radius ? clampScore(100 - 40 * ((distance - radius * 0.5) / (radius * 0.5)))
        : distance <= radius * 1.3 ? 30 : 0;
      const verdict: MatchVerdict = distance <= radius ? 'ok' : distance <= radius * 1.3 ? 'warn' : 'fail';
      if (distance > radius && job.hardRadius) flags.add('FORA_DO_RAIO');
      criteria.push({ key: 'distance', score, weight: weights.distance, verdict, reason: `Distância aproximada de ${distance.toFixed(1)} km; raio definido de ${radius} km.` });
    } else {
      criteria.push({ key: 'distance', score: 50, weight: weights.distance, verdict: 'warn', reason: 'Localização aproximada indisponível; distância não calculada.' });
    }
  }

  if (job.salaryMax !== null && job.salaryMax !== undefined) {
    const min = Number(job.salaryMin ?? 0);
    const max = Number(job.salaryMax);
    const target = Number(job.salaryTarget ?? max);
    const ask = candidate.salaryExpectation == null ? null : Number(candidate.salaryExpectation);
    if (ask === null || !Number.isFinite(ask)) {
      criteria.push({ key: 'salary', score: 60, weight: weights.salary, verdict: 'warn', reason: 'Pretensão salarial não informada.' });
    } else if (ask <= target) {
      criteria.push({ key: 'salary', score: 100, weight: weights.salary, verdict: 'ok', reason: ask < min ? `Pretensão de ${money(ask)} abaixo da faixa; confirme a senioridade.` : `Pretensão de ${money(ask)} dentro do alvo de ${money(target)}.` });
    } else if (ask <= max) {
      const score = max === target ? 100 : clampScore(100 - 30 * ((ask - target) / Math.max(max - target, 1)));
      criteria.push({ key: 'salary', score, weight: weights.salary, verdict: 'ok', reason: `Pretensão de ${money(ask)} entre o alvo e o teto de ${money(max)}.` });
    } else if (ask <= max * (1 + (job.salaryTolerance ?? 0.1))) {
      criteria.push({ key: 'salary', score: 40, weight: weights.salary, verdict: 'warn', reason: `Pretensão de ${money(ask)} acima do teto de ${money(max)}; pode ser negociável.` });
    } else {
      criteria.push({ key: 'salary', score: 0, weight: weights.salary, verdict: 'fail', reason: `Pretensão de ${money(ask)} acima do teto de ${money(max)}.` });
      if (job.hardSalary) flags.add('SALARIO_INCOMPATIVEL');
    }
  }

  const requirements = job.criteria?.length
    ? job.criteria.map((item) => ({ name: item.value?.trim() || item.name, required: item.isMandatory ?? item.required ?? true, kind: item.kind }))
    : (job.requirements ?? []).map((name) => ({ name, required: true, kind: 'SKILL' }));
  if (requirements.length) {
    const skills = new Set((candidate.skills ?? []).map(normalized).filter(Boolean));
    const licenses = new Set((candidate.driverLicenseCategory ?? []).map(normalized).filter(Boolean));
    const education = (candidate.education ?? []).map((item) => normalized(`${item.level ?? ''} ${item.course ?? ''}`));
    const hasRequirement = (item: { name: string; kind?: string | null }) => {
      const target = normalized(item.name);
      if (normalized(item.kind) === 'cnh') return licenses.has(target.replace(/^cnh\s*/, '')) || licenses.has(target) || (target === 'cnh' && licenses.size > 0);
      if (normalized(item.kind) === 'education') return education.some((entry) => entry.includes(target));
      return skills.has(target);
    };
    const mandatory = requirements.filter((item) => item.required);
    const desired = requirements.filter((item) => !item.required);
    const mandatoryMet = mandatory.filter(hasRequirement).length;
    const desiredMet = desired.filter(hasRequirement).length;
    const mandatoryRatio = mandatory.length ? mandatoryMet / mandatory.length : 1;
    const desiredRatio = desired.length ? desiredMet / desired.length : 1;
    const missing = mandatory.filter((item) => !hasRequirement(item)).map((item) => item.name);
    const requirementsRatio = mandatory.length
      ? (desired.length ? mandatoryRatio * 0.75 + desiredRatio * 0.25 : mandatoryRatio)
      : desiredRatio;
    const score = clampScore(100 * requirementsRatio);
    const requirementsCoverage = mandatory.length ? mandatoryRatio : desiredRatio;
    const verdict: MatchVerdict = requirementsCoverage === 1 ? 'ok' : requirementsCoverage >= 0.6 ? 'warn' : 'fail';
    if (missing.length) flags.add('REQUISITO_OBRIGATORIO_FALTANDO');
    criteria.push({ key: 'requirements', score, weight: weights.requirements, verdict, reason: `Atende ${mandatoryMet}/${mandatory.length} requisitos obrigatórios e ${desiredMet}/${desired.length} desejáveis.${missing.length ? ` Faltam: ${missing.join(', ')}.` : ''}` });
  }

  const minYears = Math.max(0, ...(job.criteria ?? []).map((item) => Number(item.minYears ?? 0)).filter(Number.isFinite));
  if (minYears > 0) {
    const years = candidate.yearsExperience == null ? null : Number(candidate.yearsExperience);
    if (years === null || !Number.isFinite(years)) {
      criteria.push({ key: 'experience', score: 50, weight: weights.experience, verdict: 'warn', reason: 'Tempo de experiência não informado.' });
    } else {
      const ratio = Math.min(years / minYears, 1);
      criteria.push({ key: 'experience', score: clampScore(ratio * 100), weight: weights.experience, verdict: ratio >= 1 ? 'ok' : ratio >= 0.6 ? 'warn' : 'fail', reason: `${years} ano(s) de experiência informado(s); requisito de ${minYears} ano(s).` });
    }
  }

  if (job.desiredStartDate) {
    const desiredStart = new Date(job.desiredStartDate).getTime();
    const available = candidate.availableFrom ? new Date(candidate.availableFrom).getTime() : Number.NaN;
    if (!Number.isFinite(available)) {
      criteria.push({ key: 'availability', score: 50, weight: weights.availability, verdict: 'warn', reason: 'Data de disponibilidade não informada.' });
    } else {
      const delay = Math.ceil((available - desiredStart) / 86_400_000);
      const score = delay <= 0 ? 100 : delay <= 15 ? 75 : delay <= 30 ? 45 : 15;
      criteria.push({ key: 'availability', score, weight: weights.availability, verdict: delay <= 15 ? 'ok' : delay <= 30 ? 'warn' : 'fail', reason: delay <= 0 ? 'Disponível na data desejada.' : `Disponível ${delay} dia(s) após a data desejada.` });
    }
  }

  const totalWeight = criteria.reduce((sum, criterion) => sum + criterion.weight, 0);
  if (!criteria.length || totalWeight <= 0) return { score: null, fit: null, criteria, flags: [...flags] };
  const score = clampScore(criteria.reduce((sum, criterion) => sum + criterion.score * criterion.weight, 0) / totalWeight);
  return { score, fit: flags.size ? 'LOW' : fitFor(score), criteria, flags: [...flags] };
}
