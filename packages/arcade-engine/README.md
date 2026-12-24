# @seer-project/arcade-engine

Kernel systems for browser ports of arcade games. No dependencies, no `node:`
imports, no game titles.

> **Pre-1.0 — expect breaking changes.** Seer is at `0.x`, and under
> [semver](https://semver.org/#spec-item-4) that means no compatibility
> promise: a minor bump may rename exports or change signatures. Pin an exact
> version if you need reproducible builds, and read the
> [changelog](https://github.com/Shaid/seer/blob/main/CHANGELOG.md) before
> upgrading. Details:
> <https://seer.shaid.net/start-here/project-status/>.

| System                      | Import    | Parameters                      | Proven on                        |
| --------------------------- | --------- | ------------------------------- | -------------------------------- |
| `tickClip`                  | `/clip`   | the game's two end codes        | a brawler and two fighting games |
| `moveAxis`                  | `/motion` | none                            | a brawler and two fighting games |
| `boxesOverlap`              | `/boxes`  | none                            | a brawler and two fighting games |
| `penetrationX`, `pushApart` | `/push`   | who gets the odd pixel at a tie | two fighting games of one family |

## Rule for this package

A system enters only when **the same function** gives the results of the
original routines of two games. A difference between games may become a
parameter if it is a table, a constant, an order list or a boolean, and a
system has at most three. Beyond that the game keeps its own function. The
proofs need original game data, so they are tests in the game repositories.

## Conventions

- Objects are plain fields or a view on original work RAM; the functions only
  see the interface.
- Positions 16.16, velocities and accelerations 8.8 per frame, height up.
- `flatBox` turns a box of an `arcade.sheet` file into an engine box. A game
  without depth uses depth 0 everywhere.
