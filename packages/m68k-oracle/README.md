# @seer-project/m68k-oracle

Run a 68k program's own routines, one at a time, under the
[musashi](https://github.com/kstenerud/musashi) CPU core, and diff the results
against your port. Works on Amiga HUNK executables (any number of hunks,
overlays included) and on flat images loaded at a fixed address
(trackloaded games, depacked blobs).

> **Pre-1.0: expect breaking changes.** Seer is at `0.x`, and under
> [semver](https://semver.org/#spec-item-4) that means no compatibility
> promise. Pin an exact version and read the
> [changelog](https://github.com/Shaid/seer/blob/main/CHANGELOG.md) before
> upgrading.

There is no AmigaOS, no custom chip and no interrupt. Every `JSR`/`BSR` made
from the program's code is trapped. It is either **allowed** (runs for real)
or **stubbed** (skipped, D0 set to a value you choose, the call logged with
its stack arguments). Custom-chip and CIA stores are logged, and their reads
answer 0. That is enough for rules, RNGs, generators, codecs and maths: the
code a port most often gets subtly wrong.

The core began as middilgard's War in Middle-earth / Excalibur / Conan oracle.
With no new option it loads, lays out and answers exactly as that harness
did, so existing verifiers can switch binaries unchanged.

## Building the core

The core is C. It ships as source (`csrc/`) and is built on your machine.
Musashi is fetched at a pinned commit and never vendored.

```bash
npx build-m68k-oracle            # -> ./build/oracle/m68k-oracle (needs git and gcc)
MUSASHI_DIR=~/src/musashi npx build-m68k-oracle out/   # reuse a checkout, choose the output dir
```

The clients look for the binary in `$M68K_ORACLE_BIN`, and then in
`./build/oracle/m68k-oracle`. Keep `build/` out of git.

## Loading a program

| Program | Options | Offsets on the protocol |
|---|---|---|
| SAS/C CODE+DATA+BSS | none (A4 = DATA + 0x7FFE, jump table found automatically) | CODE-hunk offsets |
| Many hunks (Frontier, 13; Gunship, 131) | `align: 0x10` if 64 KB per hunk will not fit | hunk-0 offsets; other hunks via `{ hunk, offset }` |
| `HUNK_OVERLAY` (Wings) | none: every node is loaded resident at its own base | as above |
| Flat image (Powermonger at `$1400`, Midwinter at `$800`) | `flat: { base, skip, len }` | absolute addresses |

Other options include:

- `a4`: an absolute address, or `'none'`;
- `regs`: per-game base registers, such as `{ a5: ..., a6: 0x2c102 }`;
- `cpu`: `'68020'` and the other CPU types;
- `sentinel`, `stackTop`, `heap` and `memSize`;
- `loads`: host-file bytes baked into memory before the first reset.

The core refuses any layout in which the image overlaps the return sentinel,
the stack or the heap. The usual fix is to move the sentinel.

## TypeScript

```ts
import { OracleScript, parseCall, parseBytes, type OracleTarget } from '@seer-project/m68k-oracle';

const MW1: OracleTarget = {
  id: 'midwinter',
  executables: ['data/midwinter/amiga/Disk.1'],
  options: { flat: { base: 0x800, skip: 0x339b6, len: 0x2cae8 }, sentinel: 0x300000, regs: { a6: 0x2c102 } },
  expect: { mode: 'flat', code: 0x800 },
};

const s = new OracleScript(MW1);
s.reset();
s.writeFile(0x4a104, 'data/midwinter/amiga/Disk.1', 0x3026a, 10_000); // the terrain seed
s.allow(0x800, 0x2d2e8);
const run = s.region(0x16ab8, 0x16ad6);
const grid = s.readBytes(0x404c4, 40_000);
const out = s.run();
parseCall(out[run]);                 // { d0, d1, cycles, stubCount, stop }
parseBytes(out[grid]);               // diff against the port's grid
```

A HUNK executable's symbols work wherever a routine is expected:

- `s.call('_Rand', 7)`;
- `s.stubReturn('_HandleDeath', 1)`;
- `s.allowSym('_Rand')`;
- `s.jumpTarget(-32298)`.

`vectors.ts` holds the verifier helpers:

- a seeded PRNG;
- the tally and report;
- a store that writes the full vector set to an ignored build directory, plus
  a stratified sample small enough to commit;
- replay that reads whichever of the two is present.

## Python

`python/m68k_oracle.py` needs only the standard library. Its `Target`,
`Script` and `parse_*` work the same way as the TypeScript ones. Add the
directory to `sys.path`, or copy the file.

## Protocol

The core reads one command per line and writes one reply per line, starting
`ok` or `err`. The clients send `info` first and check the memory map it
reports. `m68k-oracle --help` lists the flags, and the head of `csrc/oracle.c`
documents the commands.

New over middilgard's harness:

- `hunks`;
- `wfile` and `rfile` (bulk load and dump);
- `regs`;
- `exec` (more executable ranges);
- unlimited `wb` lines;
- `JSR (d8,An,Xn)` and `JSR (d8,PC,Xn)` call decoding;
- an explicit error when a fixed-size list is full.

## Method notes

These are learned the hard way in middilgard:

- **Allowing a routine allows everything it calls.** Allow leaf helpers only.
  To verify a routine that calls a heavy callee, stub the callee and give it
  its effect with `stubWrite`.
- **Back-to-back calls.** A call directly after a stubbed call is intercepted
  too. The hook re-checks the new PC up to 64 times.
- **Null controls.** Flip one input byte, or one constant in the image, and
  confirm that the comparison then fails. A verifier whose null control
  passes is checking nothing.
