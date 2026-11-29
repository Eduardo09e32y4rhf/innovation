import { describe, expect, it } from 'vitest';
import { haversineKm, scoreApplicationMatch } from './application-matching';

describe('scoreApplicationMatch', () => {
  it('returns an explainable weighted match and signals gaps without rejecting the candidate', () => {
    const result = scoreApplicationMatch({
      workMode: 'PRESENCIAL',
      latitude: -23.5505,
      longitude: -46.6333,
      maxRadiusKm: 20,
      hardRadius: true,
      salaryMin: 4000,
      salaryTarget: 5000,
      salaryMax: 6000,
      hardSalary: true,
      desiredStartDate: '2026-12-01',
      criteria: [
        { name: 'Node.js', kind: 'SKILL', isMandatory: true, minYears: 3 },
        { name: 'Inglês', kind: 'SKILL', isMandatory: false },
      ],
    }, {
      latitude: -22.9068,
      longitude: -43.1729,
      salaryExpectation: 9000,
      availableFrom: '2027-01-15',
      yearsExperience: 1,
      skills: [],
    });

    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.fit).toBe('LOW');
    expect(result.flags).toContain('FORA_DO_RAIO');
    expect(result.flags).toContain('SALARIO_INCOMPATIVEL');
    expect(result.flags).toContain('REQUISITO_OBRIGATORIO_FALTANDO');
    expect(result.criteria.map(({ key }) => key)).toEqual(['distance', 'salary', 'requirements', 'experience', 'availability']);
    expect(result.criteria.every(({ reason }) => reason.length > 0)).toBe(true);
  });

  it('ignores distance for remote jobs and does not invent a score when no criterion is configured', () => {
    expect(scoreApplicationMatch({ workMode: 'REMOTO', maxRadiusKm: 10 }, {}).criteria).toHaveLength(0);
    expect(scoreApplicationMatch({}, {})).toEqual({ score: null, fit: null, criteria: [], flags: [] });
  });

  it('marks missing salary, location, experience and availability as warnings instead of hard failures', () => {
    const result = scoreApplicationMatch({
      workMode: 'HYBRIDO',
      maxRadiusKm: 10,
      salaryMax: 6000,
      desiredStartDate: '2026-12-01',
      criteria: [{ name: 'Atendimento', minYears: 2 }],
    }, {});

    expect(result.criteria.map((item) => item.verdict)).toEqual(['warn', 'warn', 'fail', 'warn', 'warn']);
    expect(result.flags).toContain('REQUISITO_OBRIGATORIO_FALTANDO');
  });

  it('scores desirable-only requirements across the full criterion instead of assuming mandatory requirements exist', () => {
    const result = scoreApplicationMatch({
      criteria: [
        { name: 'Excel', isMandatory: false },
        { name: 'InglÃªs', isMandatory: false },
      ],
    }, { skills: ['Excel'] });

    expect(result).toMatchObject({ score: 50, fit: 'ATTENTION', flags: [] });
    expect(result.criteria[0]).toMatchObject({ score: 50, verdict: 'fail' });
  });

  it('shows LOW fit for a flagged mandatory requirement even when the weighted score is higher', () => {
    const result = scoreApplicationMatch({
      salaryMin: 3000, salaryTarget: 4000, salaryMax: 5000,
      matchWeights: { salary: 100, requirements: 10 },
      criteria: [{ name: 'Inglês', isMandatory: true }],
    }, { salaryExpectation: 4000, skills: [] });

    expect(result.score).toBe(91);
    expect(result.fit).toBe('LOW');
    expect(result.flags).toContain('REQUISITO_OBRIGATORIO_FALTANDO');
  });

  it('calculates haversine distance in kilometres', () => {
    expect(haversineKm({ latitude: -23.5505, longitude: -46.6333 }, { latitude: -22.9068, longitude: -43.1729 })).toBeCloseTo(361, 0);
  });
});
