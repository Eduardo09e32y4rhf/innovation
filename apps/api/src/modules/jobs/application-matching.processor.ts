import { Process, Processor } from '@nestjs/bull';
import { Injectable, Logger } from '@nestjs/common';
import type { Job as BullJob } from 'bull';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { NominatimService } from '../../common/geocoding/nominatim.service';
import { scoreApplicationMatch } from './application-matching';

type MatchJobData = { companyId: string; applicationId: string };

function stringsFrom(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => typeof item === 'string' ? [item] : item && typeof item === 'object' ? [String((item as any).name ?? (item as any).skill ?? (item as any).value ?? '')] : []).map((item) => item.trim()).filter(Boolean);
  if (typeof value === 'string') {
    try { return stringsFrom(JSON.parse(value)); } catch { return value.split(/[,;\n]/).map((item) => item.trim()).filter(Boolean); }
  }
  return [];
}

function yearsFromExperience(value: unknown): number | null {
  if (!Array.isArray(value)) return null;
  const ranges = value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const start = /^\d{4}-\d{2}$/.test(String((item as any).start ?? '')) ? String((item as any).start) : null;
    const endValue = (item as any).current ? null : (item as any).end;
    const end = /^\d{4}-\d{2}$/.test(String(endValue ?? '')) ? String(endValue) : null;
    if (!start) return [];
    const startMonth = Number(start.slice(0, 4)) * 12 + Number(start.slice(5, 7));
    const endMonth = end ? Number(end.slice(0, 4)) * 12 + Number(end.slice(5, 7)) : new Date().getUTCFullYear() * 12 + new Date().getUTCMonth() + 1;
    return endMonth >= startMonth ? [{ start: startMonth, end: endMonth }] : [];
  }).sort((a, b) => a.start - b.start);
  if (!ranges.length) return null;
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  const months = merged.reduce((sum, range) => sum + range.end - range.start, 0);
  return Math.floor(months / 12);
}

@Injectable()
@Processor('application-matching')
export class ApplicationMatchingProcessor {
  private readonly logger = new Logger(ApplicationMatchingProcessor.name);

  constructor(private readonly prisma: PrismaService, private readonly nominatim: NominatimService) {}

  @Process('score')
  async score(job: BullJob<MatchJobData>) {
    const application = await this.prisma.application.findFirst({
      where: { id: job.data.applicationId, companyId: job.data.companyId, anonymizedAt: null },
      select: {
        id: true,
        companyId: true,
        postalCode: true,
        salaryExpectation: true,
        availableFrom: true,
        yearsExperience: true,
        reportedSkills: true,
        portalAccount: { select: { cep: true, skills: true, experience: true, education: true, hasDriverLicense: true, driverLicenseCategory: true } },
        job: {
          select: {
            workMode: true,
            urgency: true,
            maxRadiusKm: true,
            hardRadius: true,
            salaryMin: true,
            salaryTarget: true,
            salaryMax: true,
            salaryTolerance: true,
            hardSalary: true,
            desiredStartDate: true,
            matchWeights: true,
            requirements: true,
            criteria: { select: { name: true, value: true, kind: true, isMandatory: true, minYears: true } },
            company: { select: { latitude: true, longitude: true } },
          },
        },
      },
    });
    if (!application) return { skipped: true };

    const companyLatitude = application.job.company.latitude;
    const companyLongitude = application.job.company.longitude;
    const postalCode = (application.postalCode ?? application.portalAccount?.cep ?? '').replace(/\D/g, '').slice(0, 8);
    let candidateCoordinates: { latitude: number; longitude: number } | null = null;
    if (application.job.workMode && !['REMOTE', 'REMOTO'].includes(application.job.workMode.toUpperCase())
      && application.job.maxRadiusKm && companyLatitude != null && companyLongitude != null && postalCode.length === 8) {
      candidateCoordinates = await this.nominatim.findCoordinates(`${postalCode}, Brasil`);
    }

    const education = Array.isArray(application.portalAccount?.education)
      ? application.portalAccount.education.filter((item): item is { level?: string; course?: string; status?: string } => Boolean(item && typeof item === 'object'))
      : [];
    const result = scoreApplicationMatch({
      ...application.job,
      latitude: companyLatitude,
      longitude: companyLongitude,
    }, {
      latitude: candidateCoordinates?.latitude,
      longitude: candidateCoordinates?.longitude,
      salaryExpectation: application.salaryExpectation == null ? null : Number(application.salaryExpectation),
      availableFrom: application.availableFrom,
      yearsExperience: application.yearsExperience ?? yearsFromExperience(application.portalAccount?.experience),
      skills: [...application.reportedSkills, ...stringsFrom(application.portalAccount?.skills)],
      driverLicenseCategory: application.portalAccount?.driverLicenseCategory ?? [],
      education,
    });

    await this.prisma.application.update({
      where: { id: application.id },
      data: {
        matchingScore: result.score,
        matchingFit: result.fit,
        matchingBreakdown: JSON.parse(JSON.stringify({ version: 1, criteria: result.criteria })) as Prisma.InputJsonValue,
        matchingFlags: result.flags,
        matchingCalculatedAt: new Date(),
      },
    });
    this.logger.debug(`Compatibilidade da candidatura ${application.id} atualizada: ${result.score ?? 'sem dados'} (${result.fit ?? 'sem perfil'}).`);
    return result;
  }
}

export { stringsFrom, yearsFromExperience };
