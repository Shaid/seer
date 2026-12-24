/** The engine names no game title, needs nothing at run time and imports only itself. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTitles } from '../../../arcade-formats/src/__tests__/titles.js';

const PACKAGE = join(import.meta.dirname, '../..');
const read = (f: string): string => readFileSync(join(PACKAGE, f), 'utf8');
const sources = readdirSync(join(PACKAGE, 'src'))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => `src/${f}`);

describe('neutrality', () => {
  it('names no game title', () => {
    expect(findTitles("if (game === 'ddsom')")).toHaveLength(1); // null control
    for (const f of [...sources, 'README.md', 'package.json'])
      expect(findTitles(read(f)), f).toEqual([]);
  });
  it('has no run-time dependency and imports only itself', () => {
    const pkg = JSON.parse(read('package.json')) as Record<string, unknown>;
    expect(pkg.dependencies ?? pkg.peerDependencies).toBeUndefined();
    const imports = sources.flatMap((f) =>
      [...read(f).matchAll(/from '([^']+)'/g)].map((m) => m[1]!),
    );
    expect(imports.length).toBeGreaterThan(3);
    expect(imports.filter((i) => !i.startsWith('./'))).toEqual([]);
  });
});
