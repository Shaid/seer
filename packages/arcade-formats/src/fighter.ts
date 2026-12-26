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
  /** From this tick of the move on, its button starts it again. (Minor 2.) */
  again?: number;
  /**
   * Projectiles the move lets go of together. No new ones while `limit` such groups of this fighter still fly.
   * (Minor 3.)
   */
  launch?: { spawns: Spawn[]; limit: number };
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
  /** A hit throws the victim down. (Minor 2.) */
  knockdown?: true;
  /** A guarded hit still takes a part of the damage. (Minor 2.) */
  chip?: true;
}

/** A picture the fighter shows while another one holds or throws him: frame `frame` of clip `clip`. (Minor 5.) */
export interface Pose {
  clip: string;
  frame: number;
}

/** What happens to one victim of a grab, tick by tick from the tick the grab begins. (Minor 5.) */
export interface GrabVictim {
  /** Keys of the victim's own {@link FighterVersion.poses}. */
  poses: string[];
  /**
   * [forward, up, turned, pose] per tick. The place is in subpixels from where the holder stood, as the holder faced
   * then; `turned` 1 = the victim faces away from that direction; `pose` indexes `poses`.
   */
  ticks: [number, number, number, number][];
  /** [tick, damage] in the units of `rules.life`: the victim's life goes down in these ticks. */
  hits: [number, number][];
  /** The path ends with the victim lying on the ground; else he stands. */
  down: boolean;
  /** First tick in which the victim is let go. Until then neither of the two can be touched by others. */
  free: number;
  /** The holder's part with this victim: a clip and the path as long as it. Absent = the grab's own. */
  holder?: { clip: string; track: [number, number, number][] };
}

/**
 * A throw or hold. It needs a victim close enough (`range` against his `throwable` size); then both follow their
 * paths. Victims are named by `<slug>`: a holder can only take those his list has. (Minor 5.)
 */
export interface Grab extends TitleOnly {
  id: string;
  /** Ordinary throws: the ways to ask for it from standing. Absent for one only a special move starts. */
  commands?: MoveCommand[];
  /** Reach, like {@link Throw.range}. */
  range: { x: number; y: number; w: number; h: number };
  clip: string;
  /** Holder's [forward, up, turned] after each tick, as for a victim; its frames of `clip` last as long. */
  track: [number, number, number][];
  victims: Record<string, GrabVictim>;
  source?: string;
  /** What the throw adds to the holder's meter, by tick of `track`. (Minor 6.) */
  gains?: [tick: number, amount: number][];
}

/**
 * A move that goes on in counted stages. Its track is: the start (to `from`), the stages one after another, for each
 * stage the ticks that repeat it, and at `closing` the closing part. New presses of `buttons`, each at most `gap` ticks
 * after the one before (or after the stage began), are counted per stage. Where a stage or its repeat ends: with
 * `presses` or more the move goes on to the next stage (after the last: to the closing part); with fewer, while the gap
 * is still open, the ticks `again` (from, to) are played round and round, without moving; else it goes to the closing
 * part. The decision falls in the tick after a stage or its repeat ends, which shows the next part's first picture
 * (`again[0]` where the move repeats once more). (Minor 5.)
 */
export interface Stages {
  buttons: FighterButton[];
  gap: number;
  from: number;
  closing: number;
  ends: { tick: number; presses: number; again: [number, number] }[];
}

export interface Velocity {
  forward: number;
  up: number;
}

/** A held direction, towards or away from the opponent. */
export const COMMAND_DIRECTIONS = ['forward', 'down-forward', 'down', 'down-back', 'back', 'up-forward', 'up'] as const;
export type CommandDirection = (typeof COMMAND_DIRECTIONS)[number];

/**
 * How the input of a special move is read. A button "counts" when it goes down, and, with `releaseCounts`, also when it
 * comes up. All times are in ticks. `windows` is a table the source draws one value from, by chance, per step.
 */
export type SpecialCommand =
  /**
   * The directions one after another, each held alone, each within a drawn window of the one before; then a button
   * that goes down or up, within `lastTicks` (absent = one more drawn window). `margins[strength]` = ticks of the last
   * window that must be left.
   *
   * A button too late for its strength ends the command, unless `keepsLate`. A command whose move has begun may
   * begin it again while time is left, unless `restarts`. With `lastAtOnce`, a button in the tick of the last
   * direction is measured against `lastTicks`, not against the window before it. Buttons that go up count only in
   * a tick in which none goes down.
   */
  | {
      kind: 'sequence'; steps: CommandDirection[]; windows: number[]; lastTicks?: number; margins: number[];
      keepsLate?: boolean; restarts?: boolean; lastAtOnce?: boolean;
      /**
       * The last direction does not move on: every tick the stick has it (also as part of a diagonal) starts
       * `lastTicks` again and takes a button; let go, none counts. (Minor 8.)
       */
      holdsLast?: boolean;
      /**
       * In the tick the last direction arrives, only these buttons count, and any of them starts the variant of
       * `starts`; the variants' own buttons count from the next tick on. (Minor 9.)
       */
      arrival?: { buttons: FighterButton[]; starts: FighterButton };
    }
  /**
   * `hold` held for `holdTicks`, let go, then within a drawn window `to` (with `exact`, that direction alone) and a
   * button: at once if `atRelease`, else after that tick, within `buttonTicks` for the strongest button and
   * `decayTicks` more for each weaker one. `buttonTicks` 0: a button counts only while the stick is at `to`.
   *
   * With `margins`, the buttons have `lastTicks` from the arrival at `to`, as after a sequence, and `buttonTicks`
   * and `decayTicks` say nothing (`keepsLate` as for a sequence).
   * With `primed`, the first tick after a command starts over is not counted.
   * With `pressesFirst`, buttons that go up count only in a tick in which none goes down.
   */
  | {
      kind: 'charge'; hold: 'back' | 'down'; holdTicks: number; windows: number[]; to: 'forward' | 'up';
      exact: boolean; atRelease: boolean; buttonTicks: number; decayTicks: number; releaseCounts: boolean;
      lastTicks?: number; margins?: number[]; keepsLate?: boolean; primed?: boolean; pressesFirst?: boolean;
      /** A button that goes down after the tick of the arrival starts the weakest variant, measured against this. (Minor 7.) */
      lateMargin?: number;
    }
  /** One button `presses` times, never more than `gaps[strength]` ticks apart. */
  | { kind: 'mash'; presses: number; gaps: number[] }
  /** These buttons held at once. */
  | { kind: 'together'; buttons: FighterButton[] }
  /**
   * The stick `turns` times round: one of the four straight directions, then either one at right angles to it, then
   * the opposites of the first two, and so on, each within a drawn window of the one before; other positions are
   * passed over. Then a button that counts, at most `within[strength]` ticks after the last direction. (Minor 6.)
   */
  | { kind: 'circle'; turns: number; windows: number[]; within: number[] }
  /**
   * `hold` (any direction with it) held for `holdTicks`, let go, then the `steps` in turn, each within a drawn window.
   * A button counts only while the last step is held; each tick it is held starts `lastTicks` again, so the command
   * stays open that long after it was last held. (Minor 6.)
   */
  | {
      kind: 'charge-sequence'; hold: 'back' | 'down'; holdTicks: number; steps: CommandDirection[]; windows: number[];
      lastTicks: number; margins: number[]; keepsLate?: boolean;
      /** The last direction moves on: a button then counts within `lastTicks` wherever the stick is. (Minor 7.) */
      advances?: boolean;
      /** The charge counts, and is not let go, only while the stick has `hold` without this direction. (Minor 9.) */
      holdUnless?: 'forward';
      /** The command does not start over when the move starts: another button in the window starts it again. (Minor 9.) */
      runsOn?: boolean;
    };

/** A thing a special move lets go of. Its pictures and boxes are a sheet of its own. */
export interface ProjectileKind extends TitleOnly {
  id: string;
  /** The `arcade.sheet` of the projectile, relative to the fighter file. */
  sheet: string;
  /** Clip of that sheet shown while it flies; it loops or holds as the clip says. */
  clip: string;
  /** Clip of that sheet shown once, where it was, when a contact has used it up. Absent = it just disappears. */
  end?: string;
  /** Hit values of the attack boxes of that sheet. */
  attacks: Attack[];
  /** Contacts, with a fighter or another projectile, after which it is gone. */
  hits: number;
}

export interface Spawn {
  /** Tick of the variant's track in which the projectile appears. */
  tick: number;
  projectile: string;
  /** Place relative to the fighter's origin on the floor, in subpixels. */
  forward: number;
  up: number;
  /** Added to the place on each later tick. */
  velocity: Velocity;
  /** Ticks it lasts. Absent = until it hits or leaves the screen. */
  life?: number;
  /**
   * For a projectile that does not fly straight: its place in each tick of its life, relative to `forward` and `up`.
   * `velocity` is then zero and `life` the length of the path.
   */
  path?: [number, number][];
}

/** One strength of a special move: what the fighter does, tick by tick. */
export interface SpecialVariant extends TitleOnly {
  button: FighterButton;
  /** Clip id in the fighter's sheet; its frames last as long as `track`. */
  clip: string;
  /** Place after each tick, relative to the start, in subpixels: [forward, up]. `up` above 0 = off the ground. */
  track: [number, number][];
  /** While the command's button keeps being pressed at least every `gap` ticks, `to` jumps back to `from`. */
  loop?: { from: number; to: number; gap: number };
  spawn?: Spawn;
  /** (Minor 5.) */
  stages?: Stages;
  /**
   * A command throw: the id of a grab of this version. With a victim in its range when the command completes, the
   * grab happens instead; else this variant's own clip and track. (Minor 5.)
   */
  grab?: string;
  /**
   * With `grab`: the move starts only if the opponent can be taken by it, as if the command had not been given
   * otherwise (the button then does what it would have done). `track` is never shown. (Minor 8.)
   */
  reachOnly?: boolean;
  /**
   * A grab that runs: from tick `from` to tick `to` of `track` the opponent is taken by the grab `grab` (an id, as
   * `grab` above) as soon as that grab's range, measured from where the fighter then is, holds him. (Minor 8.)
   */
  runGrab?: { grab: string; from: number; to: number };
  /** What the move adds to the meter, and in which tick of its track. (Minor 6.) */
  gains?: [tick: number, amount: number][];
}

export interface Special extends TitleOnly {
  id: string;
  name?: string;
  command: SpecialCommand;
  /** Not while the fighter's own projectile is out. */
  noProjectile?: true;
  /** Needs the version's meter full, and empties it. (Minor 6.) */
  super?: true;
  /** When this move starts, the commands of these specials start over (0x83d78). (Minor 9.) */
  resets?: string[];
  confidence: Confidence;
  source?: string;
  /** Earlier specials of the list win when two commands complete in one tick. */
  variants: SpecialVariant[];
}

/** `special` may be started while `move` runs, from tick `ticks[0]` to `ticks[1]` of it, both included. */
export interface Cancel {
  move: string;
  special: string;
  ticks: [number, number];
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
  /** (Minor 5.) */
  grabs?: Grab[];
  /** Size of the meter that specials fill and supers empty; absent = the fighter has none. (Minor 6.) */
  meter?: number;
  /** What a contact of one of his own attack boxes adds to the meter, by the attack's strength. (Minor 7.) */
  meterGains?: { hit: number[]; block: number[] };
  /** Pictures shown while held or thrown, by the keys the holders' grabs use. (Minor 5.) */
  poses?: Record<string, Pose>;
  attacks: Attack[];
  /** (Minor 2.) */
  specials?: Special[];
  projectiles?: ProjectileKind[];
  cancels?: Cancel[];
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

function checkRange(c: Checker, o: Record<string, unknown>): void {
  c.at('range', () => {
    const r = c.object(o.range);
    c.keys(r, ['x', 'y', 'w', 'h']);
    c.integer(r, 'x');
    c.integer(r, 'y');
    c.integer(r, 'w', 0);
    c.integer(r, 'h', 0);
  });
}

const isTuples = (list: unknown[], length: number): boolean =>
  list.every((p) => Array.isArray(p) && p.length === length && p.every((n) => Number.isInteger(n)));

function checkGains(c: Checker, o: Record<string, unknown>, length: number): void {
  const gains = c.list(o, 'gains');
  if (!isTuples(gains, 2) || (gains as number[][]).some(([t, n]) => t! < 0 || t! >= length || n! < 1))
    c.fail('"gains" must be [tick of the track, amount] pairs');
}

/** Grabs and poses; returns the ids of the grabs. */
function checkGrabs(c: Checker, o: Record<string, unknown>): Set<string> {
  if (o.poses !== undefined)
    c.at('poses', () => {
      for (const [key, value] of Object.entries(c.object(o.poses)))
        c.at(key, () => {
          const p = c.object(value);
          c.keys(p, ['clip', 'frame']);
          c.text(p, 'clip');
          c.integer(p, 'frame', 0);
        });
    });
  const ids = new Set<string>();
  if (o.grabs !== undefined)
    c.each(o, 'grabs', (v) => {
      const g = c.object(v);
      c.keys(g, ['id', 'commands', 'range', 'clip', 'track', 'victims', 'source', 'gains']);
      c.unique(ids, c.text(g, 'id'));
      c.text(g, 'clip');
      if (g.source !== undefined) c.text(g, 'source');
      if (g.commands !== undefined)
        c.each(g, 'commands', (command) => checkCommand(c, { command }, 'stand'));
      checkRange(c, g);
      const track = c.list(g, 'track');
      if (track.length === 0 || !isTuples(track, 3)) c.fail('"track" must be a list of [forward, up, turned]');
      if (g.gains !== undefined) checkGains(c, g, track.length);
      c.at('victims', () => {
        for (const [slug, value] of Object.entries(c.object(g.victims)))
          c.at(slug, () => {
            const p = c.object(value);
            c.keys(p, ['poses', 'ticks', 'hits', 'down', 'free', 'holder']);
            if (p.holder !== undefined)
              c.at('holder', () => {
                const h = c.object(p.holder);
                c.keys(h, ['clip', 'track']);
                c.text(h, 'clip');
                const own = c.list(h, 'track');
                if (own.length === 0 || !isTuples(own, 3)) c.fail('"track" must be a list of [forward, up, turned]');
              });
            const poses = c.list(p, 'poses');
            if (poses.some((n) => typeof n !== 'string')) c.fail('"poses" must be names');
            const ticks = c.list(p, 'ticks') as number[][];
            if (ticks.length === 0 || !isTuples(ticks, 4) || ticks.some((t) => t[3]! < 0 || t[3]! >= poses.length))
              c.fail('"ticks" must be a list of [forward, up, turned, pose]');
            const hits = c.list(p, 'hits') as number[][];
            if (!isTuples(hits, 2) || hits.some((h) => h[0]! < 0 || h[0]! >= ticks.length || h[1]! < 0))
              c.fail('"hits" must be a list of [tick, damage] inside the path');
            if (typeof p.down !== 'boolean') c.fail('"down" must be true or false');
            c.integer(p, 'free', 0, ticks.length);
          });
      });
    });
  return ids;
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
  c.keys(o, [
    'id', 'name', 'walk', 'jump', 'throwable', 'clips', 'moves', 'throws', 'grabs', 'poses', 'meter', 'meterGains', 'attacks', 'specials',
    'projectiles', 'cancels',
  ]);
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
    c.keys(m, ['id', 'stance', 'command', 'clip', 'endFrame', 'confidence', 'source', 'again', 'launch']);
    if (m.again !== undefined) c.integer(m, 'again', 1);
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
      checkRange(c, t);
    });
  if (o.meter !== undefined) c.integer(o, 'meter', 1);
  if (o.meterGains !== undefined) c.at('meterGains', () => {
    const g = c.object(o.meterGains);
    c.keys(g, ['hit', 'block']);
    for (const k of ['hit', 'block']) c.integers(g, k, strengths, 0, 255);
  });
  const grabs = checkGrabs(c, o);
  checkAttacks(c, o, strengths);
  checkSpecials(c, o, ids, grabs, strengths);
}

function checkAttacks(c: Checker, o: Record<string, unknown>, strengths: number): void {
  const boxes = new Set<string>();
  c.each(o, 'attacks', (v) => {
    const a = c.object(v);
    c.keys(a, ['box', 'damage', 'strength', 'hitGroup', 'knockdown', 'chip']);
    if (a.chip !== undefined && a.chip !== true) c.fail('"chip" must be true or absent');
    c.unique(boxes, String(c.integer(a, 'box', 0)));
    if (a.damage !== null) c.integer(a, 'damage', 0);
    c.integer(a, 'strength', 0, strengths - 1);
    c.integer(a, 'hitGroup', 0);
    if (a.knockdown !== undefined && a.knockdown !== true) c.fail('"knockdown" must be true or absent');
  });
}

const isPath = (list: unknown[]): boolean =>
  list.length > 0 && list.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isInteger(n)));

const ticks = (c: Checker, o: Record<string, unknown>, key: string): void => {
  const list = c.list(o, key);
  if (list.length === 0 || list.some((v) => !Number.isInteger(v) || (v as number) < 0))
    c.fail(`"${key}" must be a list of whole tick counts`);
};

/** Optional yes-or-no members. */
function flags(c: Checker, m: Record<string, unknown>, keys: string[]): void {
  for (const k of keys) if (m[k] !== undefined && typeof m[k] !== 'boolean') c.fail(`"${k}" must be true or false`);
}

function checkSpecialCommand(c: Checker, o: Record<string, unknown>, strengths: number): void {
  c.at('command', () => {
    const m = c.object(o.command);
    const kind = c.oneOf(m, 'kind', ['sequence', 'charge', 'mash', 'together', 'circle', 'charge-sequence']);
    if (kind === 'sequence') {
      c.keys(m, ['kind', 'steps', 'windows', 'lastTicks', 'margins', 'keepsLate', 'restarts', 'lastAtOnce', 'holdsLast', 'arrival']);
      flags(c, m, ['keepsLate', 'restarts', 'lastAtOnce', 'holdsLast']);
      const steps = c.list(m, 'steps');
      if (steps.length === 0 || steps.some((s) => !COMMAND_DIRECTIONS.includes(s as CommandDirection)))
        c.fail('"steps" must be directions');
      ticks(c, m, 'windows');
      if (m.lastTicks !== undefined) c.integer(m, 'lastTicks', 1);
      c.integers(m, 'margins', strengths, 0, 255);
      if (m.arrival !== undefined) {
        const a = c.object(m.arrival);
        c.keys(a, ['buttons', 'starts']);
        const buttons = c.list(a, 'buttons');
        if (buttons.length === 0 || buttons.some((b) => !FIGHTER_BUTTONS.includes(b as FighterButton))) c.fail('"buttons" must be buttons');
        c.oneOf(a, 'starts', FIGHTER_BUTTONS);
      }
    } else if (kind === 'charge') {
      c.keys(m, [
        'kind', 'hold', 'holdTicks', 'windows', 'to', 'exact', 'atRelease', 'buttonTicks', 'decayTicks',
        'releaseCounts', 'lastTicks', 'margins', 'keepsLate', 'primed', 'pressesFirst', 'lateMargin',
      ]);
      if (m.lateMargin !== undefined) c.integer(m, 'lateMargin', 0, 255);
      flags(c, m, ['keepsLate', 'primed', 'pressesFirst']);
      if (m.margins !== undefined) {
        c.integers(m, 'margins', strengths, 0, 255);
        c.integer(m, 'lastTicks', 1);
      }
      c.oneOf(m, 'hold', ['back', 'down']);
      c.oneOf(m, 'to', ['forward', 'up']);
      c.integer(m, 'holdTicks', 1);
      ticks(c, m, 'windows');
      c.integer(m, 'buttonTicks', 0);
      c.integer(m, 'decayTicks', 0);
      for (const k of ['exact', 'atRelease', 'releaseCounts'])
        if (typeof m[k] !== 'boolean') c.fail(`"${k}" must be true or false`);
    } else if (kind === 'mash') {
      c.keys(m, ['kind', 'presses', 'gaps']);
      c.integer(m, 'presses', 1);
      c.integers(m, 'gaps', strengths, 1, 255);
    } else if (kind === 'circle') {
      c.keys(m, ['kind', 'turns', 'windows', 'within']);
      c.integer(m, 'turns', 1, 8);
      ticks(c, m, 'windows');
      c.integers(m, 'within', strengths, 0, 255);
    } else if (kind === 'charge-sequence') {
      c.keys(m, ['kind', 'hold', 'holdTicks', 'steps', 'windows', 'lastTicks', 'margins', 'keepsLate', 'advances', 'holdUnless', 'runsOn']);
      flags(c, m, ['advances']);
      flags(c, m, ['keepsLate']);
      c.oneOf(m, 'hold', ['back', 'down']);
      if (m.holdUnless !== undefined) c.oneOf(m, 'holdUnless', ['forward']);
      flags(c, m, ['runsOn']);
      c.integer(m, 'holdTicks', 1);
      const steps = c.list(m, 'steps');
      if (steps.length === 0 || steps.some((s) => !COMMAND_DIRECTIONS.includes(s as CommandDirection)))
        c.fail('"steps" must be directions');
      ticks(c, m, 'windows');
      c.integer(m, 'lastTicks', 1);
      c.integers(m, 'margins', strengths, 0, 255);
    } else {
      c.keys(m, ['kind', 'buttons']);
      const buttons = c.list(m, 'buttons');
      if (buttons.length < 2 || buttons.some((b) => !FIGHTER_BUTTONS.includes(b as FighterButton)))
        c.fail('"buttons" must be two buttons or more');
    }
  });
}

function checkSpawn(c: Checker, w: Record<string, unknown>, projectiles: Set<string>, last: number): void {
  c.keys(w, ['tick', 'projectile', 'forward', 'up', 'velocity', 'life', 'path']);
  if (w.path !== undefined && (!isPath(c.list(w, 'path')) || c.list(w, 'path').length !== w.life))
    c.fail('"path" must be a list of [forward, up] as long as "life"');
  c.integer(w, 'tick', 0, last);
  c.integer(w, 'forward');
  c.integer(w, 'up');
  checkVelocity(c, w, 'velocity');
  if (w.life !== undefined) c.integer(w, 'life', 1);
  const name = c.text(w, 'projectile');
  if (!projectiles.has(name)) c.fail(`no projectile "${name}"`);
}

function checkStages(c: Checker, x: Record<string, unknown>, length: number): void {
  c.at('stages', () => {
    const s = c.object(x.stages);
    c.keys(s, ['buttons', 'gap', 'from', 'closing', 'ends']);
    const buttons = c.list(s, 'buttons');
    if (buttons.length === 0 || buttons.some((b) => !FIGHTER_BUTTONS.includes(b as FighterButton)))
      c.fail('"buttons" must be buttons');
    c.integer(s, 'gap', 1);
    const closing = c.integer(s, 'closing', 0, length - 1);
    let last = c.integer(s, 'from', 0, length - 2);
    if (c.list(s, 'ends').length === 0) c.fail('"ends" must have at least one entry');
    c.each(s, 'ends', (v) => {
      const e = c.object(v);
      c.keys(e, ['tick', 'presses', 'again']);
      last = c.integer(e, 'tick', last + 1, closing);
      c.integer(e, 'presses', 1);
      c.integers(e, 'again', 2, last, closing);
      if (!((e.again as number[])[0]! < (e.again as number[])[1]!)) c.fail('"again" must be [from, to]');
    });
  });
}

function checkSpecials(
  c: Checker,
  o: Record<string, unknown>,
  moves: Set<string>,
  grabs: Set<string>,
  strengths: number,
): void {
  const projectiles = new Set<string>();
  if (o.projectiles !== undefined)
    c.each(o, 'projectiles', (v) => {
      const p = c.object(v);
      c.keys(p, ['id', 'sheet', 'clip', 'end', 'attacks', 'hits']);
      c.unique(projectiles, c.text(p, 'id'));
      c.path(p, 'sheet');
      c.text(p, 'clip');
      if (p.end !== undefined) c.text(p, 'end');
      c.integer(p, 'hits', 1);
      checkAttacks(c, p, strengths);
    });
  if (o.moves !== undefined)
    c.each(o, 'moves', (v) => {
      const m = c.object(v);
      if (m.launch !== undefined)
        c.at('launch', () => {
          const l = c.object(m.launch);
          c.keys(l, ['spawns', 'limit']);
          c.integer(l, 'limit', 1);
          if (c.list(l, 'spawns').length === 0) c.fail('"spawns" must have at least one entry');
          c.each(l, 'spawns', (w) => checkSpawn(c, c.object(w), projectiles, 0xffff));
        });
    });
  const specials = new Set<string>();
  if (o.specials !== undefined)
    c.each(o, 'specials', (v) => {
      const s = c.object(v);
      c.keys(s, ['id', 'name', 'command', 'noProjectile', 'super', 'confidence', 'source', 'variants', 'resets']);
      if (s.super !== undefined && s.super !== true) c.fail('"super" must be true or absent');
      c.unique(specials, c.text(s, 'id'));
      if (s.name !== undefined) c.text(s, 'name');
      if (s.source !== undefined) c.text(s, 'source');
      c.oneOf(s, 'confidence', CONFIDENCES);
      if (s.noProjectile !== undefined && s.noProjectile !== true) c.fail('"noProjectile" must be true or absent');
      checkSpecialCommand(c, s, strengths);
      const buttons = new Set<string>();
      c.each(s, 'variants', (v) => {
        const x = c.object(v);
        c.keys(x, ['button', 'clip', 'track', 'loop', 'spawn', 'stages', 'grab', 'gains', 'reachOnly', 'runGrab']);
        flags(c, x, ['reachOnly']);
        if (x.reachOnly !== undefined && x.grab === undefined) c.fail('"reachOnly" needs "grab"');
        if (x.runGrab !== undefined) {
          const r = c.object(x.runGrab);
          c.keys(r, ['grab', 'from', 'to']);
          if (!grabs.has(c.text(r, 'grab'))) c.fail('"runGrab" names no grab');
          const length = c.list(x, 'track').length;
          const { from, to } = r;
          if (!Number.isInteger(from) || !Number.isInteger(to) || (from as number) < 0 || (from as number) > (to as number) || (to as number) >= length)
            c.fail('"runGrab" must name ticks of the track, "from" not after "to"');
        }
        if (x.gains !== undefined) checkGains(c, x, c.list(x, 'track').length);
        if (x.grab !== undefined && !grabs.has(c.text(x, 'grab'))) c.fail('"grab" names no grab');
        c.unique(buttons, c.oneOf(x, 'button', FIGHTER_BUTTONS));
        c.text(x, 'clip');
        const track = c.list(x, 'track');
        if (!isPath(track)) c.fail('"track" must be a list of [forward, up]');
        if (x.loop !== undefined)
          c.at('loop', () => {
            const l = c.object(x.loop);
            c.keys(l, ['from', 'to', 'gap']);
            const from = c.integer(l, 'from', 0, track.length - 1);
            c.integer(l, 'to', from + 1, track.length);
            c.integer(l, 'gap', 1);
          });
        if (x.stages !== undefined) checkStages(c, x, track.length);
        if (x.spawn !== undefined)
          c.at('spawn', () => {
            checkSpawn(c, c.object(x.spawn), projectiles, track.length - 1);
          });
      });
      if (buttons.size === 0) c.fail('"variants" must have at least one entry');
    });
  if (o.cancels !== undefined)
    c.each(o, 'cancels', (v) => {
      const x = c.object(v);
      c.keys(x, ['move', 'special', 'ticks']);
      if (!moves.has(c.text(x, 'move'))) c.fail('"move" names no move');
      if (!specials.has(c.text(x, 'special'))) c.fail('"special" names no special');
      c.integers(x, 'ticks', 2, 0, 0xffff);
      const pair = x.ticks as number[];
      if (pair[1]! < pair[0]!) c.fail('"ticks" must be [from, to]');
    });
  // Checked last: a special may name one that comes after it.
  for (const v of Array.isArray(o.specials) ? o.specials : []) {
    const { id, resets } = v as { id: string; resets?: unknown };
    if (resets === undefined) continue;
    if (!Array.isArray(resets) || resets.length === 0 || resets.some((r) => r === id || !specials.has(r as string)))
      c.fail(`"resets" of "${id}" must name other specials`);
  }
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
      ...(v.grabs ?? []).map((g): [string, Grab] => [`grab "${g.id}"`, g]),
      ...(v.grabs ?? []).flatMap((g) =>
        Object.entries(g.victims).flatMap(([slug, p]): [string, { clip: string }][] =>
          p.holder ? [[`grab "${g.id}" of ${slug}`, p.holder]] : [],
        ),
      ),
      ...(v.specials ?? []).flatMap((x) =>
        x.variants.map((w): [string, SpecialVariant] => [`special "${x.id}" ${w.button}`, w]),
      ),
    ];
    for (const [what, use] of uses) {
      const clip = clips.get(use.clip);
      if (!clip) fail(`${v.id}: ${what} names no clip of the sheet: "${use.clip}"`);
      if (clip!.frames.length === 0) fail(`${v.id}: ${what} has a clip without frames`);
      if (use.endFrame !== undefined && use.endFrame >= clip!.frames.length)
        fail(`${v.id}: ${what} ends at frame ${use.endFrame} of ${clip!.frames.length}`);
    }
    for (const [key, pose] of Object.entries(v.poses ?? {}))
      if (pose.frame >= (clips.get(pose.clip)?.frames.length ?? 0))
        fail(`${v.id}: pose "${key}" names no frame of the sheet`);
    const attacks = new Set(v.attacks.map((a) => a.box));
    for (const b of attacks)
      if (s.boxes?.[b]?.kind !== 'attack') fail(`${v.id}: box ${b} is no attack box of the sheet`);
    const shows: [string, string][] = [
      ...v.moves.map((m): [string, string] => [`move "${m.id}"`, m.clip]),
      ...(v.specials ?? []).flatMap((x) =>
        x.variants.map((w): [string, string] => [`special "${x.id}" ${w.button}`, w.clip]),
      ),
    ];
    for (const [what, clip] of shows)
      for (const frame of clips.get(clip)!.frames)
        for (const b of frame.boxes ?? [])
          if (s.boxes![b]!.kind === 'attack' && !attacks.has(b))
            fail(`${v.id}: ${what} shows attack box ${b}, which has no hit values`);
  }
  return { fighter: f, sheet: s };
}

/** Checks that a projectile of a fighter file and its sheet belong together. */
export function matchProjectile(kind: ProjectileKind, sheet: unknown): ArcadeSheet {
  const s = validateSheet(sheet);
  const fail = (what: string): never => {
    throw new Error(`projectile ${kind.id} with sheet ${s.slug}: ${what}`);
  };
  const clip = s.clips.find((c) => c.id === kind.clip);
  if (!clip || clip.frames.length === 0) fail(`no clip "${kind.clip}" with frames`);
  const attacks = new Set(kind.attacks.map((a) => a.box));
  for (const b of attacks) if (s.boxes?.[b]?.kind !== 'attack') fail(`box ${b} is no attack box of the sheet`);
  if (kind.end !== undefined && !s.clips.find((c) => c.id === kind.end)?.frames.length) fail(`no clip "${kind.end}" with frames`);
  for (const frame of clip!.frames)
    for (const b of frame.boxes ?? [])
      if (s.boxes![b]!.kind === 'attack' && !attacks.has(b)) fail(`attack box ${b} has no hit values`);
  return s;
}
