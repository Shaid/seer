/** The panels read the shared formats and nothing else: no other package, no title-only data, no title names. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findTitles } from '../../../arcade-formats/src/__tests__/titles.js';

const SRC = join(import.meta.dirname, '..');
const ALLOWED = /^(\.\/[a-z-]+\.js|@seer-project\/arcade-formats(\/(sheet|stage|tileset))?)$/;

function problems(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g))
    if (!ALLOWED.test(m[1]!)) out.push(`import ${m[1]}`);
  for (const m of source.matchAll(/(?:\??\.|\[['"]|[{,]\s*)(ext|raw)\b(?=['"\]\s.,;:)}]|$)/gm))
    out.push(`reads ${m[1]}`);
  if (
    /JSON\.parse|fetch\(|XMLHttpRequest/.test(source) &&
    !/export async function loadJson/.test(source)
  )
    out.push('loads files itself');
  return [...out, ...findTitles(source).map((l) => `names a title: ${l.trim()}`)];
}

describe('panel boundary', () => {
  it.each([
    [
      "import { readCps2 } from '@seer-project/arcade/capcom';",
      'import @seer-project/arcade/capcom',
    ],
    [
      "import { openExt } from '@seer-project/arcade-formats/title';",
      'import @seer-project/arcade-formats/title',
    ],
    ["import x from '../../../game/src/x.js';", 'import ../../../game/src/x.js'],
    ["const m = await import('pixi.js');", 'import pixi.js'],
    ['const w = (sheet as any).ext.weapon;', 'reads ext'],
    ['const w = frame?.raw;', 'reads raw'],
    ["const w = frame['raw'];", 'reads raw'],
    ['const { cel, raw } = frame;', 'reads raw'],
    ["await fetch('/assets/other.json')", 'loads files itself'],
    ["if (sheet.game === 'sf2') turn();", "names a title: if (sheet.game === 'sf2') turn();"],
  ])('catches %s (null control)', (line, found) => {
    expect(problems(line)).toContain(found);
  });

  const files = readdirSync(SRC).filter((f) => f.endsWith('.ts'));
  it('covers every source file', () => expect(files.length).toBeGreaterThanOrEqual(8));
  it.each(files)('%s is clean', (f) => {
    expect(problems(readFileSync(join(SRC, f), 'utf8'))).toEqual([]);
  });
  it('depends on the formats package only', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '../package.json'), 'utf8')) as {
      dependencies: object;
      peerDependencies?: object;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['@seer-project/arcade-formats']);
    expect(pkg.peerDependencies).toBeUndefined();
  });
  it('README names no title', () =>
    expect(findTitles(readFileSync(join(SRC, '../README.md'), 'utf8'))).toEqual([]));
});
