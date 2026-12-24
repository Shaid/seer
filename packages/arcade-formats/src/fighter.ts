/**
 * `arcade.fighter`: what makes a sheet playable. It names clips of one `arcade.sheet`, and adds movement, moves and hit
 * values. A playable character has one entry in `versions` per rule version of the source game; the first is the default.
 *
 * Directions do not depend on the way the actor faces: `forward` points to the opponent, `up` away from the ground.
 * Speeds and accelerations are whole numbers of 1/`subpixels` source pixel per tick (per tick squared).
 */
import type { Checker } from './check.js';
import { checkHeader, checkTick, CONFIDENCES, headerKeys } from './common.js';
import type { Confidence, Header, TickRate, TitleOnly } from './common.js';
import { validateSheet } from './sheet.js';
import type { ArcadeSheet } from './sheet.js';

export const FIGHTER_SCHEMA = 'arcade.fighter';

/**
 * Clip names shared code asks for. A version lists those its game has, and may list others. A name with a strength has
 * one clip per strength step of {@link HitRules}.
 */
export const STANCE_CLIPS = [
  'idle',
  'walk-forward',
  'walk-back',
  'crouch',
  'stand-up',
  'jump-forward',
  'jump-back',
  'jump-neutral',
  'landing',
  'turn-stand',
  'turn-crouch',
  'guard-stand',
  'guard-crouch',
  'hit-head-light',
  'hit-head-medium',
  'hit-head-heavy',
  'hit-body-light',
  'hit-body-medium',
  'hit-body-heavy',
  'hit-crouch-light',
  'hit-crouch-medium',
  'hit-crouch-heavy',
  'block-stand-light',
  'block-stand-medium',
  'block-stand-heavy',
  'block-crouch-light',
  'block-crouch-medium',
  'block-crouch-heavy',
  'hit-air',
  'knockdown-fall',
  'knockdown-ground',
  'get-up',
  'win',
  'lose',
] as const;
export type StanceClip = (typeof STANCE_CLIPS)[number];

/** Six-button names: light, medium, heavy punch and kick. A four-button game uses four of them. */
export const FIGHTER_BUTTONS = ['lp', 'mp', 'hp', 'lk', 'mk', 'hk'] as const;
export type FighterButton = (typeof FIGHTER_BUTTONS)[number];

export interface NamedClip extends TitleOnly {
  /** Of {@link STANCE_CLIPS}, or another name. */
  name: string;
  /** Clip id in the sheet. */
  clip: string;
  /** The clip has done its job when this frame is reached; what follows is a resting pose. Absent = not known. */
  endFrame?: number;
  confidence: Confidence;
  source?: string;
}

/** What selects a move. Every condition that is present must hold. */
export interface MoveCommand {
  button: FighterButton;
  /** Direction held on the ground. */
  direction?: 'forward' | 'back';
  /** Kind of jump the move belongs to. */
  jump?: 'neutral' | 'moving';
  /** Distance between the two origins in pixels: from, to (`null` = no limit), both included. */
  distance?: [number, number | null];
}

export interface Move extends TitleOnly {
  id: string;
  stance: 'stand' | 'crouch' | 'jump';
  command: MoveCommand;
  clip: string;
  /** See {@link NamedClip.endFrame}. */
  endFrame?: number;
  confidence: Confidence;
  source?: string;
}

export interface Throw extends TitleOnly {
  command: MoveCommand;
  clip: string;
  /** Reach, y down, for the way the art faces, like a sheet box. */
  range: { x: number; y: number; w: number; h: number };
  source?: string;
}

/** Hit values of one attack box of the sheet. */
export interface Attack extends TitleOnly {
  /** Index in the sheet's `boxes`; that box has kind `attack`. */
  box: number;
  /** In the units of `rules.life`, before any chance or defence of the source game. `null` = not decoded. */
  damage: number | null;
  /** Index in `rules.strengths`. */
  strength: number;
  /** Boxes of one move with the same group hit only once together. */
  hitGroup: number;
}

export interface Velocity {
  forward: number;
  up: number;
}

export interface Jump extends TitleOnly {
  /** Speed before the first tick in the air; each tick adds the acceleration first, then moves. */
  velocity: Velocity;
  acceleration: Velocity;
  /** Ticks on the ground before and after, and in the air on flat ground. */
  startTicks: number;
  airTicks: number;
  landTicks: number;
  /** Highest point in whole pixels. */
  apex: number;
  /**
   * The source game adds only whole pixels to a position: each tick moves by the new speed, up and forward, rounded UP
   * to a whole source pixel; the fraction stays in the speed. Absent = the fraction moves the actor too. (Minor 1.)
   */
  wholePixels?: true;
}

export interface HitRules extends TitleOnly {
  /** Life at the start of a round. */
  life: number;
  /** Ticks both sides stand still after a contact. */
  hitStop: number;
  /** Lightest first. `pushback` = pixels per tick, away from the attacker. */
  strengths: { pushback: number[]; stun?: { meter: number; ticks: number } }[];
}

export interface FighterVersion extends TitleOnly {
  id: string;
  name?: string;
  /** Speed while the direction is held. */
  walk: { forward: Velocity; back: Velocity };
  jump: { forward: Jump; back: Jump; neutral: Jump };
  /** Target of a throw: half width, and height of the centre above the ground. */
  throwable?: { halfWidth: number; up: number };
  clips: NamedClip[];
  moves: Move[];
  throws?: Throw[];
  attacks: Attack[];
}

export interface ArcadeFighter extends Header<typeof FIGHTER_SCHEMA> {
  /** The sheet file, relative to this file. */
  sheet: string;
  tick: TickRate;
  /** Speed units per pixel. */
  subpixels: number;
  /** Values the source game uses for every fighter alike. */
  rules: HitRules;
  versions: FighterVersion[];
}

function checkVelocity(c: Checker, o: Record<string, unknown>, key: string): void {
  c.at(key, () => {
    const v = c.object(o[key]);
    c.keys(v, ['forward', 'up']);
    c.integer(v, 'forward');
    c.integer(v, 'up');
  });
}

function checkCommand(c: Checker, o: Record<string, unknown>, stance: string): void {
  c.at('command', () => {
    const m = c.object(o.command);
    c.keys(m, ['button', 'direction', 'jump', 'distance']);
    c.oneOf(m, 'button', FIGHTER_BUTTONS);
    if (m.direction !== undefined) c.oneOf(m, 'direction', ['forward', 'back']);
    if (m.jump !== undefined) {
      c.oneOf(m, 'jump', ['neutral', 'moving']);
      if (stance !== 'jump') c.fail('"jump" on a move of the ground');
    }
    if (m.distance !== undefined) {
      const d = c.list(m, 'distance') as [number, number | null];
      if (
        d.length !== 2 ||
        !Number.isInteger(d[0]) ||
        d[0] < 0 ||
        (d[1] !== null && !(Number.isInteger(d[1]) && d[1] >= d[0]))
      )
        c.fail('"distance" must be [from, to] or [from, null] with 0 <= from <= to');
    }
  });
}

function checkVersion(c: Checker, v: unknown, strengths: number): void {
  const o = c.object(v);
  c.keys(o, ['id', 'name', 'walk', 'jump', 'throwable', 'clips', 'moves', 'throws', 'attacks']);
  if (o.name !== undefined) c.text(o, 'name');
  c.at('walk', () => {
    const w = c.object(o.walk);
    c.keys(w, ['forward', 'back']);
    checkVelocity(c, w, 'forward');
    checkVelocity(c, w, 'back');
  });
  c.at('jump', () => {
    const j = c.object(o.jump);
    c.keys(j, ['forward', 'back', 'neutral']);
    for (const k of ['forward', 'back', 'neutral'])
      c.at(k, () => {
        const one = c.object(j[k]);
        c.keys(one, [
          'velocity',
          'acceleration',
          'startTicks',
          'airTicks',
          'landTicks',
          'apex',
          'wholePixels',
        ]);
        if (one.wholePixels !== undefined && one.wholePixels !== true)
          c.fail('"wholePixels" must be true or absent');
        checkVelocity(c, one, 'velocity');
        checkVelocity(c, one, 'acceleration');
        if ((one.velocity as Velocity).up <= 0 || (one.acceleration as Velocity).up >= 0)
          c.fail('a jump must rise ("velocity.up" above 0) and fall ("acceleration.up" below 0)');
        c.integer(one, 'startTicks', 0);
        c.integer(one, 'airTicks', 1);
        c.integer(one, 'landTicks', 0);
        c.integer(one, 'apex', 1);
      });
  });
  if (o.throwable !== undefined)
    c.at('throwable', () => {
      const t = c.object(o.throwable);
      c.keys(t, ['halfWidth', 'up']);
      c.integer(t, 'halfWidth', 0);
      c.integer(t, 'up');
    });

  const common = (r: Record<string, unknown>): void => {
    c.text(r, 'clip');
    if (r.endFrame !== undefined) c.integer(r, 'endFrame', 0);
    if (r.source !== undefined) c.text(r, 'source');
  };
  const names = new Set<string>();
  c.each(o, 'clips', (v) => {
    const n = c.object(v);
    c.keys(n, ['name', 'clip', 'endFrame', 'confidence', 'source']);
    c.unique(names, c.text(n, 'name'));
    c.oneOf(n, 'confidence', CONFIDENCES);
    common(n);
  });
  if (!names.has('idle')) c.fail('"clips" must name an "idle" clip');
  const ids = new Set<string>();
  c.each(o, 'moves', (v) => {
    const m = c.object(v);
    c.keys(m, ['id', 'stance', 'command', 'clip', 'endFrame', 'confidence', 'source']);
    c.unique(ids, c.text(m, 'id'));
    c.oneOf(m, 'confidence', CONFIDENCES);
    checkCommand(c, m, c.oneOf(m, 'stance', ['stand', 'crouch', 'jump']));
    common(m);
  });
  if (o.throws !== undefined)
    c.each(o, 'throws', (v) => {
      const t = c.object(v);
      c.keys(t, ['command', 'clip', 'range', 'source']);
      checkCommand(c, t, 'stand');
      common(t);
      c.at('range', () => {
        const r = c.object(t.range);
        c.keys(r, ['x', 'y', 'w', 'h']);
        c.integer(r, 'x');
        c.integer(r, 'y');
        c.integer(r, 'w', 0);
        c.integer(r, 'h', 0);
      });
    });
  const boxes = new Set<string>();
  c.each(o, 'attacks', (v) => {
    const a = c.object(v);
    c.keys(a, ['box', 'damage', 'strength', 'hitGroup']);
    c.unique(boxes, String(c.integer(a, 'box', 0)));
    if (a.damage !== null) c.integer(a, 'damage', 0);
    c.integer(a, 'strength', 0, strengths - 1);
    c.integer(a, 'hitGroup', 0);
  });
}

/** Checks a parsed `arcade.fighter` file and returns it typed. */
export function validateFighter(v: unknown): ArcadeFighter {
  const c = checkHeader(v, FIGHTER_SCHEMA);
  const o = v as Record<string, unknown>;
  c.keys(o, headerKeys(['sheet', 'tick', 'subpixels', 'rules', 'versions']));
  c.path(o, 'sheet');
  checkTick(c, o);
  c.integer(o, 'subpixels', 1);
  c.at('rules', () => {
    const r = c.object(o.rules);
    c.keys(r, ['life', 'hitStop', 'strengths']);
    c.integer(r, 'life', 1);
    c.integer(r, 'hitStop', 0);
    if (c.list(r, 'strengths').length === 0) c.fail('"strengths" must have at least one entry');
    c.each(r, 'strengths', (v) => {
      const s = c.object(v);
      c.keys(s, ['pushback', 'stun']);
      c.integers(s, 'pushback', c.list(s, 'pushback').length, 0, 255);
      if (s.stun !== undefined)
        c.at('stun', () => {
          const t = c.object(s.stun);
          c.keys(t, ['meter', 'ticks']);
          c.integer(t, 'meter', 0);
          c.integer(t, 'ticks', 0);
        });
    });
  });
  const strengths = (o.rules as HitRules).strengths.length;
  if (c.list(o, 'versions').length === 0) c.fail('"versions" must have at least one entry');
  const ids = new Set<string>();
  c.each(o, 'versions', (v) => {
    c.unique(ids, c.text(c.object(v), 'id'));
    checkVersion(c, v, strengths);
  });
  return v as ArcadeFighter;
}

/**
 * Checks that a fighter and its sheet belong together: every clip and end frame exists, every `attacks` entry is an
 * attack box, and every attack box a move shows has an entry. Validates both files.
 */
export function matchFighter(
  fighter: unknown,
  sheet: unknown,
): { fighter: ArcadeFighter; sheet: ArcadeSheet } {
  const f = validateFighter(fighter);
  const s = validateSheet(sheet);
  const fail = (what: string): never => {
    throw new Error(`arcade.fighter ${f.slug} with sheet ${s.slug}: ${what}`);
  };
  if (f.game !== s.game || f.platform !== s.platform || f.slug !== s.slug)
    fail('the headers name different actors');
  const clips = new Map(s.clips.map((c) => [c.id, c]));
  for (const v of f.versions) {
    const uses: [string, { clip: string; endFrame?: number }][] = [
      ...v.clips.map((c): [string, NamedClip] => [`clip "${c.name}"`, c]),
      ...v.moves.map((m): [string, Move] => [`move "${m.id}"`, m]),
      ...(v.throws ?? []).map((t): [string, Throw] => [`throw "${t.command.button}"`, t]),
    ];
    for (const [what, use] of uses) {
      const clip = clips.get(use.clip);
      if (!clip) fail(`${v.id}: ${what} names no clip of the sheet: "${use.clip}"`);
      if (clip!.frames.length === 0) fail(`${v.id}: ${what} has a clip without frames`);
      if (use.endFrame !== undefined && use.endFrame >= clip!.frames.length)
        fail(`${v.id}: ${what} ends at frame ${use.endFrame} of ${clip!.frames.length}`);
    }
    const attacks = new Set(v.attacks.map((a) => a.box));
    for (const b of attacks)
      if (s.boxes?.[b]?.kind !== 'attack') fail(`${v.id}: box ${b} is no attack box of the sheet`);
    for (const m of v.moves)
      for (const frame of clips.get(m.clip)!.frames)
        for (const b of frame.boxes ?? [])
          if (s.boxes![b]!.kind === 'attack' && !attacks.has(b))
            fail(`${v.id}: move "${m.id}" shows attack box ${b}, which has no hit values`);
  }
  return { fighter: f, sheet: s };
}
