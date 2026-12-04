#!/usr/bin/env node
/**
 * Builds the m68k-oracle binary: fetches musashi (pinned commit) and compiles csrc/oracle.c against it.
 *
 * Usage: build-m68k-oracle [OUT_DIR]   (default: ./build/oracle; the binary is OUT_DIR/m68k-oracle)
 * Environment: MUSASHI_DIR uses an existing musashi checkout instead of cloning; CC picks the compiler (default gcc).
 * Needs git (unless MUSASHI_DIR is set) and a C compiler. Musashi is MIT-licensed and is never vendored here.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MUSASHI_REPO = 'https://github.com/kstenerud/musashi.git';
/** The revision middilgard's oracle was built and verified against. */
const MUSASHI_COMMIT = '313ebf1bd9f4d0d93341eb5ce21fd8a119e9dbdd';

const here = dirname(fileURLToPath(import.meta.url));
const csrc = resolve(here, '..', 'csrc');
const out = resolve(process.argv[2] ?? join(process.cwd(), 'build', 'oracle'));
const cc = process.env.CC ?? 'gcc';
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

mkdirSync(out, { recursive: true });
const m = process.env.MUSASHI_DIR ? resolve(process.env.MUSASHI_DIR) : join(out, 'musashi');
if (!existsSync(join(m, 'm68kcpu.c'))) {
  run('git', ['clone', MUSASHI_REPO, m]);
  run('git', ['checkout', '--quiet', MUSASHI_COMMIT], m);
}
const ops = join(m, 'm68kops.c');
if (!existsSync(ops) || statSync(ops).size === 0) {
  run(cc, ['-I.', '-o', 'm68kmake', 'm68kmake.c'], m);
  run('./m68kmake', ['.', 'm68k_in.c'], m);
}
// The instruction hook traps JSR/BSR; musashi's m68kconf.h lets every option be overridden from the command line.
const bin = join(out, 'm68k-oracle');
run(cc, [
  '-O2',
  `-I${m}`,
  `-I${join(m, 'softfloat')}`,
  '-include',
  join(csrc, 'oracle-hook.h'),
  '-DM68K_INSTRUCTION_HOOK=2',
  '-DM68K_INSTRUCTION_CALLBACK(pc)=m68k_oracle_hook(pc)',
  '-o',
  bin,
  join(csrc, 'oracle.c'),
  join(m, 'm68kcpu.c'),
  join(m, 'm68kdasm.c'),
  ops,
  join(m, 'softfloat', 'softfloat.c'),
  '-lm',
]);
console.log(`built ${bin}`);
