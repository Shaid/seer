# @seer-project/arcade-viewer-ui

Two viewer panels that read only `@seer-project/arcade-formats` files. If a
panel cannot show something, the format is missing it. That is their purpose:
they are the first consumer of the formats, and a test checks that they import
nothing else and never open `ext` or `raw`.

> **Pre-1.0 — expect breaking changes.** Seer is at `0.x`, and under
> [semver](https://semver.org/#spec-item-4) that means no compatibility
> promise: a minor bump may rename exports or change signatures. Pin an exact
> version if you need reproducible builds, and read the
> [changelog](https://github.com/Shaid/seer/blob/main/CHANGELOG.md) before
> upgrading. Details:
> <https://seer.shaid.net/start-here/project-status/>.

```ts
import { createSheetPanel, createStagePanel } from '@seer-project/arcade-viewer-ui';

const panel = createSheetPanel(host, [{ url: '/assets/hero/sheet.json', label: 'Hero' }]);
await panel.open(0);
panel.show('c0', 2);   // clip by id, stopped on a frame
panel.dispose();
```

- **Sheet panel:** character, animation search, play / pause, step by frame or
  tick at the source rate, colours, turn around, origin, typed boxes, original
  pixel shape. Holds and finished clips are shown for 60 ticks unless "Full
  holds" is on.
- **Stage panel:** layers with parallax, camera by drag, arrow keys or sliders,
  colours, plane overlay. Tile patches and priority planes are not applied.

The logic is usable without a browser (`advance`, `placeCel`, `placeBox`,
`colourCel`, `renderStage`), which is how the game repositories compare it with
their reference pictures.
