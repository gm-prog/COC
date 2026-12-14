# PROGRESS.md

Living status file for **Emberhold**. Update at the end of every phase.
Design source of truth: [`docs/GAME_SPEC.md`](docs/GAME_SPEC.md).

---

## Architecture (restated in 10 lines)

1. **One rules core.** `packages/sim-core` holds every game rule in pure TypeScript — no DOM, no Node APIs, no `Date.now()`, no `Math.random` — so the client, the server, replays, the AI and the tests all agree by construction.
2. **Determinism by contract.** Battles run on a fixed 20 Hz tick with integer/fixed-point math, a seeded PRNG, and stable entity ordering; identical inputs must produce byte-identical results.
3. **Server authority.** The client may predict but never decides; every mutation is a validated command replayed through sim-core on the server, which owns the only clock.
4. **Data-driven balance.** Costs, times, stats and unlock tables live in `packages/game-data` and are generated from curves by script; logic never hard-codes a number.
5. **Shared protocol.** `packages/protocol` defines the wire types so client and server cannot drift apart.
6. **Client.** Phaser 3 + Vite in `apps/client` (browser first, Capacitor later); square logic grid, isometric 2:1 rendering, placeholder art until real assets land.
7. **Server.** Node + Fastify in `apps/server`, with PostgreSQL for durable state and Redis for matchmaking pools, locks and leaderboards.
8. **Async PvP.** Attackers raid a frozen snapshot of a defender's base; the server re-simulates the deployment log and settles loot/trophies/shields in one transaction.
9. **Tooling.** `apps/tools` hosts the base editor, replay CLI, balance simulator and load tester, all driving the same sim-core.
10. **Milestones.** M1 offline single-player (Phases 0–6) → M2 cloud save (7) → M3 async PvP + tutorial (8–9) → M4 social (10–12) → M5 launch-ready (13–17).

## Milestones

| Milestone | Phases | Goal                                                        | Status         |
| --------- | ------ | ----------------------------------------------------------- | -------------- |
| M1        | 0–6    | Offline single-player: build, collect, train, raid AI bases | 🟡 In progress |
| M2        | 7      | Accounts, cloud save, server-authoritative economy          | ⚪ Not started |
| M3        | 8–9    | Async PvP, loot, trophies, shields, replays, tutorial       | ⚪ Not started |
| M4        | 10–12  | Clans, donations, clan wars, leagues/seasons                | ⚪ Not started |
| M5        | 13–17  | Heroes, monetization, anti-cheat, analytics, packaging      | ⚪ Not started |

## Phase status

Phase 3 is underway. Shipped slices render/select starter buildings and obstacles, show
resource totals/storage caps and builder countdowns, and provide a config-driven build shop with
green/red placement previews that commit through sim-core construction rules. Tap-to-collect with
storage-overflow feedback and the upgrade panel (preview and start) also run through sim-core, and
the build → wait → collect → upgrade journey now has a real Chromium smoke test (`e2e/`,
`pnpm test:e2e`). The village now persists to IndexedDB with a compare-and-swap write and an
explicit v1 → v2 migration, an existing building can be rearranged in Move Mode, and trees and
rocks can be cleared for their configured reward, and wall lines are placed by dragging. Speed-up /
cancel controls, progress bars and the Keep 2 completion criterion remain outstanding — see
[Gate C](#gate-c--phase-3-client-village-scene--building-ux--in-progress).

| Phase | Title                                | Status         |
| ----- | ------------------------------------ | -------------- |
| 0     | Bootstrap & tooling                  | ✅ Complete    |
| 1     | Sim-core foundations                 | ✅ Complete    |
| 2     | Economy & construction               | ✅ Complete    |
| 3     | Client: Village scene & building UX  | 🟡 In progress |
| 4     | Army, spells, laboratory             | ⚪ Not started |
| 5     | Battle simulator (headless)          | ⚪ Not started |
| 6     | Battle client, replays, campaign     | ⚪ Not started |
| 7     | Backend foundation & cloud save      | ⚪ Not started |
| 8     | Asynchronous PvP                     | ⚪ Not started |
| 9     | Onboarding, achievements, notifs     | ⚪ Not started |
| 10–17 | Social, heroes, monetization, launch | ⚪ Not started |

---

## Phase 0 — Bootstrap & tooling

**Goal:** a clean, testable monorepo with a running client shell.

### What was built

- pnpm workspace: `packages/{sim-core,game-data,protocol}` + `apps/{client,server,tools}`.
- TypeScript strict (`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, …) via a shared `tsconfig.base.json`; `paths` aliases mirrored in `apps/client/vite.config.ts` and locked together by `test/config.test.ts`.
- ESLint 9 flat config + Prettier + Vitest, wired into root scripts: `dev`, `dev:client`, `dev:server`, `test`, `test:watch`, `typecheck`, `lint`, `build`, `verify`.
- GitHub Actions CI (`.github/workflows/ci.yml`): install → lint → typecheck → test → build on every push/PR.
- Client: Vite + Phaser 3 boot scene rendering the 48×48 map as an isometric grid (40×40 buildable core + 4-tile margin), with mouse-drag pan, wheel zoom, two-finger pinch zoom, keyboard pan/zoom, tile picking, a clamped camera transform and a DOM HUD with an FPS counter.
- Camera maths extracted into a Phaser-free `cameraTransform.ts` module so pan/zoom clamping and the zoom anchor are unit tested; this caught a real bug (the vertical pan clamp used half the world height, so the map could not be panned to the bottom).
- Server: minimal Fastify skeleton (`/health`, `/version`, `/world`) with env config, structured logging and CORS, importing the same sim-core as the client.
- Tools: `tools info` CLI printing the version stamps and grid geometry.

### How to run

```bash
pnpm install          # once
pnpm dev              # client (http://localhost:5173) + server (http://localhost:8080)
pnpm dev:client       # client only
pnpm dev:server       # server only
pnpm test             # unit tests
pnpm verify           # lint + typecheck + test
pnpm build            # emit dist/ for packages + production client bundle
```

### Test results

- `pnpm test`: **6 files, 29 tests, all passing** (sim-core grid invariants, game-data resources, protocol/health responses, iso projection round-trip, camera pan/zoom maths incl. the zoom anchor invariant, alias drift guard).
- `pnpm lint`: clean.
- `pnpm typecheck`: clean (strict mode).
- `pnpm build`: clean — `packages/*` emit `dist/`, `apps/client` produces a production bundle.

### Known gaps

- No game content yet: sim-core only carries the grid geometry and version stamps.
- No Playwright smoke test (browser binaries are not available in this environment); the client was verified via the dev server and a production build instead.
- `apps/server` has no persistence, auth or command API (Phase 7).

### Suggested next step

**Phase 1 — Sim-core foundations:** fixed-point math, seeded PRNG, occupancy grid, player-state types, the config loader with Zod validation, the `applyCommand` pipeline, and stable serialization + `hashState()`.

---

## Phase 1 — Sim-core foundations (plan, written before coding)

**Goal:** the deterministic skeleton every later rule hangs on.

### Files to add / change

`packages/sim-core/`

- `src/math/index.ts` — fixed-point constants and integer-only maths (`FIXED_ONE`, `fixedMul`, `fixedDiv`, `isqrt`, `hypotFixed`, `clamp`, `roundToNearest`)
- `src/rng/index.ts` — seeded mulberry32 as a **pure** `(state) -> [value, newState]` API with `serializeRng`/`deserializeRng`
- `src/grid/index.ts` — `OccupancyGrid` (Int32Array cells), rect overlap, bounds/margin/free checks
- `src/config/types.ts` — `GameConfig`, `BuildingDef`, `BuildingLevel`, `ObstacleDef`, `StarterConfig` (Section 8.1 verbatim)
- `src/validate/index.ts` — Zod schemas + `validateGameConfig()` that throws a loud, multi-issue `ConfigValidationError`
- `src/state/index.ts` — `PlayerState` (Section 8.2 verbatim) + `createNewPlayerState()` driven entirely by config
- `src/state/clone.ts` — dependency-free deep clone of plain state data
- `src/commands/index.ts` — `applyCommand(state, command, ctx)` returning `ok + events` or `error + code`; `PlaceBuilding`, `MoveBuilding`, `RemoveObstacle`
- `src/serialize/index.ts` — `stableStringify()`, `hashString()`, `hashState()`
- `src/index.ts` — public barrel

`packages/game-data/`

- `data/buildings.json`, `data/obstacles.json`, `data/starter.json` — hand-authored starting tables (Keep, Gold Mine, Essence Well, Gold/Essence Store, Wall + tree/rock)
- `src/index.ts` — re-export raw JSON and expose `loadGameConfig()` which validates through sim-core

### Tests to add

- `math`: `isqrt` exactness over a large range + against `Math.sqrt`, `fixedMul`/`fixedDiv` rounding, `hypotFixed`
- `rng`: 1,000,000 draws identical across two runs, different seeds diverge, serialize/deserialize mid-stream, range helpers
- `grid`: out of bounds, margin, overlap, exact-fit edges, `moving onto itself`, walls adjacent
- `state`: starter resources/builder count/layout from config, `keepLevel` invariant, JSON round-trip
- `commands`: every placement rejection reason, successful place/move/remove, reward events, purity (input state untouched)
- `serialize`: stable key ordering, round-trip, identical `hashState()` for an identical command list
- `game-data`: config validates, invalid config rejected loudly

### Out of scope (later phases)

Costs, timers, builders, catch-up, training, battles — Phases 2 and 5.

---

## Phase 1 — Sim-core foundations (report)

**Goal:** the deterministic skeleton every later rule hangs on.

### What changed

**`packages/sim-core`** — split from one file into focused modules, all pure and
clock-free:

- `src/math/index.ts` — `FIXED_ONE` (1000 = 1.0 in 10.3 fixed point), `fixedMul`, `fixedDiv`,
  `isqrt` (exact for every value up to `Number.MAX_SAFE_INTEGER`), `hypotFixed`, `clamp`,
  `roundToNearest`.
- `src/rng/index.ts` — mulberry32 as a **pure** `(state) -> [value, newState]` API, so a battle's
  RNG can be snapshotted and replayed. `deriveSeed(...parts)` (FNV-1a) keys a battle without any
  wall-clock input. `serializeRng`/`deserializeRng` are exact inverses.
- `src/grid/index.ts` — `OccupancyGrid` over an `Int32Array`, with `set`/`clear`/`isFree`,
  `canPlace`, `findConflict` (bounds → margin → occupancy, in that order so error messages are
  deterministic) and `toIds()` for serialization.
- `src/config/geometry.ts` — `GRID` (48 total / 40 buildable / 4 margin), `assertValidGeometry`,
  `isMapTile`, `isBuildableTile`.
- `src/config/types.ts` — `GameConfig`, `BuildingDef`, `BuildingLevel`, `ObstacleDef`,
  `StarterConfig`.
- `src/validate/index.ts` — Zod 4 schemas plus semantic rules that Zod cannot express
  (non-empty ids, unique ids, positive levels, unlock Keep ≤ own level at level 1, `requiresKeep`
  non-decreasing across levels, geometry consistency). Failures throw a
  `ConfigValidationError` listing **every** problem, each with the offending path and value.
- `src/state/index.ts` + `src/state/clone.ts` — `PlayerState` (spec §8.2) and
  `createNewPlayerState(config, now)`, driven entirely by config. The clone is hand-written
  because `structuredClone` is unavailable under this tsconfig's `lib`/`types` settings.
- `src/commands/index.ts` — `applyCommand(state, command, ctx)` → `{ ok: true, state, events }` or
  `{ ok: false, error }`. Never mutates its input. Implements `PlaceBuilding`, `MoveBuilding`
  (which frees the building's own footprint first, so a building may be "moved" onto its current
  tile) and `RemoveObstacle` (reward is a stub pending Phase 4).
- `src/serialize/index.ts` — `stableStringify` (sorted keys, `-0` → `0`, non-finite → `null`,
  circular/bigint/function/symbol rejected), `stableParse`, `hashString` (FNV-1a → base36),
  `hashState`.
- `src/index.ts` — public barrel.

**`packages/game-data`** — `data/buildings.json` (Keep, Gold Mine, Essence Well, Gold Store,
Essence Store, Wall — arrays, not id-keyed objects), `data/obstacles.json` (tree, rock),
`data/starter.json` (1000/1000/0/50, 2 builders, Keep L1 at 18,18, one mine and one well,
7 obstacles). `src/index.ts` re-exports the raw JSON and exposes `loadGameConfig()`, which
validates through sim-core **at import time** so a bad table fails loudly on boot.
`src/version.ts` is a dependency-free `CONFIG_VERSION` module behind a `./version` subpath, so the
client can stamp the config version without pulling Zod into its bundle.

**Config/tooling** — `@coc/game-data/version` added to `tsconfig.base.json` paths and the Vite
aliases; `@coc/game-data` added to the client's dependencies; `sideEffects: false` on the three
library packages so tree-shaking keeps Zod out of the browser bundle (verified: the production
client bundle is unchanged from Phase 0 at 1,217.90 kB / 335.73 kB gzipped); coverage thresholds
in `vitest.config.ts` raised from 0 to 90/85/90/90; `packages/protocol/test/protocol.test.ts`
added, closing the one Phase 0 gap.

### How to run / verify

```bash
pnpm verify          # lint + typecheck + 203 tests
pnpm test:coverage   # same tests + the v8 coverage report
pnpm bench           # determinism + throughput benchmark (see below)
```

### Test results

- `pnpm test`: **15 files, 203 tests, all passing** (Phase 0: 6/29; Phase 1 adds 9 files and
  174 tests).
- `pnpm lint`: clean. `pnpm typecheck`: clean, 6 projects, strict mode.
- `pnpm build`: clean, all 5 projects; the client production bundle is 1,217.90 kB
  (335.73 kB gzipped) — **identical to Phase 0**, i.e. none of sim-core's Zod-based validator
  leaked into the browser build.
- `pnpm test:coverage` (sim-core, thresholds now 90/85/90/90):

  | Metric     | Result | Threshold |
  | ---------- | ------ | --------- |
  | Statements | 99.26% | 90%       |
  | Branches   | 93.35% | 85%       |
  | Functions  | 100%   | 90%       |
  | Lines      | 99.26% | 90%       |

  The uncovered lines are defensive unreachable guards (a `not_found` re-check after cloning,
  `keepLevel` fallback when a state has no Keep, duplicate-obstacle-id reporting).

### Benchmark (`pnpm bench`)

| Measurement                                    | Result                       |
| ---------------------------------------------- | ---------------------------- |
| RNG: 1,000,000 draws                           | ~31 ms (checksum 3856587346) |
| RNG: state round-trips exactly                 | true                         |
| RNG: resumed stream matches the original       | true                         |
| Commands: 250 openings × 4 commands (1000 ops) | ~45 ms (≈0.045 ms/op)        |
| Commands: hash stable across repeats           | true (`fb5a3f0d6ef30c08`)    |
| State: 10,000 deep clones                      | ~13 ms                       |

The RNG round-trip check found a **real bug** during the phase: the internal state was stored as a
signed `int32` (`| 0`) but serialized unsigned (`>>> 0`), so a battle resumed from a snapshot would
have diverged from the original. The state is now unsigned throughout; the drawn values are
unchanged (no golden checksum moved), and `test/rng.test.ts` now has regression tests that drive
the generator past the sign boundary and prove the round-trip.

### Known gaps

- `RemoveObstacle` grants a fixed stub reward and does not touch the economy; costs, builder
  time, timers and catch-up are Phase 2.
- `PlaceBuilding` does not yet check resources, builder availability or level — Phase 2.
- No transport/session layer: `applyCommand` is the whole contract; the wire protocol is Phase 7.
- The balance tables are hand-authored, not curve-generated. The generator is deferred until the
  curve parameters exist (Phase 4+); nothing in the code assumes generated data.
- `apps/server` still has no command endpoint (Phase 7).

### "Done when" checklist

| Criterion                                                                                | Status           |
| ---------------------------------------------------------------------------------------- | ---------------- |
| Fixed-point math + integer sqrt/hypot                                                    | ✅ pass          |
| Seeded PRNG with serializable state                                                      | ✅ pass          |
| Occupancy map with footprint checks                                                      | ✅ pass          |
| State types per spec §8.2 + `createNewPlayerState()`                                     | ✅ pass          |
| Config loader with loud Zod validation                                                   | ✅ pass          |
| Initial configs: Keep, Gold Mine, Essence Well, Stores, Wall, obstacles                  | ✅ pass          |
| `applyCommand` returning `ok + events` / `error + code`                                  | ✅ pass          |
| `PlaceBuilding`, `MoveBuilding`, `RemoveObstacle` (stub reward)                          | ✅ pass          |
| Stable sorted-key JSON serialization + `hashState()`                                     | ✅ pass          |
| Placement tests: bounds / overlap / margin / exact-fit / move-onto-self / walls adjacent | ✅ pass          |
| RNG determinism across 1,000,000 draws                                                   | ✅ pass          |
| Serialization round-trip tests                                                           | ✅ pass          |
| Invalid-config rejection tests                                                           | ✅ pass          |
| ≥90% line coverage on state/grid/commands                                                | ✅ pass (99.26%) |
| Identical `hashState()` for a repeated command list                                      | ✅ pass          |

---

## Recon note · sandbox reset (2026-10-19)

The checkout arrived with the local branch pointer at `064de73` while the working
tree still held every Phase 0/1 file, and `origin/arena/e9537d2e-coc` at
`4b7d98e`. `git reset --mixed 4b7d98e` restored the pointer; the working tree
matched the commit exactly (no genuine user edits were lost — the apparent
README diff was just the stale-pointer artifact). Recorded so the history table
in `docs/VERIFICATION_PROMPT.md` stays truthful.

---

## Phase 1 hardening (Gate A) + Phase 2 — plan

### Gate A — Phase 1 hardening (before any Phase 2 feature)

| #   | Change                                                                                       | Files                                                        | Regression tests                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Level tables must start at 1; collapse the out-of-order + contiguity checks into one message | `src/validate/index.ts`                                      | `test/validate.test.ts`: reject `[2]`, `[2,3]`, `[3,1,2]`, `[1,1]`; accept `[1]`, `[1,2]`                                               |
| A2  | Reject malformed coordinates/rects deterministically                                         | `src/grid/index.ts`, `src/commands/index.ts`                 | NaN, ±Infinity, undefined, string, fractional, zero/negative dims, malformed rects; keep bounds/margin/overlap/exact-fit/move-onto-self |
| A3  | RNG round-trip must snapshot the high-bit state itself                                       | `test/rng.test.ts`                                           | capture at `state > 0x7fffffff`, round-trip it, compare 3+ subsequent draws                                                             |
| A4  | Benchmark the real clone function                                                            | `bench/benchmark.ts`                                         | n/a (benchmark)                                                                                                                         |
| A5  | No silent `?? 1` footprint fallback                                                          | `src/commands/index.ts`                                      | unknown building type in state → typed error, never a phantom 1×1                                                                       |
| A6  | Docs match source                                                                            | `PROGRESS.md`, `DECISIONS.md`, `docs/VERIFICATION_PROMPT.md` | grid API names, obstacle reward, `hashString` format, Vite-alias claim, counts                                                          |

### Gate B — Phase 2 economy & construction

New module `src/economy/index.ts` (catchUp + production/storage maths) and
`src/build/index.ts` (upgrade/refund/gem-speed-up/builder rules), both exported
through the barrel. `applyCommand` runs `catchUp` first for every command.

- **State additions** (all cloned, stable-serialised, tested): per-collector
  `buffer` (stored amount), `bufferRemainder` (fixed-point carry so command
  frequency cannot change production), `lastAccruedAt`; `builders.busy` entries
  carry the target `toLevel`; `builders.purchased` count.
- **catchUp(state, now, config)**: finish upgrades (release the builder, update
  the Keep invariant), complete training-queue items into the army, accrue
  collector production capped at `bufferCap`, reject `now < lastSyncAt`, be
  idempotent at equal timestamps, and never mutate its input.
- **Commands**: `CollectResource`, `StartUpgrade`, `CancelUpgrade`, `SpeedUp`,
  `BuyBuilder`, integrated with the existing four.
- **Generator**: `packages/game-data/scripts/gen-balance.ts` + a human-editable
  `scripts/balance.config.ts`; cost ×1.55, time ×1.6, hp curve; byte-identical
  repeat output; `pnpm --filter @coc/game-data gen:balance`.
- **Playthrough**: `test/playthrough.test.ts` — fixed start timestamp, seven
  days, no `Date.now()`, no injected resources, Keep 3 target.

---

## Phase 1 hardening (Gate A) — report

Four real defects found and fixed, each with a regression test. No Phase 2 feature
was touched in this patch.

### What changed

| #   | Defect                                                                                                                                                                                                                                                        | Fix                                                                                                                                                                                                                                                                                                                   | Regression tests                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | `checkSemantics` verified contiguity and ordering but never that a level table **starts at 1**, so `[2]` and `[2, 3]` validated. Level 1 became unreachable and every later cost index was wrong.                                                             | One predicate — `levels.every((level, index) => level === index + 1)` — with a single message naming the building and the supplied sequence. Replaces the two weaker checks, so a broken table no longer produces two overlapping complaints.                                                                         | reject `[2]`, `[2,3]`, `[3,4,5]`, `[1,1,2]`, `[2,4]`; accept `[1]`, `[1,2]`, `[1..6]`; message content; exactly one complaint per table                                            |
| A2  | A loop over `{ x: NaN, w: 3 }` runs zero times, so `findConflict` reported **"no conflict"** for a rectangle that is not a rectangle. Payload coordinates were also trusted from TypeScript types.                                                            | `isValidRect` (finite integer origin, positive integer size) checked first in `findConflict`/`isFree` and enforced in `fill`/`clear`/`forEachCell`/`fromEntries`; new `invalid_rect` conflict reason and `invalid_rect` error code, ordered **before** bounds. Every command payload coordinate validated at runtime. | 18 malformed rects asserted across the whole grid API; 10 bad-coordinate values × 3 commands; config/state boundary cases; bounds/margin/overlap/exact-fit/move-onto-self retained |
| A3  | The RNG round-trip test only _observed_ a high-bit state during a loop and then serialized whatever the final state happened to be.                                                                                                                           | The test now captures the snapshot **at the moment** `state > 0x7fffffff`, round-trips it, asserts exact state equality and compares 5 subsequent draws; a second test round-trips every high-bit state in a 20,000-draw run.                                                                                         | (test-only change)                                                                                                                                                                 |
| A4  | The benchmark labelled a measurement "10,000 clones" while calling `createNewPlayerState` — a different, cheaper operation.                                                                                                                                   | It now calls the exported `clonePlayerState` on a representative nested state, consumes the result via a checksum, and asserts the clone is neither the same object nor a different hash.                                                                                                                             | (benchmark-only change)                                                                                                                                                            |
| A5  | `buildGrid` used `def?.size.w ?? 1`, so an entity with a missing definition was rebuilt as 1×1 and could be treated as a legal placement.                                                                                                                     | `buildGrid` now returns a typed error: missing definition → `unknown_building`/`unknown_obstacle`, malformed instance → `invalid_state`. No fallback size anywhere.                                                                                                                                                   | unknown building type in state rejected for both place and move; never accepted as a 1×1; unknown obstacle type; malformed obstacle position                                       |
| A6  | `docs/VERIFICATION_PROMPT.md` claimed `set()`/`toIds()` (absent), a "stub" obstacle reward (it reads config and emits two events), `hashString` as "FNV-1a → base36" (it is FNV-1a ‖ sdbm, 16 hex chars), and anchored Vite aliases (the test never checked). | Doc corrected against source; `test/config.test.ts` now re-derives the anchored pattern for every alias key and proves the unanchored form swallows `/version`.                                                                                                                                                       | new anchoring test                                                                                                                                                                 |

### Gate A verification (all run, all green)

```
pnpm verify         lint + typecheck (6 projects) + 282 tests, 15 files   PASS
pnpm test:coverage  statements 99.33% · branches 95.88% · functions 100% · lines 99.33%   PASS
pnpm bench          rng 1M draws ~36 ms (checksum 3856587346); round-trips true; resumed stream true
                    commands 250 openings x 4 ~56 ms; hash stable fb5a3f0d6ef30c08
                    clones 10,000 ~40 ms (clonePlayerState)              PASS
pnpm build          6/6 projects Done; client bundle 1,217.90 kB / 335.73 kB gzip
                    (unchanged from Phase 0 — Zod still tree-shaken out)  PASS
```

Coverage thresholds were **not** lowered (90/85/90/90 unchanged). The one genuinely
unreachable branch left uncovered is the `!moved` re-check after cloning in
`MoveBuilding`, kept as a clone-fidelity guard rather than papered over.

---

# Gate B — Phase 2 (Economy & Construction) · COMPLETE, MERGED (PR #1)

Full report: **`PHASE2_REPORT.md`**. Decisions D25–D29 in `DECISIONS.md`.

## Architecture (≤10 lines)

```
sim-core is the only place rules live. It never imports game-data.
game-data holds balance tables; it validates them at import and re-exports a GameConfig.
PlayerState is the authoritative server state; configVersion stamps which tables produced it.
catchUp(state, now) is the single lazy-time evaluator: every mutating command runs it first,
  on a clone, and prepends its events. Rejections are decided before any clone exists.
Production is exact integer arithmetic with the fractional carry as a numerator over
  msPerHour, so command frequency cannot change the amount produced.
Overflow is lost, never banked; the watermark advances anyway, so time spent full is discarded.
Storage caps clamp collection; what did not fit is reported in the event, not silently dropped.
Builders are a counted resource: busy.length <= count, and each busy entry matches a building.
No Date.now(), no Math.random(), no DOM, no fs, no network. Stable iteration by ascending id.
```

## Status

| Gate | Item                                                                                        | Result   |
| ---- | ------------------------------------------------------------------------------------------- | -------- |
| B1   | Data-driven economy, typed schema, Keep gating, stable error codes                          | **Pass** |
| B2   | Pure `catchUp`, monotonic time, exact arithmetic, one shared catch-up                       | **Pass** |
| B3   | Collectors, storage caps, `CollectResource`, overflow lost + evented                        | **Pass** |
| B4   | `StartUpgrade` / `CancelUpgrade` / `SpeedUp` / `BuyBuilder` + integrated place/move/collect | **Pass** |
| B5   | `gen-balance.ts` deterministic, byte-identical, satisfies the validator                     | **Pass** |
| B6   | Seven-day playthrough reaches Keep 3 in **13.15 h** of 168 (re-measured; was 10.61 h)       | **Pass** |
| B7   | Full Phase 2 test list                                                                      | **Pass** |

## Verification (all re-run after a mid-session sandbox re-clone)

| Command              | Result                                                           |
| -------------------- | ---------------------------------------------------------------- |
| `pnpm verify`        | exit 0                                                           |
| `pnpm test`          | 444 tests / 20 files                                             |
| `pnpm test:coverage` | 98.09 / 92.49 / 100 / 98.09 vs 90 / 85 / 90 / 90                 |
| `pnpm bench`         | rng 35.5 ms · commands 82.3 ms · clones 37.3 ms · catchUp 1.3 ms |
| `pnpm build`         | 6/6 Done, client bundle 1,217.90 kB / 335.73 kB gzip (unchanged) |
| `gen:balance` twice  | byte-identical, no diff                                          |

## Known gaps (see `PHASE2_REPORT.md` for the full list)

1. `src/build/index.ts` was reconstructed after the sandbox re-clone; re-verified but its
   history starts here.
2. No builder queue yet, so the 50% unstarted-item refund has no reachable command path in
   Phase 2 (unit-tested directly; Phase 4 item).
3. `MoveBuilding` / `RemoveObstacle` are still free and instant; `removalSeconds` unenforced.
4. Buildings under construction sit at `level: 0` — Phase 3 and Phase 6 must handle it.
5. Coverage 98.09/92.49 vs Gate A's 99.33/95.88; the residue is defense-in-depth branches.

## Next permitted phase

> **Historical snapshot (2026-10-19, written at the end of Gate B).** Phase 3 has since
> started; this line described the state of the repository when Gate B closed and is kept
> for the record. See **Gate C** below for the current status.

Phase 3 (client / rendering) — not started.

---

# Gate C — Phase 3 (client: village scene & building UX) · IN PROGRESS

**Goal (spec):** a player can build and manage a village in the browser.
**This slice:** a real browser-level Playwright smoke test for the Phase 3 journey, plus the
verification and CI wiring it needs. No simulation or balance rules were changed.

## Phase 3 acceptance checklist

Status legend: **Pass** = implemented and verified · **Partial** = implemented but missing a
named part · **Fail** = not implemented (or not yet demonstrated).

### Build

| #   | Spec item                                                                         | Result      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | --------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Render buildings (placeholder shapes), obstacles, walls                           | **Pass**    | `listVillageEntities` draws every configured entity back-to-front; walls are ordinary 1×1 buildings today.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 2   | Selection with range ring and info panel                                          | **Partial** | Selection outline + info/upgrade panel work; there is no range ring (no building has a range/attack radius in Phase 3 config).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 3   | HUD: resource bars with caps, builder icons with countdowns, gem counter          | **Pass**    | `#village-hud`: gold/essence bars with `aria-valuenow`, shards/gems counters, per-builder icons and countdown list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 4   | Shop with categories; locked items show the unlock requirement                    | **Partial** | Shop is a flat list (no categories); locked items show "Keep N required", limit, cost, builder and resource reasons.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 5   | Placement ghost (green/red + pattern)                                             | **Partial** | Green/red footprint and banner text; no hatch/pattern overlay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 6   | Move mode                                                                         | **Pass**    | Select a building, press **Move**, pick a tile: the destination ghost is green/red from the `MoveBuilding` command itself, Escape or **Cancel** aborts, and the new position survives a reload. `apps/client/src/villageMove.ts` is pure and unit-tested (24 tests); `e2e/phase3-move-mode.spec.ts` proves the journey in Chromium.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 7   | Drag-to-place walls                                                               | **Pass**    | At Keep 2, Wall opens a mode where a primary-button or finger drag draws a line: accepted cells are green, the first refused one is red, and release places the accepted prefix through the existing `PlaceBuilding` command (one per segment, one save, mode stays open). `apps/client/src/villageWallPlacement.ts` is pure and unit-tested (32 tests); `e2e/phase3-wall-drag.spec.ts` proves the locked starter, a save/reload line, Escape mid-stroke, a blocked tile, a rock-stopped prefix and a re-crossed tile in Chromium. The rules cap a first stroke at two segments with two builders, and the Keep 2 journey uses a test-only fixture (item 18 stays open). CI run 39666145694 is green on b3d0ee1, browser step included.                                                                                                                                                                                                               |
| 8   | Upgrade panel: cost, time, resulting stats, builder availability, speed-up button | **Pass**    | Cost, time, stats and block reasons as before, plus the in-flight controls. **Speed Up** quotes `speedUpCost` at the same tick as the countdown, shows the price even when unaffordable with the shortfall explained, and runs the existing `SpeedUp` command through `runVillageAction`. **Cancel Upgrade** opens a confirmation stating the real consequence — level kept, or a level-0 construction removed and its tiles freed, with no refund for begun work — then runs `CancelUpgrade`. Both adopt the returned state and autosave; refusals write nothing. 13 preview tests, 26 HUD tests, 10 timer-boundary tests, 3 command-path tests; `e2e/phase3-upgrade-controls.spec.ts` proves seven Chromium journeys, including a real read-only save with an upgrade in flight and backdrop dismissal. Both actions reconcile the village to the action's timestamp before dispatching (D42), so a finished upgrade is never sped up or cancelled. |
| 9   | Tap-to-collect with floating numbers                                              | **Pass**    | Tap collects (or the HUD **Collect** button); a floating canvas number reports accepted/overflow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 10  | Obstacle removal                                                                  | **Pass**    | Select a tree or rock, press **Remove**: the existing `RemoveObstacle` command runs behind the shared read-only gate, the obstacle disappears (freeing its tile), and the HUD reports the **credited** reward and any overflow from the command's own event. `apps/client/src/villageObstacleRemoval.ts` is pure and unit-tested (30 tests); `e2e/phase3-obstacle-removal.spec.ts` proves it in Chromium, including a read-only refusal. Removal is still instant: `removalSeconds` remains unenforced (D27).                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 11  | Build/upgrade progress bars                                                       | **Fail**    | Countdown text only; no progress bar.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 12  | Completion toasts                                                                 | **Fail**    | Not implemented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 13  | Local persistence in IndexedDB, autosave, migration versioning                    | **Pass**    | `apps/client/src/persistence/`: schema-v2 envelope with a `revision`, compare-and-swap writes inside one transaction, explicit v1 → v2 migration, debounced serialized autosave with bounded retry and a terminal conflict state, `catchUp`-based restore. 142 unit tests plus a browser reload test. Cross-tab races are proven with two storage instances sharing one real `IDBFactory`, not with two browser windows. Persistence is covered to the degree described in D37; troop, spell and research catalogues are still unvalidated.                                                                                                                                                                                                                                                                                                                                                                                                           |
| 14  | All text via i18n                                                                 | **Pass**    | Every HUD string goes through `apps/client/src/i18n`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 15  | Touch + mouse + keyboard-friendly                                                 | **Partial** | Pan/zoom work with mouse, wheel, pinch, arrows, `+`/`-`/`0`; HUD controls are real `<button>`s. Placement and collection have no keyboard path yet.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

### Tests

| #   | Spec item                                                                      | Result      | Notes                                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 16  | Playwright smoke: new game → place mine → wait (mock time) → collect → upgrade | **Pass**    | `e2e/phase3-village.spec.ts`, one Chromium worker, real Vite client, `page.clock` for time. Green in CI run 39568079376.                                                                                                                                       |
| 17  | Unit tests for UI state machines (placement mode, selection)                   | **Partial** | Move Mode's interaction (enter/refuse/cancel, mode exclusivity, preview and commit outcomes) is a pure unit-tested state machine in `apps/client/src/villageMove.ts`. Placement and selection state still live only in `BootScene` and are covered end-to-end. |

### Done when

| #   | Spec item                                                                         | Result      | Notes                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 18  | A new player can reach Keep 2 in the browser with correct timers, caps and gating | **Fail**    | Not demonstrated. The smoke test proves one build/collect/upgrade cycle; reaching Keep 2 also needs the Keep upgrade path end-to-end and persistence across a session. |
| 19  | 60 FPS with 300 placed objects; no console errors                                 | **Partial** | "No console errors" is asserted by the smoke test (`pageerror` + `console.error`). No 300-object performance measurement exists yet.                                   |

## What the persistence slice added

| File                                                                 | Purpose                                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/client/src/persistence/villageSave.ts`                         | Schema-v2 envelope, storage seam + IndexedDB adapter, v1 → v2 migration, compare-and-swap writes, persisted-state validation, and `catchUp`-based restoration.                                                                    |
| `apps/client/src/persistence/autosave.ts`                            | Debounced, single-flight autosave with bounded retry, a terminal cross-tab conflict state, and a truthful save status.                                                                                                            |
| `apps/client/src/persistence/bootstrap.ts`                           | Resolves the village before the game is constructed; falls back to an in-memory village when a record must be preserved.                                                                                                          |
| `apps/client/test/persistence/`                                      | 142 tests across six files: format/validation/migration, real IndexedDB transactions, compare-and-swap races between tabs, `versionchange` release, write ordering and retry, save-status styling, and startup/offline behaviour. |
| `apps/client/src/{main,game/createGame}.ts`                          | Bootstrap before constructing Phaser, so no placeholder village can ever be interacted with.                                                                                                                                      |
| `apps/client/src/scenes/BootScene.ts`                                | Renders the resolved state and schedules saves after accepted commands and catch-up completions.                                                                                                                                  |
| `apps/client/src/hud.ts`, `index.html`, `styles.css`, `i18n/en.json` | One status line (`role="status"`), hidden unless saving is working or has failed; all text through i18n.                                                                                                                          |

## What the browser-test slice added (merged in PR #10)

| File                             | Purpose                                                                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `playwright.config.ts`           | Chromium-only config: fixed 1280×800 viewport, bounded timeouts, one worker, no retries, Vite `webServer` on `:5173`, HTML report + failure-only traces. |
| `e2e/phase3-village.spec.ts`     | The journey: new village → shop → Gold Mine placement → construction → production → HUD collect → upgrade start → upgrade completion.                    |
| `e2e/support/villageGeometry.ts` | Tile → page coordinates, reusing `iso.ts`, `cameraTransform.ts` and `GRID` rather than hard-coding pixels.                                               |
| `e2e/support/browserErrors.ts`   | Fails the test on `pageerror` or `console.error` (only the browser's own `/favicon.ico` 404 is ignored).                                                 |
| `tsconfig.e2e.json`              | Type-checks the browser tests and the Playwright config.                                                                                                 |
| `test/e2e-contract.test.ts`      | Browser-free guards: tile → page maths round-tripped over all 1,600 buildable tiles, plus every DOM id, test id and English string the spec asserts.     |
| `.github/workflows/ci.yml`       | Installs Chromium (`--with-deps`), runs `pnpm test:e2e`, uploads the report and artifacts on failure.                                                    |

No client production code was changed: the HUD was already accessible, and the
geometry the test needs was already exported as pure functions.

## Verification (persistence slice)

| Command                          | Result      | Notes                                                                                                                                                                                    |
| -------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | **exit 0**  | `fake-indexeddb` added as a client devDependency through pnpm; no hand edits to the lockfile.                                                                                            |
| `pnpm lint`                      | **exit 0**  | Includes the new `persistence/` modules and their tests.                                                                                                                                 |
| `pnpm typecheck`                 | **exit 0**  | 7 projects, incl. `e2e/`.                                                                                                                                                                |
| `pnpm test`                      | **exit 0**  | 34 files / 709 tests, including 142 persistence tests.                                                                                                                                   |
| `pnpm test:coverage`             | **exit 0**  | 97.68 % stmts · 92.32 % branches · 100 % functions · 97.68 % lines (thresholds unchanged). This measures `packages/sim-core/src/**/*.ts` only; it says nothing about client persistence. |
| `pnpm build`                     | **exit 0**  | Client bundle built.                                                                                                                                                                     |
| `pnpm test:e2e`                  | **CI only** | The authoring sandbox has no Chromium binary, so this is not claimed locally. `e2e/phase3-village.spec.ts` now lists two tests (journey + reload); CI runs both.                         |
| `pnpm format:check`              | **exit 1**  | The same 10 pre-existing files as before this change; every file in this change set is Prettier-clean.                                                                                   |

## Verification (browser-test slice, PR #10)

| Command                          | Result                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | **exit 0**                | Lockfile updated by pnpm when `@playwright/test` was added; no hand edits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `pnpm lint`                      | **exit 0**                | Includes `e2e/`, `playwright.config.ts` and `tsconfig.e2e.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `pnpm typecheck`                 | **exit 0**                | Now also runs `tsc -p tsconfig.e2e.json` (7 projects total).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pnpm test`                      | **exit 0**                | 27 files / 562 tests, including 9 new `test/e2e-contract.test.ts` guards. Vitest collects no `e2e/*.spec.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `pnpm test:coverage`             | **exit 0**                | 97.68 % stmts · 92.14 % branches · 100 % functions · 97.68 % lines (thresholds 90/85/90/90, unchanged).                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm build`                     | **exit 0**                | 6/6 projects; client bundle built in 8.82 s.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `pnpm test:e2e`                  | **passes in CI**          | Run 39568079376: `Install Playwright browser` + `Browser smoke test` green, whole job 1m44s. Not runnable in the authoring sandbox — Playwright's browser download is blocked there (`cdn.playwright.dev` → `ECONNRESET`) and the image has no system Chromium or NSS libraries, so a local run stops at `browserType.launch: Executable doesn't exist … chromium_headless_shell-1248` (the `webServer` half is proven: Vite serves `:5173`). The first CI run timed out because the long waits painted every frame; the test now fast-forwards and runs ~1 s of frames per jump. |
| `pnpm format:check`              | **exit 1 (pre-existing)** | 10 warnings, all in files untouched here (`apps/client/src/*`, `index.html`, `styles.css`, `PHASE2_REPORT.md`, `limits.json`); each also fails on `d375b3b`. Every file in this change set is Prettier-clean.                                                                                                                                                                                                                                                                                                                                                                     |

## What the Move Mode slice added

| File                                                                 | Purpose                                                                                                                                                                                                                          |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/client/src/villageMove.ts`                                     | The pure half of Move Mode: `previewBuildingMove` predicts `MoveBuilding` on a snapshot; the `idle / placing / moving` interaction union makes the two modes exclusive; `resolveMoveAttempt` commits through `runVillageAction`. |
| `apps/client/src/scenes/BootScene.ts`                                | Wires the mode: the Move action enters it, hovering previews the destination, a tap commits or reports why not, Escape / Cancel aborts, and a save conflict closes it.                                                           |
| `apps/client/src/hud.ts`, `index.html`, `styles.css`, `i18n/en.json` | A localised **Move** button in the selection panel (hidden for obstacles) and the existing banner reused for the move title, green/red feedback and Cancel. Every string goes through `t()`.                                     |
| `apps/client/test/villageMove.test.ts`                               | 24 tests: preview for each rule the command enforces, interaction transitions and refusals, no-op and read-only handling, and proof that the caller's state is never mutated.                                                    |
| `apps/client/test/villageMoveHud.test.ts`                            | 7 tests: the Move action appears for buildings only, and the shared banner renders move copy without colliding with placement's.                                                                                                 |
| `e2e/phase3-move-mode.spec.ts`                                       | Two Chromium journeys: move → saved → reload → still moved; and rejected / cancelled / no-op moves leave the record's `revision` unchanged.                                                                                      |

`packages/sim-core` is untouched: the command already enforced every rule the feature needs.

## Verification (Move Mode slice)

| Command                          | Result               | Notes                                                                                                                                                                                                  |
| -------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile` | **exit 0**           | Lockfile unchanged.                                                                                                                                                                                    |
| `pnpm lint`                      | **exit 0**           | Includes the new module, both unit-test files and the new spec.                                                                                                                                        |
| `pnpm typecheck`                 | **exit 0**           | 7 projects, incl. `e2e/` and `playwright.config.ts`.                                                                                                                                                   |
| `pnpm test`                      | **exit 0**           | 36 files / 740 tests (was 34 / 709), including 31 new Move Mode tests.                                                                                                                                 |
| `pnpm test:coverage`             | **exit 0**           | 97.68 % stmts · 92.33 % branches · 100 % functions · 97.68 % lines. As always this measures `packages/sim-core/src/**/*.ts`; it is not a client-coverage figure.                                       |
| `pnpm build`                     | **exit 0**           | Client bundle built.                                                                                                                                                                                   |
| `pnpm test:e2e`                  | **CI only**          | The authoring sandbox has no Chromium (`Executable doesn't exist … chromium_headless_shell-1248`) and Playwright's CDN is unreachable, so this is not claimed locally. CI runs all four browser tests. |
| `pnpm format:check`              | **exit 1, baseline** | The same 10 pre-existing files as before this change; every file added or edited here is Prettier-clean.                                                                                               |

## What the obstacle-removal slice added

| File                                                                 | Purpose                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/client/src/villageObstacleRemoval.ts`                          | The pure half of removal: `resolveObstacleRemoval` runs the existing `RemoveObstacle` command through `runVillageAction` and returns `removed \| rejected \| refused` with the command's own event; the feedback helpers turn `credited`/`overflow` into translated text. |
| `apps/client/src/scenes/BootScene.ts`                                | Wires the action: the panel passes the obstacle's instance id and configured reward, `removeObstacle()` adopts only the command's state, redraws, refreshes the HUD and shop, clears the selection and queues the save.                                                   |
| `apps/client/src/hud.ts`, `index.html`, `styles.css`, `i18n/en.json` | A localised **Remove** button (obstacles only, hidden for buildings and on clear), a reward preview that warns when overflow is possible, and the shared secondary-button styling. Every string goes through `t()`.                                                       |
| `apps/client/test/villageObstacleRemoval.test.ts`                    | 18 tests: adopted state and event, untouched buildings/builders/resources, freed tiles, credited/overflow in three shapes, a rock that loses Gold but grants a Gem, stale ids, read-only refusal, and every feedback branch.                                              |
| `apps/client/test/obstacleRemovalHud.test.ts`                        | 12 tests: Remove appears for trees and rocks with the right accessible name and instance id, is hidden for buildings, retires on clear, the reward preview warns only when a granted resource is capped, and the click path dispatches the id the panel stored.           |
| `e2e/phase3-obstacle-removal.spec.ts`                                | Three Chromium journeys: clear the starter rock for its Gem while Gold overflows (then reload), prove buildings never show Remove, and prove a read-only session refuses removal and writes nothing.                                                                      |

`packages/sim-core` and `packages/game-data` are untouched. `removalSeconds` stays unenforced, as
D27 recorded; the client does not pretend otherwise.

## Verification (obstacle-removal slice)

| Command                          | Result               | Notes                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | **exit 0**           | Lockfile unchanged.                                                                                                                                                                                                                                                                                                                          |
| `pnpm lint`                      | **exit 0**           | Includes the new module, both unit-test files and the new spec.                                                                                                                                                                                                                                                                              |
| `pnpm typecheck`                 | **exit 0**           | 7 projects, incl. `e2e/` and `playwright.config.ts`.                                                                                                                                                                                                                                                                                         |
| `pnpm test`                      | **exit 0**           | 38 files / 771 tests (was 36 / 740), including 31 new obstacle-removal tests.                                                                                                                                                                                                                                                                |
| `pnpm test:coverage`             | **exit 0**           | 97.68 % stmts · 92.33 % branches · 100 % functions · 97.68 % lines. Measures `packages/sim-core/src/**/*.ts` only; it is not a client-coverage figure.                                                                                                                                                                                       |
| `pnpm build`                     | **exit 0**           | Client bundle built.                                                                                                                                                                                                                                                                                                                         |
| `pnpm test:e2e`                  | **CI only — green**  | Not run locally: the authoring sandbox has no Chromium and Playwright's CDN is unreachable. CI job `typecheck · lint · test · build · e2e` passed on `20bd289`, browser step included — all seven specs, three of them new here.                                                                                                             |
| `pnpm format:check`              | **exit 1, baseline** | The same 10 pre-existing files as before this change. Four of them (`index.html`, `hud.ts`, `BootScene.ts`, `styles.css`) are among the edits here and stay flagged as whole files, exactly as on `50b98bb`; every new file is Prettier-clean. The four remain unformatted on purpose, per the standing rule against repo-wide reformatting. |

## What the wall-drag slice added

| File                                                            | Purpose                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/client/src/villageWallPlacement.ts`                       | The pure half of a stroke. `extendWallPath` turns sampled pointer tiles into an ordered, unique, orthogonally contiguous path (jump interpolation, duplicate suppression, a fixed diagonal tie-break); `planWallStroke` replays it through `applyCommand` on a rolling draft and stops at the first refusal; `wallStrokeFeedback` turns the result into counted, localised copy.                    |
| `apps/client/src/scenes/BootScene.ts`                           | Gesture arbitration. In wall mode the primary pointer draws instead of panning, the draft is redrawn after every sample, and release re-plans against the live state, adopts the draft, saves once and keeps the mode open. Escape/Cancel, a second pointer, `pointercancel`, `pointerupoutside` and a read-only transition discard the draft instead of committing it.                             |
| `apps/client/src/hud.ts`, `i18n/en.json`                        | A per-mode standing instruction (`placement.wallInstructions`) that survives the pointer leaving the village, plus fourteen wall strings. The shop's detail line also stops printing a literal `{size}` (the heading already shows the footprint).                                                                                                                                                  |
| `apps/client/test/villageWallPlacement.test.ts`                 | 32 tests: path order and interpolation, orthogonal adjacency and the diagonal tie-break, duplicate suppression, preview purity through `hashState()`, per-segment cost/occupancy/builder effects, preview/commit agreement, every refusal code stopping at the first rejection with the prefix kept, zero-accepted producing no state/events/save, partial reporting, read-only refusal and Cancel. |
| `apps/client/test/wallPlacementHud.test.ts`                     | 3 tests: the drag copy survives `none` and `outside`, other modes keep their tap copy, and the override is forgotten when the mode changes.                                                                                                                                                                                                                                                         |
| `apps/client/test/keepTwoVillageFixture.test.ts`                | 4 tests that run the Keep 2 fixture through the real envelope and state validators, and assert it differs from the starter only in the Keep level.                                                                                                                                                                                                                                                  |
| `e2e/phase3-wall-drag.spec.ts`, `e2e/support/keepTwoVillage.ts` | Four Chromium journeys: the locked starter, a Keep 2 drag → save → reload, Escape / blocked tile / rock-stopped prefix / re-crossed tile, and a camera pan outside the mode. The Keep 2 village is a valid schema-v2 fixture restored through the ordinary boot path — it is **not** item-18 proof.                                                                                                 |

`packages/sim-core`, `packages/game-data`, the command protocol and the save schema are untouched:
a line is N ordinary `PlaceBuilding` commands, and the simulation checks each one exactly as it
checks a tap. The rules also cap the first stroke at two segments with two builders (one builder per
wall, D27), so the browser suite proves the accepted prefix plus an honest `no_builder` stop rather
than a line the game would never allow. Construction time is exercised through the real restore
path: the suite saves a stroke, moves the frozen clock past the wall's `finishAt` and reloads, so
`catchUp` — the code a returning player runs — finishes the walls and frees their builders.

## Verification (wall-drag slice)

| Command                          | Result               | Notes                                                                                                                                                                                                                                                                                             |
| -------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | **exit 0**           | Lockfile unchanged.                                                                                                                                                                                                                                                                               |
| `pnpm lint`                      | **exit 0**           | Includes the new module, three unit-test files and the new spec.                                                                                                                                                                                                                                  |
| `pnpm typecheck`                 | **exit 0**           | 7 projects, incl. `e2e/` and `playwright.config.ts`.                                                                                                                                                                                                                                              |
| `pnpm test`                      | **exit 0**           | 41 files / 811 tests (was 38 / 771), including 40 new tests.                                                                                                                                                                                                                                      |
| `pnpm test:coverage`             | **exit 0**           | 97.68 % stmts · 92.34 % branches · 100 % functions · 97.68 % lines. Measures `packages/sim-core/src/**/*.ts` only; it is not a client-coverage figure.                                                                                                                                            |
| `pnpm build`                     | **exit 0**           | Client bundle built.                                                                                                                                                                                                                                                                              |
| `pnpm test:e2e`                  | **CI only — green**  | Not run locally: the authoring sandbox has no Chromium and Playwright's CDN is unreachable. CI job `typecheck · lint · test · build · e2e` passed on `b3d0ee1` (run 39666145694) with the browser step included — eleven tests across four spec files, four of them new here.                     |
| `pnpm format:check`              | **exit 1, baseline** | The same 10 pre-existing files as before this change. Two of them (`hud.ts`, `BootScene.ts`) are edits here and stay flagged as whole files, exactly as at `05dca39`; every new file is Prettier-clean. They remain unformatted on purpose, per the standing rule against repo-wide reformatting. |

## What the upgrade-controls slice added

| File                                               | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/client/src/villageUpgradeControls.ts`        | The pure previews. `getUpgradeSpeedUp` prices the remaining time with `speedUpCost` and reports the balance next to it; `getUpgradeCancel` takes the refund from `refundFor` with the same `started` answer the command uses, reports the price that was paid, and flags `removesBuilding` for a level-0 construction. Neither is a second rulebook: every number comes from the shared function, and nothing is written back.                                                                                                                                                                                   |
| `apps/client/src/villageUpgrade.ts`                | The `in_progress` snapshot carries the Speed Up preview, computed at the instant it already uses for `remainingMs`, so the existing one-second HUD refresh keeps countdown, price and affordability on the same tick. No second timer exists.                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/client/src/hud.ts`, `apps/client/index.html` | Two controls appear only while work is in flight, and both are retired (hidden **and** un-targeted) for every other panel state. Speed Up shows `Speed Up · N gems`, disabled with an explicit shortfall line when unaffordable, and a plural-correct `aria-label`. Cancel Upgrade opens a native `<dialog>` — browser-owned modality, focus containment and Escape — whose body is generated from the preview and whose confirm button is the only path to the command. Focus starts on the safe choice.                                                                                                        |
| `apps/client/src/scenes/BootScene.ts`              | `speedUpBuildingUpgrade` and `cancelBuildingUpgrade` both go through `runVillageAction`, so the read-only guard and the rules engine apply to the real action path. `adoptActionState` is the single success path (state, save, resources, builders, shop, entities, selection); `reportActionRefusal` refreshes the view without adopting or persisting anything. Opening a confirmation mutates nothing, and the dialog is retired if the work finishes underneath it.                                                                                                                                         |
| `apps/client/src/i18n/en.json`                     | 23 strings. The two consequence sentences name what actually happens and both state that the resources already paid are not returned; they are chosen from the preview, never hard-coded per building.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `apps/client/test/villageUpgradeControls.test.ts`  | 13 tests: preview price equals the command's charge at the same instant, the price never falls below the configured floor and time is clamped, affordability at exact balance and one short, both `none` cases, purity, no refund for begun work matching `UpgradeCancelled`, paid-cost disclosure, level-0 removal matching `BuildingRemoved`, level preservation, the unstarted-work refund following `refundFor` rather than a hard-coded zero, and both previews clearing after a speed-up or a cancel.                                                                                                      |
| `apps/client/test/upgradeControlsHud.test.ts`      | 20 tests on the real `Hud` with a fake root: price and enabled state, disabled + shortfall explanation, re-evaluation when the clock moves, controls hidden when idle, ids dropped when the panel hides, accessible names, both dialog consequence texts, dismiss and Escape dispatching nothing, confirm dispatching exactly one id, a cleared id commanding nothing, the dialog closing when the selection moves or the work finishes, staying open on a same-building refresh with a live trigger underneath, and dispatch routing, and singular wording for a one-gem price in both the button and the note. |
| `apps/client/test/villageActions.test.ts`          | 3 tests through `runVillageAction`: Speed Up is priced and charged by the simulation (and the input is untouched), insufficient gems is a `rejected` refusal with no state to adopt, and cancelling an ordinary upgrade keeps the level and frees the builder. The read-only sweep also covers `SpeedUp` and `CancelUpgrade`.                                                                                                                                                                                                                                                                                    |
| `e2e/phase3-upgrade-controls.spec.ts`              | Six Chromium journeys: (1) upgrade → inspect → Speed Up → reload, (2) ordinary upgrade → Cancel keeps level 1, (3) level-0 construction → Cancel removes the building, frees the tile and survives reload, (4) zero gems → Speed Up disabled with the exact shortfall, (5) read-only session → no controls, refusal and no write, (6) dismiss and Escape → no change, no write, and the work still finishes.                                                                                                                                                                                                     |

`packages/sim-core`, `packages/game-data`, the command protocol, the save schema and every balance
number are untouched. The gem price, the refund fraction, the cost/duration curves, the builder
count and the Keep progression are all read from the same configuration the commands read. The
scenario this slice cannot exercise is the queued-item refund: with no builder queue (D‑note in
`DECISIONS.md`), a builder is always assigned, so `startedUpgrade: 0` applies and the dialog says
"not refunded". The preview would follow a configuration change without a code change.

## Verification (upgrade-controls slice)

| Command                          | Result                      | Notes                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm install --frozen-lockfile` | **exit 0**                  | Lockfile unchanged; no dependency added.                                                                                                                                                                                                                                                                                                                           |
| `pnpm lint`                      | **exit 0**                  | Includes the new module, two new unit-test files and the new spec.                                                                                                                                                                                                                                                                                                 |
| `pnpm typecheck`                 | **exit 0**                  | 7 projects, including `e2e/` and `playwright.config.ts`.                                                                                                                                                                                                                                                                                                           |
| `pnpm test`                      | **exit 0**                  | 45 files / 889 tests (was 42 / 837), +52 tests from this slice.                                                                                                                                                                                                                                                                                                    |
| `pnpm test:coverage`             | **exit 0**                  | 97.68 % statements · 92.32 % branches · 100 % functions · 97.68 % lines, above the 90/85/90/90 thresholds. Covers `packages/sim-core/src/**/*.ts` only; it is not a client-coverage figure.                                                                                                                                                                        |
| `pnpm build`                     | **exit 0**                  | Client bundle built.                                                                                                                                                                                                                                                                                                                                               |
| `pnpm test:e2e`                  | **CI green, previous head** | Not runnable in the authoring sandbox (no Chromium; `cdn.playwright.dev` is unreachable). CI run **49246214410** passed all 18 browser tests on `9645493`; that result predates this corrective pass, whose 19-test suite is proven **only** by the run recorded in the PR. Journey count is 7 here, so 18 is historical.                                          |
| `pnpm format:check`              | **exit 1, baseline**        | 9 pre-existing files, down from 10 (`styles.css` had five stray blank lines and is now clean). `index.html`, `hud.ts` and `BootScene.ts` are edited here and were already flagged as whole files at `3a24a17`; the lines this slice adds are Prettier-clean and the pre-existing violations were left alone, per the standing rule against repo-wide reformatting. |
| `git diff --check`               | **exit 0**                  | No whitespace errors.                                                                                                                                                                                                                                                                                                                                              |

## Verification instructions

```bash
pnpm install                 # dependencies (Playwright is a root devDependency, pinned)
pnpm exec playwright install chromium   # browser binary, once per machine
pnpm test                    # Vitest unit tests (does not collect e2e/*.spec.ts)
pnpm test:e2e                # browser smoke test; starts Vite on :5173
pnpm lint && pnpm typecheck  # typecheck now also covers e2e/ and playwright.config.ts
```

## Remaining Phase 3 gaps

1. Build/upgrade progress bars and completion toasts (items 11, 12).
2. Shop categories and the placement pattern overlay (items 4, 5).
3. Keyboard paths for placement/collection, and unit tests for the placement and selection
   state machines (items 15, 17).
4. Keep 2 end-to-end and a 300-object performance measurement (items 18, 19).
