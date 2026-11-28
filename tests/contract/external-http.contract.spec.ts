import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const API_SOURCE = resolve(process.cwd(), 'apps/api/src');
const CENTRAL_OUTBOUND = 'common/http/outbound.ts';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.isFile() || !entry.name.endsWith('.ts') || entry.name.endsWith('.spec.ts')) return [];
    return [path];
  });
}

describe('contrato HTTP das integrações externas', () => {
  it('mantém fetch encapsulado no helper com timeout central', () => {
    const directFetches = sourceFiles(API_SOURCE)
      .filter((file) => relative(API_SOURCE, file).split(sep).join('/') !== CENTRAL_OUTBOUND)
      .flatMap((file) => {
        const source = readFileSync(file, 'utf8');
        return /\bfetch\s*\(/.test(source) ? [relative(API_SOURCE, file)] : [];
      });

    expect(directFetches).toEqual([]);
  });
});
