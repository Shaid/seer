/**
 * Helpers for oracle verifiers: a deterministic PRNG, tally/report and the full/sample vector store.
 * A verifier generates vectors, runs them through the real code and the port, and writes the full set
 * to an ignored build directory plus a stratified sample small enough to commit; the replay test reads
 * whichever is present. `makeVectorStore` binds the store to one target's fixture directory.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Deterministic xorshift32 so vector sets are reproducible without a dependency. */
export function makeRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

export const pick = <T>(rnd: () => number, xs: readonly T[]): T =>
  xs[Math.floor(rnd() * xs.length)];
export const int = (rnd: () => number, lo: number, hi: number): number =>
  lo + Math.floor(rnd() * (hi - lo + 1));

export interface Tally {
  total: number;
  mismatches: number;
  examples: string[];
}
export const newTally = (): Tally => ({ total: 0, mismatches: 0, examples: [] });
export function record(t: Tally, ok: boolean, describe: () => string): void {
  t.total++;
  if (!ok) {
    t.mismatches++;
    if (t.examples.length < 5) t.examples.push(describe());
  }
}
export function report(label: string, t: Tally): void {
  console.log(`${label}: ${t.mismatches} mismatches / ${t.total} vectors`);
  for (const e of t.examples) console.log(`    e.g. ${e}`);
}

/** Where full vector sets go by default: `build/oracle/vectors/` under the working directory (keep it ignored). */
export const defaultVectorDir = (): string => join(process.cwd(), 'build', 'oracle', 'vectors');

/** A committed sample must stay well under 100 KB gzipped; the stratifier stops at this budget. */
export const SAMPLE_BUDGET_BYTES = 64_000;
/** No outcome class contributes more than this many vectors to a sample, however much room is left. */
export const SAMPLE_CLASS_CAP = 24;

/** Keys of each independent vector list in one fixture (a fixture may hold several lists). */
export type KeyParts = Record<string, readonly string[]>;
export type Selection = Record<string, number[]>;

/**
 * Deterministic stratified pick: group indices by class key (first-seen order) and take `perClass`
 * evenly spaced members from each class (all of them when the class is smaller). No randomness, so a
 * regenerated sample is byte-identical; even spacing rather than "the first N" so a class is not
 * represented by one corner of the generator's loop nest.
 */
export function stratifiedIndices(keys: readonly string[], perClass: number): number[] {
  const groups = new Map<string, number[]>();
  keys.forEach((k, i) => {
    const g = groups.get(k);
    if (g) g.push(i);
    else groups.set(k, [i]);
  });
  const out: number[] = [];
  for (const g of groups.values()) {
    const take = Math.min(perClass, g.length);
    for (let j = 0; j < take; j++) out.push(g[Math.floor(((j + 0.5) * g.length) / take)]);
  }
  return out.sort((a, b) => a - b);
}

/** Which copy a replay used: the full set from the vector directory when present, else the committed sample. */
export interface LoadedFixture<T> {
  value: T;
  source: 'full' | 'sample';
}

export interface VectorStore {
  /** Default committed-fixture directory of this store. */
  readonly fixtureDir: string;
  writeFixture(name: string, value: unknown, dir?: string): string;
  writeSampled(
    name: string,
    full: unknown,
    parts: KeyParts,
    build: (sel: Selection) => unknown,
    dir?: string,
  ): void;
  haveFixture(name: string, dir?: string): boolean;
  loadFixture<T>(name: string, dir?: string): LoadedFixture<T>;
}

/**
 * Binds the vector store to a committed fixture directory.
 * @param fixtureDir where the stratified samples are committed
 * @param tag prefix of the replay log line (`[wime-oracle]`)
 * @param envVar environment variable that, set to `sample`, forces replay of the committed samples
 * @param fullPrefix prefix of the full set's file name in the shared vector directory, which every
 *   target writes into: a target whose routine names are generic (`rng`) must set one, or its full
 *   set overwrites another target's and that target's replay then fails on foreign vectors
 * @param vectorDir where full sets go (default {@link defaultVectorDir})
 */
export function makeVectorStore(
  fixtureDir: string,
  tag: string,
  envVar: string,
  fullPrefix = '',
  vectorDir: string = defaultVectorDir(),
): VectorStore {
  const VECTOR_DIR = vectorDir;
  const fullPath = (name: string): string => join(VECTOR_DIR, `${fullPrefix}${name}.json.gz`);
  const fullAvailable = (name: string): boolean =>
    process.env[envVar] !== 'sample' && existsSync(fullPath(name));

  function writeFixture(name: string, value: unknown, dir: string = fixtureDir): string {
    mkdirSync(dir, { recursive: true });
    const path = dir === VECTOR_DIR ? fullPath(name) : join(dir, `${name}.json.gz`);
    writeFileSync(path, gzipSync(JSON.stringify(value), { level: 9 }));
    return path;
  }

  /**
   * Writes the full vector set to `<vectorDir>/<fullPrefix><name>.json.gz` and a
   * deterministic stratified sample to the committed fixture path. The sample's per-class quota is the largest one (up to
   * `SAMPLE_CLASS_CAP`) whose gzipped size fits `SAMPLE_BUDGET_BYTES`; every class present in `parts`
   * keeps at least one vector. Class keys should combine each outcome branch with whether each null
   * control catches the vector, so the sample cannot lose a control's detection.
   */
  function writeSampled(
    name: string,
    full: unknown,
    parts: KeyParts,
    build: (sel: Selection) => unknown,
    dir: string = fixtureDir,
  ): void {
    const select = (q: number): Selection =>
      Object.fromEntries(Object.entries(parts).map(([p, keys]) => [p, stratifiedIndices(keys, q)]));
    const size = (q: number): number =>
      gzipSync(JSON.stringify(build(select(q))), { level: 9 }).length;
    let lo = 1;
    let hi = SAMPLE_CLASS_CAP;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size(mid) <= SAMPLE_BUDGET_BYTES) lo = mid;
      else hi = mid - 1;
    }
    if (size(lo) > SAMPLE_BUDGET_BYTES)
      console.warn(
        `fixture ${name}: even one vector per class exceeds the ${SAMPLE_BUDGET_BYTES} byte budget; coarsen the keys`,
      );
    const sel = select(lo);
    const fullFile = writeFixture(name, full, VECTOR_DIR);
    const samplePath = writeFixture(name, build(sel), dir);
    const kb = (p: string): string => (readFileSync(p).length / 1024).toFixed(1);
    for (const [part, keys] of Object.entries(parts))
      console.log(
        `fixture ${name}${Object.keys(parts).length > 1 ? `.${part}` : ''}: full ${keys.length} -> sample ${sel[part].length} ` +
          `(${new Set(keys).size} classes, quota ${lo} each)`,
      );
    console.log(`  full ${fullFile} ${kb(fullFile)} KB; sample ${samplePath} ${kb(samplePath)} KB`);
  }

  /** True when a fixture of this name exists either as a full set in build/ or as a committed sample. */
  function haveFixture(name: string, dir: string = fixtureDir): boolean {
    return fullAvailable(name) || existsSync(join(dir, `${name}.json.gz`));
  }

  /** Loads the full set when it exists, otherwise the committed sample, and says which on stderr. */
  function loadFixture<T>(name: string, dir: string = fixtureDir): LoadedFixture<T> {
    const source = fullAvailable(name) ? 'full' : 'sample';
    const path = source === 'full' ? fullPath(name) : join(dir, `${name}.json.gz`);
    const value = JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')) as T;
    console.info(`[${tag}] ${name}: replaying the ${source} vector set (${path})`);
    return { value, source };
  }

  return { fixtureDir, writeFixture, writeSampled, haveFixture, loadFixture };
}
