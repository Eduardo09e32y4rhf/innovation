import { describe, expect, it } from 'vitest';
import { encodeJobRef, shortJobPath } from './job-ref';

describe('short public job references', () => {
  it('encodes UUIDs as URL-safe 22-character references', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(encodeJobRef(id)).toBe('AAAAAAAAQACAAAAAAAAAAQ');
    expect(shortJobPath(id)).toBe('/v/AAAAAAAAQACAAAAAAAAAAQ');
  });

  it('rejects malformed job IDs rather than emitting ambiguous links', () => {
    expect(() => encodeJobRef('not-a-uuid')).toThrow('ID de vaga inválido.');
  });
});
