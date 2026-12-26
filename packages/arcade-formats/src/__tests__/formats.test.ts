import { describe, expect, it } from 'vitest';
import {
  FORMAT_MINOR,
  addBoxes,
  decodePixel,
  nameClips,
  packCell,
  penColour,
  unpackCell,
  matchFighter,
  matchProjectile,
  validateArcadeFile,
  validateFighter,
  validateSheet,
  validateStage,
  validateTileset,
} from '../index.js';
import type { Box } from '../index.js';
import { openExt, openRaw, sealExt, sealRaw } from '../title.js';
import { fighter, sheet, stage, tileset } from './samples.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
type Break = [what: string, change: (o: Loose) => void, message: RegExp];

const FIGHTER: Break[] = [
  ['unknown major version', (o) => (o.version = 2), /unknown major version 2/],
  ['no sheet', (o) => delete o.sheet, /"sheet" must be a relative path/],
  ['no speed unit', (o) => delete o.subpixels, /"subpixels" must be a whole number/],
  ['no versions', (o) => (o.versions = []), /at least one entry/],
  ['no strengths', (o) => (o.rules.strengths = []), /"strengths" must have at least one entry/],
  ['two versions with one id', (o) => o.versions.push(o.versions[0]), /duplicate id "v1"/],
  ['no idle clip', (o) => (o.versions[0].clips[0].name = 'walk'), /must name an "idle" clip/],
  [
    'speed with a fraction',
    (o) => (o.versions[0].walk.back.forward = 1.5),
    /walk\.back: "forward" must be a whole number/,
  ],
  [
    'jump that does not fall',
    (o) => (o.versions[0].jump.back.acceleration.up = 64),
    /jump\.back: a jump must rise/,
  ],
  [
    'unknown button',
    (o) => (o.versions[0].moves[0].command.button = 'a'),
    /moves\[0\]\.command: "button" must be one of lp/,
  ],
  [
    'backward distance',
    (o) => (o.versions[0].moves[0].command.distance = [20, 10]),
    /"distance" must be/,
  ],
  [
    'jump condition on the ground',
    (o) => (o.versions[0].moves[0].command.jump = 'moving'),
    /"jump" on a move of the ground/,
  ],
  [
    'strength without a row',
    (o) => (o.versions[0].attacks[0].strength = 2),
    /attacks\[0\]: "strength" must be 0\.\.1/,
  ],
  [
    'misspelled field',
    (o) => (o.versions[0].attacks[0].dmg = 1),
    /attacks\[0\]: unknown field "dmg"/,
  ],
];

const SHEET: Break[] = [
  ['unknown major version', (o) => (o.version = 2), /unknown major version 2/],
  ['version as text', (o) => (o.version = '1'), /unknown major version "1"/],
  ['other schema', (o) => (o.schema = 'arcade.sheets'), /"schema" must be "arcade.sheet"/],
  [
    'misspelled field',
    (o) => (o.clips[0].frames[0].boxs = [0]),
    /clips\[0\]\.frames\[0\]: unknown field "boxs"/,
  ],
  ['missing game', (o) => delete o.game, /"game" must be non-empty text/],
  ['confidence outside the list', (o) => (o.confidence = 'sure'), /"confidence" must be one of/],
  ['no tick rate', (o) => delete o.tick, /arcade\.sheet\.tick: must be an object/],
  ['tick rate 0', (o) => (o.tick.hz = 0), /"hz" must be above 0/],
  [
    'absolute image path',
    (o) => (o.atlas.image = '/home/me/atlas.png'),
    /atlas: "image" must be a relative path/,
  ],
  [
    'web image path',
    (o) => (o.atlas.image = 'https://example.org/a.png'),
    /must be a relative path/,
  ],
  [
    'tmp source path',
    (o) => (o.provenance.sources = ['tmp/x.json']),
    /provenance\.sources\[0\].*relative path/,
  ],
  [
    'indexed image without encoding',
    (o) => delete o.atlas.encoding,
    /"indexed" and "encoding" go together/,
  ],
  [
    'image palette that does not exist',
    (o) => (o.atlas.imagePalette = 'p9'),
    /imagePalette" names no palette/,
  ],
  ['no palettes', (o) => (o.palettes = []), /at least one entry/],
  [
    'palette line too short',
    (o) => (o.palettes[1].lines[0] = [[0, 0, 0]]),
    /palettes\[1\]\.lines\[0\]: a colour line must be null or 2 colours/,
  ],
  ['colour above 255', (o) => (o.palettes[1].lines[0][0] = [256, 0, 0]), /0-255/],
  [
    'fallback to an empty line',
    (o) => (o.palettes[0].fallbackLine = 1),
    /names a line without colours/,
  ],
  [
    'pens unlike the image',
    (o) => (o.atlas.encoding.pens = 4),
    /"pens" is 2 but the image encoding has 4/,
  ],
  [
    'cel outside the atlas',
    (o) => (o.cels[1].x = 60),
    /cels\[1\]: rectangle 60,0 16x32 leaves the 64x32 atlas/,
  ],
  [
    'cel with a palette line that does not exist',
    (o) => (o.cels[1].lines = [2]),
    /cels\[1\]: "lines"\[0\] must be a whole number 0\.\.1/,
  ],
  [
    'frame with a cel that does not exist',
    (o) => (o.clips[0].frames[1].cel = 2),
    /clips\[0\]\.frames\[1\]: "cel" must be 0\.\.1, got 2/,
  ],
  ['fractional ticks', (o) => (o.clips[0].frames[1].ticks = 1.5), /"ticks" must be a whole number/],
  [
    '0 ticks without hold',
    (o) => delete o.clips[1].frames[1].hold,
    /"ticks" is 0 on a frame without "hold"/,
  ],
  [
    'second spelling of hold',
    (o) => (o.clips[0].frames[1].ticks = 'hold'),
    /"ticks" must be a whole number/,
  ],
  [
    'box index out of range',
    (o) => (o.clips[0].frames[0].boxes = [2]),
    /"boxes"\[0\] must be a whole number 0\.\.1/,
  ],
  ['box indices without a table', (o) => delete o.boxes, /"boxes"\[0\]/],
  ['unknown box kind', (o) => (o.boxes[0].kind = 'body'), /boxes\[0\]: "kind" must be one of hurt/],
  ['negative box size', (o) => (o.boxes[0].w = -1), /"w" must be 0/],
  ['half a depth axis', (o) => delete o.boxes[1].d, /"z" and "d" go together/],
  ['duplicate clip id', (o) => (o.clips[1].id = 'c0'), /clips\[1\]: duplicate id "c0"/],
  [
    'name without confidence',
    (o) => delete o.clips[0].nameConfidence,
    /"name" needs "nameConfidence"/,
  ],
  ['loop past the end', (o) => (o.clips[0].end.to = 2), /clips\[0\]\.end: "to" must be 0\.\.1/],
  ['next clip that does not exist', (o) => (o.clips[1].end.clip = 'c7'), /names no clip: "c7"/],
  [
    'event outside the closed list',
    (o) => (o.clips[1].frames[0].events[0].kind = 'teleport'),
    /events\[0\]: "kind" must be one of/,
  ],
  ['raw that is not hex', (o) => (o.clips[0].raw = 'xyz'), /"raw" must be lower-case hex/],
  ['ext that is not an object', (o) => (o.ext = 'note'), /arcade\.sheet\.ext: must be an object/],
];

const STAGE: Break[] = [
  ['unknown major version', (o) => (o.version = 0), /unknown major version 0/],
  ['unknown field', (o) => (o.parallax = 1), /unknown field "parallax"/],
  [
    'layer kind that is not defined',
    (o) => (o.layers[0].kind = 'floor-rows'),
    /layers\[0\]: "kind" must be one of grid, image/,
  ],
  ['tileset that does not exist', (o) => (o.layers[1].tileset = 'x'), /names no tileset: "x"/],
  [
    'grid with a cell missing',
    (o) => o.layers[1].codes.pop(),
    /"codes" must have 4 entries, got 3/,
  ],
  [
    'palette line that does not exist',
    (o) => (o.layers[1].attrs[1] = 2),
    /"attrs"\[1\] names a palette line above 1/,
  ],
  [
    'attribute with unknown bits',
    (o) => (o.layers[1].attrs[1] = 0x4000),
    /"attrs"\[1\] must be a whole number/,
  ],
  [
    'layer without a scroll rule',
    (o) => delete o.layers[0].scroll,
    /layers\[0\]\.scroll: must be an object/,
  ],
  [
    'plane on no layer',
    (o) => (o.planes.collision.layer = 'x'),
    /planes\.collision: "layer" names no layer/,
  ],
  [
    'plane with the wrong size',
    (o) => (o.planes.collision.cols = 3),
    /"values" must have 6 entries, got 4/,
  ],
  ['camera on no layer', (o) => (o.camera.layer = 'x'), /camera: "layer" names no layer/],
  ['clamp upside down', (o) => (o.camera.clamp.minX = 5), /a minimum is above its maximum/],
  ['floor upside down', (o) => (o.floor.near = 10), /"near" is above "far"/],
  [
    'patch outside the grid',
    (o) => (o.patches[0].steps[0].cells[0].col = 2),
    /patches\[0\]\.steps\[0\]\.cells\[0\]: "col" must be 0\.\.1/,
  ],
  ['patch on a picture', (o) => (o.patches[0].layer = 'sky'), /must be a grid layer/],
];

const TILESET: Break[] = [
  ['too many tiles', (o) => (o.count = 3), /do not fit/],
  ['duplicate code', (o) => (o.codes[1] = 5), /duplicate/],
  ['code list too short', (o) => o.codes.pop(), /must have 2 entries/],
  [
    'transparent pen outside the line',
    (o) => (o.encoding.transparent = 2),
    /"transparent" must be 0\.\.1/,
  ],
];

for (const [name, make, validate, breaks] of [
  ['sheet', sheet, validateSheet, SHEET],
  ['stage', stage, validateStage, STAGE],
  ['tileset', tileset, validateTileset, TILESET],
  ['fighter', fighter, validateFighter, FIGHTER],
] as [string, () => object, (v: unknown) => unknown, Break[]][])
  describe(`arcade.${name}`, () => {
    it('accepts a valid file, unchanged, also after JSON', () => {
      const file = make();
      expect(validate(file)).toBe(file);
      expect(validateArcadeFile(JSON.parse(JSON.stringify(file)))).toEqual(make());
    });
    it.each(breaks)('refuses: %s', (_, change, message) => {
      const file = make();
      change(file);
      expect(() => validate(file)).toThrow(message);
    });
    it('ignores unknown fields only in a newer minor version', () => {
      const file = { ...make(), later: 1 };
      expect(() => validate(file)).toThrow(/unknown field "later"/);
      expect(() => validate({ ...file, minor: FORMAT_MINOR })).toThrow(/unknown field "later"/);
      expect(() => validate({ ...file, minor: FORMAT_MINOR + 1 })).not.toThrow();
    });
    it('refuses things that are not a file', () => {
      for (const v of [null, undefined, [], 'x', 1, {}]) expect(() => validate(v)).toThrow();
    });
  });

describe('a jump that moves by whole pixels', () => {
  const withFlag = (value: unknown): unknown => {
    const file = JSON.parse(JSON.stringify(fighter()));
    file.versions[0].jump.neutral.wholePixels = value;
    return file;
  };
  it('is allowed, and nothing else in that place', () => {
    expect(() => validateFighter(withFlag(true))).not.toThrow();
    expect(() => validateFighter(withFlag(false))).toThrow(/wholePixels/);
  });
});

describe('a fighter and its sheet', () => {
  it('fit together', () => {
    expect(() => matchFighter(fighter(), sheet())).not.toThrow();
  });
  it.each<Break>([
    ['clip that does not exist', (o) => (o.versions[0].clips[0].clip = 'c9'), /no clip .* "c9"/],
    ['clip without frames', (o) => (o.versions[0].clips[0].clip = 'c2'), /without frames/],
    ['end frame past the clip', (o) => (o.versions[0].moves[0].endFrame = 2), /frame 2 of 2/],
    ['hit values on a hurt box', (o) => (o.versions[0].attacks[0].box = 0), /box 0 is no attack/],
    ['attack box without values', (o) => (o.versions[0].attacks = []), /shows attack box 1/],
    ['other actor', (o) => (o.slug = 'rival'), /different actors/],
  ])('refuses: %s', (_, change, message) => {
    const f = fighter();
    change(f);
    expect(() => validateFighter(f)).not.toThrow();
    expect(() => matchFighter(f, sheet())).toThrow(message);
  });
});

describe('title-only data', () => {
  it('has no member that shared code could read (type check)', () => {
    const s = sheet();
    s.ext = sealExt({ sample: { weapon: 3 } });
    s.clips[0]!.raw = sealRaw('00ff');
    // @ts-expect-error `ext` is sealed
    void s.ext.sample;
    // @ts-expect-error `raw` is not text for shared code
    void s.clips[0]!.raw.slice;
    // @ts-expect-error and it cannot be assigned from plain data
    s.clips[0]!.raw = '00';
    s.clips[0]!.raw = sealRaw('00ff');
    expect(openExt<{ weapon: number }>(validateSheet(s), 'sample')?.weapon).toBe(3);
    expect(openExt(s, 'other')).toBeUndefined();
    expect(openRaw(s.clips[0]!)).toBe('00ff');
    expect(() => sealRaw('0')).toThrow();
  });
});

describe('adding findings to a finished sheet', () => {
  const bare = () => {
    const s = sheet();
    delete s.boxes;
    for (const c of s.clips) for (const f of c.frames) delete f.boxes;
    return s;
  };
  const push: Box = { kind: 'push', x: -6, y: -28, w: 12, h: 28 };

  it('adds boxes in steps and changes nothing else', () => {
    const before = bare();
    const once = addBoxes(before, [push], (clip) => (clip.id === 'c0' ? [0] : undefined));
    const twice = addBoxes(once, [{ ...push, kind: 'hurt' }], (clip, i) =>
      clip.id === 'c0' && i === 0 ? [0] : undefined,
    );
    expect(twice.clips[0]!.frames.map((f) => f.boxes)).toEqual([[0, 1], [0]]);
    expect(before).toEqual(bare());
    const { boxes, ...rest } = twice;
    expect(boxes).toHaveLength(2);
    for (const c of rest.clips) for (const f of c.frames) delete f.boxes;
    expect(rest).toEqual(bare());
  });
  it('names clips and refuses an id that is not there', () => {
    const s = nameClips(bare(), { c1: { name: 'jab', confidence: 'hypothesis' } });
    expect(s.clips[1]!.name).toBe('jab');
    expect(() => nameClips(s, { c9: { name: 'x', confidence: 'unknown' } })).toThrow(
      /no clip "c9"/,
    );
  });
});

describe('colours and cells', () => {
  it('decodes the two pixel encodings in use', () => {
    const dense = { base: 1, pens: 15, transparent: null };
    expect([0, 1, 15, 16].map((v) => decodePixel(v, dense))).toEqual([-1, 0, 14, 15]);
    const wide = { base: 0, pens: 64, transparent: 0 };
    expect([0, 1, 63, 64, 65].map((v) => decodePixel(v, wide))).toEqual([-1, 1, 63, -1, 65]);
  });
  it('uses the fallback line only where the source has none', () => {
    const [p1, p2] = sheet().palettes;
    expect(penColour(p1!, 1, 1)).toEqual([255, 0, 0]);
    expect(penColour(p2!, 1, 1)).toEqual([255, 0, 0]);
    expect(penColour({ ...p1!, fallbackLine: undefined }, 1, 1)).toBeNull();
  });
  it('packs cells', () => {
    for (const cell of [
      { line: 0, flipX: true, flipY: false },
      { line: 4095, flipX: false, flipY: true },
    ])
      expect(unpackCell(packCell(cell.line, cell.flipX, cell.flipY))).toEqual(cell);
  });
});

/** A fighter with everything minor 2 and 3 added, and the sheet of his projectile. */
function thrower(): { file: Loose; shot: Loose } {
  const file = JSON.parse(JSON.stringify(fighter()));
  file.minor = 3;
  const v = file.versions[0];
  v.attacks[0].knockdown = true;
  v.attacks[0].chip = true;
  v.moves[0].again = 3;
  const spawn = { tick: 1, projectile: 'ball', forward: 2560, up: 2560, velocity: { forward: 768, up: 0 } };
  v.projectiles = [{ id: 'ball', sheet: 'ball.json', clip: 'c1', attacks: [{ box: 1, damage: 5, strength: 0, hitGroup: 1 }], hits: 1 }];
  v.moves[0].launch = { limit: 3, spawns: [spawn, { ...spawn, life: 2, velocity: { forward: 0, up: 0 }, path: [[0, 0], [256, 256]] }] };
  v.specials = [
    {
      id: 'ball',
      command: { kind: 'sequence', steps: ['down', 'down-forward', 'forward'], windows: [8, 9], margins: [0, 2] },
      noProjectile: true,
      confidence: 'confirmed',
      variants: [{ button: 'lp', clip: 'c1', track: [[0, 0], [256, 0], [512, 0]], loop: { from: 1, to: 2, gap: 4 }, spawn }],
    },
    {
      id: 'dash',
      command: { kind: 'charge', hold: 'back', holdTicks: 60, windows: [8], to: 'forward', exact: false, atRelease: true, buttonTicks: 0, decayTicks: 2, releaseCounts: true },
      confidence: 'probable',
      variants: [{ button: 'lk', clip: 'c0', track: [[0, 0]] }],
    },
    { id: 'kicks', command: { kind: 'mash', presses: 5, gaps: [15, 10] }, confidence: 'hypothesis', variants: [{ button: 'mk', clip: 'c0', track: [[0, 0]] }] },
    { id: 'spin', command: { kind: 'together', buttons: ['lp', 'mp'] }, confidence: 'confirmed', variants: [{ button: 'hp', clip: 'c0', track: [[0, 0]] }] },
  ];
  v.cancels = [{ move: 'stand-lp', special: 'ball', ticks: [1, 5] }];
  return { file, shot: sheet() };
}

describe('special moves and projectiles', () => {
  it('are accepted and fit their sheets', () => {
    const { file, shot } = thrower();
    expect(() => matchFighter(file, sheet())).not.toThrow();
    expect(() => matchProjectile(file.versions[0].projectiles[0], shot)).not.toThrow();
  });
  it('leave files of minor 0 and 1 as they were', () => {
    for (const minor of [undefined, 1]) {
      const file = { ...fighter(), ...(minor === undefined ? {} : { minor }) };
      expect(() => matchFighter(file, sheet())).not.toThrow();
    }
  });
  const v = (f: Loose): Loose => f.versions[0];
  it.each<[string, (f: Loose) => void, RegExp]>([
    ['unknown projectile', (f) => (v(f).specials[0].variants[0].spawn.projectile = 'bolt'), /no projectile "bolt"/],
    ['spawn after the track', (f) => (v(f).specials[0].variants[0].spawn.tick = 3), /tick/],
    ['path shorter than life', (f) => (v(f).moves[0].launch.spawns[1].life = 3), /path/],
    ['launch without spawns', (f) => (v(f).moves[0].launch.spawns = []), /spawns/],
    ['launch without a limit', (f) => delete v(f).moves[0].launch.limit, /limit/],
    ['loop past the track', (f) => (v(f).specials[0].variants[0].loop.to = 4), /to/],
    ['two variants of one button', (f) => v(f).specials[0].variants.push(v(f).specials[0].variants[0]), /lp/],
    ['unknown command', (f) => (v(f).specials[0].command.kind = 'shake'), /kind/],
    ['cancel of an unknown move', (f) => (v(f).cancels[0].move = 'x'), /names no move/],
    ['cancel ending before it begins', (f) => (v(f).cancels[0].ticks = [5, 1]), /ticks/],
    ['one button held "together"', (f) => (v(f).specials[3].command.buttons = ['lp']), /two buttons/],
    ['misspelt field', (f) => (v(f).moves[0].launche = 1), /unknown field "launche"/],
  ])('refuses: %s', (_, change, message) => {
    const { file } = thrower();
    change(file);
    expect(() => validateFighter(file)).toThrow(message);
  });
  it('takes the end clip of a projectile and the command rules of minor 4, and checks them', () => {
    const { file, shot } = thrower();
    const newer = (change: (command: Record<string, unknown>) => void): unknown => {
      const copy = structuredClone(file);
      copy.minor = FORMAT_MINOR;
      change(copy.versions[0].specials[0].command);
      return copy;
    };
    const kind = file.versions[0].projectiles[0];
    expect(() => matchProjectile({ ...kind, end: kind.clip }, shot)).not.toThrow();
    expect(() => matchProjectile({ ...kind, end: 'c9' }, shot)).toThrow(/no clip "c9"/);
    const sequence = { kind: 'sequence', steps: ['down', 'up-forward'], windows: [10], margins: [0, 2] };
    expect(() => validateFighter(newer((c) => Object.assign(c, sequence, { keepsLate: true, restarts: true, lastAtOnce: true })))).not.toThrow();
    expect(() => validateFighter(newer((c) => Object.assign(c, sequence, { restarts: 1 })))).toThrow(/"restarts" must be true or false/);
  });

  it('refuses a special that names no clip, and a projectile that does not fit its sheet', () => {
    const { file, shot } = thrower();
    v(file).specials[0].variants[0].clip = 'c9';
    expect(() => matchFighter(file, sheet())).toThrow(/no clip .* "c9"/);
    const kind = thrower().file.versions[0].projectiles[0];
    expect(() => matchProjectile({ ...kind, clip: 'c9' }, shot)).toThrow(/no clip "c9"/);
    expect(() => matchProjectile({ ...kind, attacks: [] }, shot)).toThrow(/no hit values/);
    expect(() => matchProjectile({ ...kind, attacks: [{ ...kind.attacks[0], box: 0 }] }, shot)).toThrow(/no attack box/);
  });
});

describe('grabs, poses and counted stages (minor 5)', () => {
  function grabber(): Loose {
    const { file } = thrower();
    file.minor = FORMAT_MINOR;
    const v = file.versions[0];
    v.poses = { 'held.0': { clip: 'c0', frame: 0 } };
    v.grabs = [{
      id: 'toss',
      commands: [{ button: 'hp', direction: 'forward' }],
      range: { x: -48, y: -69, w: 48, h: 32 },
      clip: 'c1',
      track: [[0, 0, 0], [0, 0, 1]],
      victims: {
        demo: { poses: ['held.0'], ticks: [[256, 0, 0, 0], [512, 256, 1, 0]], hits: [[1, 20]], down: true, free: 1 },
      },
    }];
    v.specials[0].variants[0].grab = 'toss';
    v.specials[1].variants[0].track = [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]];
    v.specials[1].variants[0].stages = { buttons: ['lp', 'mp'], gap: 12, from: 0, closing: 5, ends: [{ tick: 1, presses: 3, again: [3, 4] }, { tick: 3, presses: 4, again: [4, 5] }] };
    return file;
  }
  it('are accepted and fit the sheet', () => {
    expect(() => matchFighter(grabber(), sheet())).not.toThrow();
  });
  const v = (f: Loose): Loose => f.versions[0];
  it.each<[string, (f: Loose) => void, RegExp]>([
    ['a command throw of an unknown grab', (f) => (v(f).specials[0].variants[0].grab = 'x'), /names no grab/],
    ['a pose index outside the list', (f) => (v(f).grabs[0].victims.demo.ticks[0][3] = 1), /pose/],
    ['a hit after the path', (f) => (v(f).grabs[0].victims.demo.hits = [[2, 1]]), /hits/],
    ['a track without the turned value', (f) => (v(f).grabs[0].track = [[0, 0]]), /turned/],
    ['a holder part without a path', (f) => (v(f).grabs[0].victims.demo.holder = { clip: 'c1', track: [] }), /track/],
    ['two grabs of one id', (f) => v(f).grabs.push(v(f).grabs[0]), /toss/],
    ['stages without a closing part', (f) => (v(f).specials[1].variants[0].stages.closing = 6), /closing/],
    ['a repeat that runs backwards', (f) => (v(f).specials[1].variants[0].stages.ends[1].again = [5, 4]), /again/],
    ['a misspelt field', (f) => (v(f).grabs[0].victim = {}), /unknown field "victim"/],
  ])('refuses: %s', (_, change, message) => {
    const file = grabber();
    file.minor = 5;
    change(file);
    expect(() => validateFighter(file)).toThrow(message);
  });
  it('refuses a grab without its clip and a pose without its frame', () => {
    const file = grabber();
    v(file).grabs[0].victims.demo.holder = { clip: 'c9', track: [[0, 0, 0]] };
    expect(() => matchFighter(file, sheet())).toThrow(/no clip .* "c9"/);
    delete v(file).grabs[0].victims.demo.holder;
    v(file).grabs[0].clip = 'c9';
    expect(() => matchFighter(file, sheet())).toThrow(/no clip .* "c9"/);
    const other = grabber();
    v(other).poses['held.0'].frame = 99;
    expect(() => matchFighter(other, sheet())).toThrow(/names no frame/);
  });
});

describe('circle and charge-sequence commands, supers and the meter (minor 6)', () => {
  function metered(): Loose {
    const { file } = thrower();
    file.minor = FORMAT_MINOR;
    const v = file.versions[0];
    v.meter = 48;
    v.specials[0].command = { kind: 'circle', turns: 1, windows: [9, 10], within: [13, 10] };
    v.specials[0].super = true;
    v.specials[0].variants[0].gains = [[0, 6]];
    v.specials[1].command = { kind: 'charge-sequence', hold: 'back', holdTicks: 40, steps: ['forward', 'back', 'forward'], windows: [8], lastTicks: 14, margins: [1, 1], keepsLate: true };
    return file;
  }
  const v = (f: Loose): Loose => f.versions[0];
  it('are accepted and fit the sheet', () => {
    expect(() => matchFighter(metered(), sheet())).not.toThrow();
  });
  it.each<[string, (f: Loose) => void, RegExp]>([
    ['a circle of no turn', (f) => (v(f).specials[0].command.turns = 0), /turns/],
    ['a charge sequence without steps', (f) => (v(f).specials[1].command.steps = []), /steps/],
    ['a gain after the track', (f) => (v(f).specials[0].variants[0].gains = [[999, 1]]), /gains/],
    ['a meter of no size', (f) => (v(f).meter = 0), /meter/],
    ['a super that is false', (f) => (v(f).specials[0].super = false), /super/],
    ['a late margin below none', (f) => (v(f).specials[1].command = {
      kind: 'charge', hold: 'down', holdTicks: 40, windows: [8], to: 'up', exact: false, atRelease: true,
      buttonTicks: 0, decayTicks: 0, releaseCounts: true, lastTicks: 12, margins: [0, 1], lateMargin: -1,
    }), /lateMargin/],
  ])('refuses: %s', (_, change, message) => {
    const file = metered();
    change(file);
    expect(() => validateFighter(file)).toThrow(message);
  });
});

describe('grabs in reach only and while running (minor 8)', () => {
  function reaching(): Loose {
    const { file } = thrower();
    file.minor = FORMAT_MINOR;
    const v = file.versions[0];
    v.grabs = [{ id: 'toss', commands: [], range: { x: -48, y: -69, w: 48, h: 32 }, clip: 'c1', track: [[0, 0, 0]], victims: {} }];
    v.specials[0].command = { kind: 'sequence', steps: ['forward', 'down', 'back'], windows: [8], margins: [0, 2], holdsLast: true };
    v.specials[0].variants[0] = { ...v.specials[0].variants[0], track: [[0, 0], [1, 0], [2, 0]], grab: 'toss', reachOnly: true, runGrab: { grab: 'toss', from: 1, to: 2 } };
    return file;
  }
  const variant = (f: Loose): Loose => f.versions[0].specials[0].variants[0];
  it('are accepted and fit the sheet', () => {
    expect(() => matchFighter(reaching(), sheet())).not.toThrow();
  });
  it.each<[string, (f: Loose) => void, RegExp]>([
    ['reach only without a grab', (f) => delete variant(f).grab, /"reachOnly" needs "grab"/],
    ['reach only that is no flag', (f) => (variant(f).reachOnly = 1), /"reachOnly" must be true or false/],
    ['a running grab of an unknown grab', (f) => (variant(f).runGrab.grab = 'x'), /"runGrab" names no grab/],
    ['a running grab past the track', (f) => (variant(f).runGrab.to = 3), /ticks of the track/],
    ['a running grab that runs backwards', (f) => (variant(f).runGrab.from = 3), /ticks of the track/],
    ['a misspelt tick', (f) => (variant(f).runGrab.until = 2), /unknown field "until"/],
    ['a last direction held that is not true', (f) => (f.versions[0].specials[0].command.holdsLast = 1), /"holdsLast" must be true or false/],
  ])('refuses: %s', (_, change, message) => {
    const file = reaching();
    change(file);
    expect(() => validateFighter(file)).toThrow(message);
  });
});

describe('arrival buttons, a charge without a direction, and up (minor 9)', () => {
  function commanded(): Loose {
    const { file } = thrower();
    file.minor = FORMAT_MINOR;
    const v = file.versions[0];
    v.specials[0].command = { kind: 'sequence', steps: ['down', 'up'], windows: [8], margins: [0, 0], arrival: { buttons: ['lk', 'mk'], starts: 'mp' } };
    v.specials[1].command = { kind: 'charge-sequence', hold: 'down', holdUnless: 'forward', holdTicks: 60, steps: ['forward', 'back', 'up'], windows: [8], lastTicks: 10, margins: [0, 0], advances: true };
    return file;
  }
  const command = (f: Loose, n: number): Loose => f.versions[0].specials[n].command;
  it('are accepted and fit the sheet', () => {
    expect(() => matchFighter(commanded(), sheet())).not.toThrow();
  });
  it.each<[string, (f: Loose) => void, RegExp]>([
    ['an arrival without buttons', (f) => (command(f, 0).arrival.buttons = []), /"buttons" must be buttons/],
    ['an arrival of an unknown button', (f) => (command(f, 0).arrival.buttons = ['xp']), /"buttons" must be buttons/],
    ['an arrival that starts nothing known', (f) => (command(f, 0).arrival.starts = 'xp'), /starts/],
    ['a misspelt arrival', (f) => (command(f, 0).arrival.start = 'lp'), /unknown field "start"/],
    ['a charge without another direction', (f) => (command(f, 1).holdUnless = 'back'), /holdUnless/],
    ['a reset of an unknown special', (f) => (f.versions[0].specials[0].resets = ['x']), /must name other specials/],
    ['a reset of itself', (f) => (f.versions[0].specials[0].resets = [f.versions[0].specials[0].id]), /must name other specials/],
    ['a command that runs on, not as a flag', (f) => (command(f, 1).runsOn = 1), /"runsOn" must be true or false/],
  ])('refuses: %s', (_, change, message) => {
    const file = commanded();
    change(file);
    expect(() => validateFighter(file)).toThrow(message);
  });
});
