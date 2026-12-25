/** Parts every shared arcade format has: the file header, versioning, provenance and sealed title-only data. */
import { Checker } from './check.js';

/** Major version of every format in this package. A file with another major version is refused. */
export const FORMAT_VERSION = 1;
/**
 * Minor version. A minor bump only ADDS optional fields. A file with a newer minor version still loads (its unknown
 * fields are ignored); in a file of this minor version or older an unknown field is an error, so typos do not pass.
 */
export const FORMAT_MINOR = 7;

/** How sure the reverse engineering behind a value is, best first. */
export const CONFIDENCES = ['confirmed', 'probable', 'hypothesis', 'unknown'] as const;
export type Confidence = (typeof CONFIDENCES)[number];

declare const sealed: unique symbol;
/**
 * Data of one title or game family that shared code must not interpret: `{ '<title or family>': … }`. The type has no
 * readable member on purpose. The title's own code opens it with `@seer-project/arcade-formats/title`.
 */
export interface TitleExt {
  readonly [sealed]: 'ext';
}
/** Undecoded source bytes as lower-case hex. Sealed like {@link TitleExt}. */
export interface RawBytes {
  readonly [sealed]: 'raw';
}

/** Allowed on the file and on every record. */
export interface TitleOnly {
  ext?: TitleExt;
  raw?: RawBytes;
}

export interface Provenance {
  /** Program that wrote the file, relative to its repository. */
  tool: string;
  /** Files it was made from, relative to its repository. Never absolute. */
  sources: string[];
  notes?: string[];
}

export interface Header<S extends string> extends TitleOnly {
  schema: S;
  version: typeof FORMAT_VERSION;
  /** Default 0. */
  minor?: number;
  /** Title id of the source game. Data, never a switch in shared code. */
  game: string;
  platform: string;
  /** Short id, unique within game and format. */
  slug: string;
  /** Display name. */
  name: string;
  confidence: Confidence;
  provenance: Provenance;
}

/** One duration count of the file. */
export interface TickRate {
  /** Counts per second. */
  hz: number;
  /** What one count is in the source game, in words. */
  unit: string;
}

export interface Point {
  x: number;
  y: number;
}

const HEADER_KEYS = [
  'schema',
  'version',
  'minor',
  'game',
  'platform',
  'slug',
  'name',
  'confidence',
  'provenance',
];

/** Checks the header and returns a checker that knows whether unknown fields may be ignored. */
export function checkHeader(v: unknown, schema: string): Checker {
  const c = new Checker(schema);
  const o = c.object(v);
  if (o.schema !== schema)
    c.fail(`"schema" must be ${JSON.stringify(schema)}, got ${JSON.stringify(o.schema)}`);
  if (o.version !== FORMAT_VERSION)
    c.fail(
      `unknown major version ${JSON.stringify(o.version)} (this reader knows ${FORMAT_VERSION}); refusing to guess`,
    );
  const minor = o.minor === undefined ? 0 : c.integer(o, 'minor', 0);
  c.ignoreUnknown = minor > FORMAT_MINOR;
  for (const k of ['game', 'platform', 'slug', 'name']) c.text(o, k);
  c.oneOf(o, 'confidence', CONFIDENCES);
  c.at('provenance', () => {
    const p = c.object(o.provenance);
    c.keys(p, ['tool', 'sources', 'notes']);
    c.path(p, 'tool');
    c.each(p, 'sources', (_, i, list) => c.path(list as unknown as Record<string, unknown>, i));
    if (p.notes !== undefined)
      c.each(p, 'notes', (n) => typeof n === 'string' || c.fail('must be text'));
  });
  return c;
}

export const headerKeys = (own: readonly string[]): string[] => [...HEADER_KEYS, ...own];

export function checkTick(c: Checker, o: Record<string, unknown>): void {
  c.at('tick', () => {
    const t = c.object(o.tick);
    c.keys(t, ['hz', 'unit']);
    if (c.number(t, 'hz') <= 0) c.fail('"hz" must be above 0');
    c.text(t, 'unit');
  });
}

export function checkPixel(c: Checker, o: Record<string, unknown>): void {
  c.at('pixel', () => {
    const p = c.object(o.pixel);
    c.keys(p, ['aspect']);
    if (c.number(p, 'aspect') <= 0) c.fail('"aspect" must be above 0');
  });
}

export function checkPoint(c: Checker, o: Record<string, unknown>, key: string): void {
  c.at(key, () => {
    const p = c.object(o[key]);
    c.keys(p, ['x', 'y']);
    c.integer(p, 'x');
    c.integer(p, 'y');
  });
}
