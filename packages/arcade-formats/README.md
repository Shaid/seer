# @seer-project/arcade-formats

Shared data formats for arcade games: TypeScript types and validators. No
dependencies, no `node:` imports, no game titles. Converters live in the game
repositories; this package only says what a file must look like.

> **Pre-1.0 — expect breaking changes.** Seer is at `0.x`, and under
> [semver](https://semver.org/#spec-item-4) that means no compatibility
> promise: a minor bump may rename exports or change signatures. Pin an exact
> version if you need reproducible builds, and read the
> [changelog](https://github.com/Shaid/seer/blob/main/CHANGELOG.md) before
> upgrading. Details:
> <https://seer.shaid.net/start-here/project-status/>.

| Schema           | Is                                                                    | Import     |
| ---------------- | --------------------------------------------------------------------- | ---------- |
| `arcade.sheet`   | one actor: atlas, palettes, cels, boxes, clips                        | `/sheet`   |
| `arcade.fighter` | what makes a sheet playable: named clips, movement, moves, hit values | `/fighter` |
| `arcade.tileset` | one indexed image of equal tiles, shared by stages                    | `/tileset` |
| `arcade.stage`   | layers, palettes, planes, camera, tile patches                        | `/stage`   |

A palette is a part of a sheet or a stage, not a file.

```ts
import { validateSheet } from '@seer-project/arcade-formats/sheet';

const sheet = validateSheet(JSON.parse(text)); // throws "arcade.sheet.clips[3].frames[0]: ..."
```

`validateArcadeFile` picks the validator by `schema`, for tests that walk an
asset tree.

## Rules

- **Version.** Another major `version` is refused. `minor` only adds optional
  fields: a newer minor loads and its unknown fields are ignored; in a file of
  a known minor an unknown field is an error, so a typo does not pass.
- **Coordinates.** Source pixels from the actor's origin, x right, **y down**,
  as the art stands in the atlas. Turning an actor negates x of everything.
- **Hold has one spelling:** `hold: true` on a frame. `ticks` still carries the
  source's own count. `end: { kind: 'hold' }` says that a finished clip keeps
  its last picture.
- **Paths** are relative to the file they stand in. Absolute paths, URLs and
  temporary folders are refused.
- **`ext` and `raw`** hold what only one title understands. Their types have no
  readable member. Converters and the title's own code use
  `@seer-project/arcade-formats/title` (`sealExt`, `openExt`, `sealRaw`,
  `openRaw`); shared packages must not import it.
- **A field becomes shared** when two hardware families have it with the same
  meaning and shared code reads it. One title's quirk stays in `ext`.

## Fighters

`matchFighter(fighter, sheet)` validates both files and checks that they fit:
clips, end frames, and hit values for every attack box a move shows. Speeds are
`forward` and `up`, so nothing depends on the way the art faces; `subpixels`
gives their unit. Hit boxes stay in the sheet; `attacks` adds damage, strength
and hit group per attack box. A game with several rule versions of one
character has several `versions`; the first is the default.

## Adding to a finished sheet

Boxes and clip names usually come later than pictures. A sheet without `boxes`
means "not decoded".

```ts
import { addBoxes, nameClips } from '@seer-project/arcade-formats';

const withBoxes = addBoxes(sheet, boxes, (clip, frame) => indicesOf(clip.id, frame));
const named = nameClips(withBoxes, { 'a-c00-e00': { name: 'stand', confidence: 'probable' } });
```

Both return a new, validated sheet and leave everything else as it was.
`addBoxes` appends, so hurt boxes today and push boxes later is two calls.
