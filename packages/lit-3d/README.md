# @seer-project/lit-3d

Real-time ray-traced lighting for low-poly game models, in plain WebGL2: soft sun shadows, contact
shading, sky and bounce light, glow, a floor to stand on, and a panel to adjust it all.

> **Pre-1.0: expect breaking changes.** Seer is at `0.x`, and under
> [semver](https://semver.org/#spec-item-4) that means no compatibility promise. Read the
> [changelog](https://github.com/Shaid/seer/blob/main/CHANGELOG.md) before upgrading.

## Which renderer to use

`@seer-project/engine-3d` has three ways to draw a model already. All of them, and this, fit the same
slot: the viewport's `RenderPath`.

| | Shadows | Textures | Moving picture | Use it for |
|---|---|---|---|---|
| `engine-3d` flat | Shadow map | Yes | Yes | Everything, by default |
| `engine-3d` cinematic | Shadow map, with bloom, ambient occlusion and depth of field | Yes | Yes | Textured models |
| `engine-3d` photo mode | Path traced | Yes | No: the picture builds up while the camera rests | Stills |
| `lit-3d` | Ray traced, exact to the edge at any size | **No** | Yes | Flat-coloured polygon models |

It does not support textures. It is not an `engine-3d` tier for that reason, and because its core needs no
three.js.


## Smoke, flame and sparks

`MeshView.particles` (or `LitSubject.effects`) takes soft particles, `PARTICLE_FLOATS` numbers each: balls, or streaks with a
tail, laid over the lit picture before its glow. They are hidden by the model gradually, so they do not cut into it; smoke
takes the sun, the model's shadow and the lights; what glows feeds the glow. `Effects` makes them from what a host says is
happening: `burn` for engines, `burst`, `smoke` and `kick`. It has no clock and no chance of its own, so a recording is the same
each time. Particles cast no shadows and are not mirrored in water. `LitSubject.daylight` dims the sun and sky.

## In a mesh viewer

```ts
import { createMeshSession } from '@seer-project/engine-3d';
import { LitMode } from '@seer-project/lit-3d/three';

const session = createMeshSession(container);
const lit = new LitMode(session, lightingButton); // the button opens and closes the panel
page.append(lit.element);                         // holds the viewport and the panel

session.setModel(model);
if (lit.start({ object: model.object })) lit.frame();
else console.warn(lit.problem);                   // no float render targets, say
lit.stop();                                       // back to engine-3d's own drawing
```

`LitMode` leaves the layout to the page: `.model-view` holds `.model-stage` (the viewport) and `.lit-panel`,
and gets the class `narrow` below 720 px. `LitPath` is the render path alone, without a panel.

It draws only when the picture would change: while the camera moves, at a quality the machine keeps up with,
then once more, better, at rest. For a subject with parts that move, give `moving`: while it returns true, the
model is read again for every picture. A scene (one with its own sky and sea) keeps the scale it had at first.

### What stands still

In a moving scene, mark what does not move, such as pieces of ground with the trees on them: give the node `userData.still`, any
value. It and all in it are read once, and again only when the node is moved or the value changes, so a picture costs only what
does move. New pieces are built over a few pictures and shown together. Without three.js: `buildStill`, `joinStill`, and
the `base` option of `buildLitMesh`.

### Water

The water floor, and a scene's sea, have waves and mirror the model in its own colours. The waves are a sum of 14 travelling
sine waves that tilt the surface's normal; the surface itself stays flat. They stand still unless the subject has
`time` (seconds), so that an idle picture still costs nothing. The panel's Waves and Reflections turn both down to none.

### Retro pictures

`retro: RETRO_LINES` in `LitMode.start`'s subject (`MeshView.retro` in the core) draws at an old machine's resolution, 200 lines
unless told otherwise, with all of the light and at the best quality, and shows it as square pixels. The panel then
has an Edges setting: smooth (four samples a pixel) or hard (one).

### Without a viewer

`MeshRenderer` and `buildLitMesh` in the main entry draw onto a WebGL2 canvas of your own. `MeshView.picture` puts a picture
(RGBA, any size, its pixels kept square and sharp) behind the model in place of the backdrop. `MeshInput.unseen` marks
triangles that are not drawn but still cast shadows, for games that leave out faces turned away.

## What a model file can say

| In the file | Effect |
|---|---|
| `_LAYER`, a scalar vertex attribute | Which of two faces in one plane is on top (higher wins). Without it, the smaller |
| `material.doubleSided` false | The back is not drawn. It still casts a shadow |
| `emissiveFactor` | The face gives off that colour, and glows |
| Normals | Used if they lean 2° to 50° from the face, otherwise the face is flat |
| Lines, points | Drawn unlit in their own colour, hidden by what is in front |
| Root extras `seaLevel`, `skyColour`, `seaColour` | A whole scene with its own sky and sea |
| Root extra `radius` | In a scene with parts marked `still`, the size to take it for. Waves and contact shading follow from it. Without it, the size at first |
| Node extras `billboard: "y"` | Turns to the camera where it is seen, and to the sun where it casts its shadow |

Base colours are read as linear, as glTF says. For files that hold something else, pass a `PaintRule` with the
subject.

## Without three.js

The main entry has no dependencies. `MeshRenderer` draws a `LitMesh` (made by `buildLitMesh` from loose
triangles) into any WebGL2 context, for a camera given as plain numbers.

A renderer with its own way of finding what is visible can subclass `LitPasses`. It supplies an image of part
numbers, four samples a pixel, and the table that says what each part is (`parts.ts`). The passes do the
rest. Frontier: Elite II's intro does this with a painter's list.

Settings a host has of its own go in with `extendSettings`, and appear in the panel through its `rows` option.

## How it works

1. **Visibility.** The scene is drawn as part numbers, not colours.
2. **Trace.** Position and normal follow exactly from the part's plane, ball or tube. Rays go to the sun, to
   nearby lights and around the surface, through a tree of the scene's triangles held in textures.
3. **Filter.** Neighbouring pixels of the same surface share their rays.
4. **Shade**, **glow** and **finish**: light in linear space, then a tone curve that leaves ordinary colours alone.
