import { describe, expect, it } from 'vitest';
import { encodeJobRef as encodeWebJobRef, decodeJobRef, shortJobPath } from '../../apps/web/app/carreiras/_lib/job-ref';
import { encodeJobRef as encodeApiJobRef, shortJobPath as apiShortJobPath } from '../../apps/api/src/modules/jobs/job-ref';

const JOB_ID = '00000000-0000-4000-8000-000000000001';
const SHORT_REF = 'AAAAAAAAQACAAAAAAAAAAQ';

describe('links curtos de vagas', () => {
  it('usa o mesmo identificador compacto no navegador, API e e-mails', () => {
    expect(encodeWebJobRef(JOB_ID)).toBe(SHORT_REF);
    expect(encodeApiJobRef(JOB_ID)).toBe(SHORT_REF);
    expect(shortJobPath(JOB_ID)).toBe(`/v/${SHORT_REF}`);
    expect(apiShortJobPath(JOB_ID)).toBe(`/v/${SHORT_REF}`);
  });

  it('converte a referência compacta para UUID e rejeita caminhos inválidos', () => {
    expect(decodeJobRef(SHORT_REF)).toBe(JOB_ID);
    expect(decodeJobRef('not-a-job')).toBeNull();
    expect(decodeJobRef('AAAAAAAAAAAAAAAAAAAAAB')).toBeNull();
  });
});
