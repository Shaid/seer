/** Shared packages name no game title, need nothing at run time and never open title-only data. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTitles } from './titles.js';

const PACKAGE = join(import.meta.dirname, '../..');
/** The list itself and its null control. */
const EXEMPT = ['titles.ts', 'neutral.test.ts'];

const files = readdirSync(PACKAGE, { recursive: true, encoding: 'utf8' })
  .filter(
    (f) =>
      /^(src|README|package\.json)/.test(f) &&
      /\.(ts|md|json)$/.test(f) &&
      !EXEMPT.some((e) => f.endsWith(e)),
  )
  .map((f) => ({ f, text: readFileSync(join(PACKAGE, f), 'utf8') }));

describe('neutrality', () => {
  it('finds planted titles (null control)', () => {
    for (const bad of [
      "if (sheet.game === 'ddsom') {",
      '// as in Street Fighter',
      "case 'sfiii3':",
      'the Black Tiger way',
      "'ssf2t'",
    ])
      expect(findTitles(`ok\n${bad}`)).toEqual([bad]);
  });
  it('names no game title', () => {
    expect(files.length).toBeGreaterThan(8);
    expect(files.flatMap(({ f, text }) => findTitles(text).map((l) => `${f}: ${l}`))).toEqual([]);
  });
  it('has no run-time dependency and imports only itself', () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(pkg.dependencies ?? pkg.peerDependencies).toBeUndefined();
    const source = files.filter(({ f }) => f.startsWith('src') && !f.includes('__tests__'));
    const imports = source.flatMap(({ text }) =>
      [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]!),
    );
    expect(imports.length).toBeGreaterThan(10);
    expect(imports.filter((i) => !i.startsWith('./'))).toEqual([]);
  });
});
