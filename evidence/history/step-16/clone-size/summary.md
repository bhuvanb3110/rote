# Clone size against size on disk

Measured 2026-12-14T04:43:29.635Z by `npm run clone-size -- --out evidence/step-16/clone-size`: a full clone of `https://github.com/bhuvanb3110/rote.git` (main at `dea79b0`) into a temporary folder, deleted afterwards.

| What | Size | Files |
| --- | ---: | ---: |
| The clone's `.git` folder (what a clone downloads and keeps) | **23.2 MiB** | |
| The checked-out files (the working tree, `.git` excluded) | **153.6 MiB** | 11192 |
| of which `evidence/` | 150.3 MiB | 10855 |

`git count-objects -v` in the clone: count: 0; size: 0; in-pack: 9839; packs: 1; size-pack: 21722; prune-packable: 0; garbage: 0; size-garbage: 0.

Why: git stores each distinct file content once, compressed. The 10855 tracked files under `evidence/` (148.5 MiB) hold 5419 distinct contents (96.6 MiB before compression), from `git ls-tree -r -l HEAD -- evidence`.
