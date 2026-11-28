# Trace import and reference flows (Design 3 / P2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Import fbtrace runs from a capture store into a rebuildable SQLite index and turn a passing run into a stale-checked reference flow in `.flowbook/flows/`.

**Architecture:** `packages/trace` gains the store reader (manifest + hashes), the index (`node:sqlite`) and a pure summarizer (decoded events → folded per-task call trees → flow records). `packages/cli` gains `flowbook trace import | runs | show | promote` in a new `trace-commands.ts` and an evidence warning in `check`. `packages/core` gains the `reference` and `store` records. `fixtures/trace-sample` gains a harness script and a checked-in reference.

**Tech Stack:** TypeScript (NodeNext, strict), zod 4, `node:sqlite` (`DatabaseSync`, Node ≥ 22.13), vitest 2, POSIX sh, gcc.

**Spec:** [docs/superpowers/specs/2026-11-28-reference-flows-design.md](../specs/2026-11-28-reference-flows-design.md). Read it before your task; this plan argues from it.

## Global Constraints

- Node from nvm: prefix shell commands with `export PATH=$HOME/.nvm/versions/node/v22.23.4/bin:$PATH`.
- Implementers do not commit and do not run `pnpm add`/`pnpm install`. The coordinator has already added `zod` (`^4.6.7`) to `packages/trace`.
- The repo is public: no employer, product, board or vendor names anywhere; fixtures are synthetic.
- `packages/core` stays browser-safe (no Node imports).
- Anchors are `file + symbol`; never store line numbers. Unknown fields are errors (`.strict()`).
- Capture format v1 is unchanged; P2 consumes `TraceEvent` / `DecodeSummary` from `packages/trace/src/decode.ts` as they are.
- Load SQLite lazily with `process.getBuiltinModule('node:sqlite')` (type-only `import type` at the top), so the CLI can filter the ExperimentalWarning before it loads.
- Index path `<root>/.flowbook/cache/index.sqlite`; `<root>/.flowbook/cache/.gitignore` contains `*\n`.
- Reference flow file `.flowbook/flows/ref.<slug>.jsonl`, flow id `ref.<slug>`, slug = test with `[^A-Za-z0-9._-]` → `-`.
- Default step budget 300. Tandem repeat block length ≤ 8.
- Promote refusal reasons, exact strings: `verdict`, `drops`, `corrupt`, `dirty`, `commit`.
- Run each task's tests with `pnpm test -- <path>` after `pnpm build` of the packages it depends on.

## Review Focus

1. **A run whose capture ends mid-call** (every task blocked in a loop): open calls must close at the end and show `(open at end)`, not vanish or break nesting. Test in Task 4.
2. **A static function with the same name in two files**: two nodes (`name@file.c`), both anchored correctly, never merged. Test in Task 4.
3. **The source changed after the run but before promote**: fingerprints come from the run's commit, so the new reference is immediately stale in `check`. Test in Task 5.
4. **The capture store missing, or the run deleted from it**: `check` stays exit 0 under `--strict`; warns only when the store exists but the run is gone. Test in Task 5.
5. **Importing the same store twice, or a run whose files changed after import**: second import is a no-op; a hash mismatch is reported and the run skipped with exit 1, not imported. Test in Task 2.

---

## File map

| File                                                                                                                                    | Task | Responsibility                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------- |
| `packages/core/src/schema.ts`, `parse.ts`, `validate.ts`                                                                                | 1    | `reference` + `store` records, `Flow.reference`, `Config.store` |
| `skill/flowbook/references/schema.md`                                                                                                   | 1    | document both records                                           |
| `packages/trace/src/store.ts` (+ test)                                                                                                  | 2    | manifest schema, store path, list/read/verify runs              |
| `packages/trace/src/db.ts` (+ test)                                                                                                     | 3    | SQLite index: open/rebuild, import, read back                   |
| `packages/trace/src/summarize.ts` (+ test)                                                                                              | 4    | events → folded trees, budget, text, flow records               |
| `packages/resolver/src/git.ts`                                                                                                          | 5    | `repoTopFor`                                                    |
| `packages/cli/src/trace-commands.ts` (+ tests in `cli.test.ts`)                                                                         | 5    | import / runs / show / promote; check evidence                  |
| `packages/cli/src/main.ts`, `commands.ts`                                                                                               | 5    | wiring, help, warning filter, shared decode setup               |
| `fixtures/trace-sample/*`, `skill/flowbook/SKILL.md`, `clib/fbtrace/README.md`, `CLAUDE.md`, `packages/trace/src/reference.e2e.test.ts` | 6    | harness script, requests arg, docs, end-to-end test             |

Dependencies: Tasks 1–4 are independent (run in parallel). Task 5 needs 1–4. Task 6 needs 5.
Reviewers: Task 4 and Task 5 get task reviewers; final whole-branch review on the most capable model.

---

### Task 1: `reference` and `store` records in core

**Files:**

- Modify: `packages/core/src/schema.ts`, `packages/core/src/parse.ts`, `packages/core/src/validate.ts`
- Modify: `skill/flowbook/references/schema.md`
- Test: `packages/core/src/core.test.ts`

**Interfaces:**

- Produces (exported from `@flowbook/core`):
  - `ReferenceRecord` zod + type: `{ kind: 'reference'; test: string (min 1); run: Id; commits: Record<string, string> (≥1 entry, values /^[0-9a-f]{7,64}$/); started: string; build: string; events: int ≥0; drops: int ≥0; unresolved: int ≥0; maxSteps: int >0; forced?: ('verdict'|'drops'|'corrupt'|'dirty'|'commit')[] (min 1) }`, `.strict()`, added to `FlowFileRecord`.
  - `StoreRecord`: `{ kind: 'store'; path: string (min 1) }`, `.strict()`, added to `ConfigFileRecord`.
  - `Flow.reference?: Located<ReferenceRecord>`; `Config.store?: Located<StoreRecord>`.
  - `REFERENCE_TAG = 'reference'`.

- [ ] **Step 1: Write failing tests** in `core.test.ts`:
  - `parses a reference record into flow.reference` — a flow tagged `reference` with one reference record; `flow.reference.run` equals the input, no diagnostics.
  - `rejects unknown fields on reference` — `{"kind":"reference",...,"extra":1}` → an error diagnostic.
  - `errors on a second reference record` — message `only one reference record is allowed per file`.
  - `errors on a reference in a flow not tagged reference` — message `a reference record needs the flow to be tagged "reference"`.
  - `parses a store record into config.store`; `errors on a second store record` — message `only one store record is allowed`.
- [ ] **Step 2: Run** `pnpm test -- packages/core` → the new tests FAIL.
- [ ] **Step 3: Implement** the schemas, the `parseFlow`/`parseConfig` changes (first record wins; extra ones → error on their line) and the tag check in `validateFlow` (error on the reference record's line).
- [ ] **Step 4: Rebuild core** (`pnpm --filter @flowbook/core build`) so `schema/flowbook.schema.json` regenerates; run `pnpm test -- packages/core` → PASS; `pnpm typecheck` → clean (webview and extension compile against the new `Flow`).
- [ ] **Step 5: Document** both records in `skill/flowbook/references/schema.md`: field table, "written by `flowbook trace promote`; do not edit reference flows by hand", and the `store` path resolution order (`--store`, `FLOWBOOK_STORE`, config; relative to the root).

---

### Task 2: Capture store and run manifest

**Files:**

- Create: `packages/trace/src/store.ts`, `packages/trace/src/store.test.ts`
- Modify: `packages/trace/src/index.ts` (exports)

**Interfaces:**

- Consumes: `Config.store` type from Task 1 is **not** needed: `resolveStore` takes the configured path as a string.
- Produces:
  - `RunManifest` zod schema + type, `.strict()`: `{ format: 1; run: string (Id pattern /^[A-Za-z0-9][A-Za-z0-9._-]*$/); test: string (min 1); verdict: 'pass'|'fail'|'error'|'unknown'; started: string (ISO 8601, parsable by Date); commits: Record<string,string> (≥1); dirty: boolean; capture: string; elf: string; files: Record<string, string> (values /^sha256:[0-9a-f]{64}$/); report?: string; network?: string }`.
  - `resolveStore(root: string, opts: { flag?: string; env?: string; config?: string }): string | undefined` — first defined of flag, env, config; relative paths resolve against `root`; returns an absolute path (existence not checked).
  - `listRunDirs(store: string): string[]` — absolute paths of `<store>/runs/*` that contain `run.json`, sorted by name; `[]` when `runs/` is absent.
  - `interface StoredRun { dir: string; manifest: RunManifest; manifestHash: string /* sha256 hex of run.json bytes */; capture: Uint8Array; elf: Uint8Array }`
  - `readRun(dir: string): StoredRun` — throws `Error` with these messages: `<dir>/run.json: <zod issue path>: <message>`; `run "<run>" does not match its directory "<name>"`; `<path>: not listed in files` (capture and elf must both be listed); `<path>: hash mismatch`; `<path>: cannot read`.

- [ ] **Step 1: Write failing tests** in `store.test.ts` (temp dirs with `mkdtempSync`): a valid run reads back with the right bytes and a 64-hex `manifestHash`; an extra manifest field fails; run/dir mismatch fails; a byte changed in the capture → `hash mismatch`; capture missing from `files` → `not listed in files`; `elf: "../../elf/x.elf"` resolves relative to the run dir; `listRunDirs` skips a directory without `run.json` and returns sorted paths; `resolveStore` precedence (flag > env > config) and relative resolution against root; **Review Focus 5:** reading the same unchanged run twice yields the same `manifestHash`.
- [ ] **Step 2: Run** `pnpm test -- packages/trace/src/store.test.ts` → FAIL.
- [ ] **Step 3: Implement** with `node:crypto` `createHash('sha256')`. Verify every entry of `files` (not only capture and elf).
- [ ] **Step 4: Run** the tests → PASS.

---

### Task 3: SQLite index

**Files:**

- Create: `packages/trace/src/db.ts`, `packages/trace/src/db.test.ts`
- Modify: `packages/trace/src/index.ts` (exports)

**Interfaces:**

- Consumes: `TraceEvent`, `DecodeSummary` (`decode.ts`); `RunManifest` (Task 2: import the type from `./store.js`; if Task 2 is not merged yet, the type is exactly as in Task 2's Interfaces).
- Produces:
  - `INDEX_SCHEMA_VERSION = 1`.
  - `interface RunRow { run: string; test: string; verdict: string; started: string; commits: Record<string,string>; dirty: boolean; buildId: string; manifestHash: string; dir: string; importedAt: string; events: number; summary: DecodeSummary }`
  - `class TraceIndex` with `static open(root: string, opts?: { rebuild?: boolean }): TraceIndex`, `manifestHash(run: string): string | undefined`, `importRun(m: RunManifest, manifestHash: string, dir: string, summary: DecodeSummary, events: TraceEvent[]): void`, `runs(filter?: { test?: string }): RunRow[]` (ordered by `started`, then run), `run(id: string): RunRow | undefined`, `events(run: string): TraceEvent[]` (in original order, same objects as decoded, absent fields stay absent), `close(): void`.
- Schema as in the spec ("Index" section): tables `meta(key, value)`, `runs`, `functions(id, name, file, symbol, UNIQUE(name, file, symbol))`, `events(run, seq, ctx, kind, us, depth, fn_id, event, args, instance, count, host_ns, text)`, indexes `(run, seq)` and `(run, ctx, seq)`.

- [ ] **Step 1: Write failing tests** in `db.test.ts`: `open` creates `.flowbook/cache/index.sqlite` and `.flowbook/cache/.gitignore` (`*\n`); importing a run and reading back `events()` deep-equals the input (cover every `TraceEvent` kind, an event with `anchor`, one without, `args`, `instance`, `hostNs`); re-importing the same run id replaces its rows (no duplicates); `runs({test})` filters and orders by `started`; `open` on a file whose `meta.schema_version` is `0` deletes and recreates it (runs list empty afterwards); `rebuild: true` empties the index; 10 000 events import inside one transaction in under 2 s.
- [ ] **Step 2: Run** `pnpm test -- packages/trace/src/db.test.ts` → FAIL.
- [ ] **Step 3: Implement** `db.ts` with `DatabaseSync` loaded via `process.getBuiltinModule('node:sqlite')`, prepared statements, `BEGIN`/`COMMIT` around one run's import, `PRAGMA journal_mode = WAL`.
- [ ] **Step 4: Run** the tests → PASS.

---

### Task 4: Summarizer (events → reference flow)

**Files:**

- Create: `packages/trace/src/summarize.ts`, `packages/trace/src/summarize.test.ts`
- Modify: `packages/trace/src/index.ts` (exports)

**Interfaces:**

- Consumes: `TraceEvent`, `FnAnchor`; `InstanceRecord`, `FlowFileRecord`, `ReferenceRecord` types from `@flowbook/core` (Task 1; for `ReferenceRecord` use the shape in Task 1's Interfaces).
- Produces:

```ts
export interface FnRef {
  name: string;
  anchor?: FnAnchor;
}
export type Item =
  | { type: 'call'; fn: FnRef; children: Item[]; openAtEnd?: true; cutCalls?: number }
  | {
      type: 'signal';
      kind: 'event' | 'mark';
      fn?: FnRef;
      name: string;
      argNames: string[];
      values: number[][]; /* per arg, every occurrence */
    }
  | { type: 'loop'; count: number; body: Item[] }
  | { type: 'variants'; fn: FnRef; count: number; variants: { count: number; item: Item }[] };
export interface TaskTree {
  ctx: string;
  firstUs: number;
  items: Item[];
}

export function summarizeRun(
  events: TraceEvent[],
  opts: { instances: InstanceRecord[]; maxDepth?: number },
): TaskTree[];
export function countSteps(tasks: TaskTree[]): number;
export function summarizeWithBudget(
  events: TraceEvent[],
  opts: { instances: InstanceRecord[]; maxSteps: number },
): { tasks: TaskTree[]; cutDepth?: number };
export function signalLabel(
  s: Extract<Item, { type: 'signal' }>,
  instances: InstanceRecord[],
): string;
export function renderText(
  tasks: TaskTree[],
  opts: { instances: InstanceRecord[]; ctx?: string },
): string[];
export interface RefMeta {
  test: string;
  reference: ReferenceRecord;
  cutDepth?: number;
}
export function toFlowRecords(
  tasks: TaskTree[],
  meta: RefMeta,
  instances: InstanceRecord[],
): FlowFileRecord[];
export function refSlug(test: string): string;
```

**Algorithm (the parts the signatures don't fix):**

- **Trees:** per `ctx`, in event order. `enter` opens a call under the current open call (or at task level); `exit` closes the innermost open call with that `fn` (closing any opened after it); an `exit` with no match is ignored. `event`/`mark` become a `signal` under the innermost open call (task level when none). `drop`/`hostmark` are skipped. At the end every open call gets `openAtEnd: true`. `maxDepth`: an `enter` with `depth > maxDepth` is not added; the kept ancestor's `cutCalls` counts it; signals inside go to the nearest kept ancestor. `firstUs` = `us` of the ctx's first event; tasks sorted by `firstUs`, then ctx name.
- **FnRef key:** `name + '\0' + (anchor?.file ?? '')` — the same name in two files is two functions.
- **Shape (string):** `call`: `C(<key>,<openAtEnd?>,<cutCalls?>)[child shapes]`; `signal`: `S(<kind>,<name>,<argNames>)`; `loop`: `L(<count>)[body]` — loops with equal bodies but different counts are different shapes; `variants`: `V(<key>)` (mix and count ignored, so outer levels still fold).
- **Fold, applied to every children list bottom-up (children first):**
  1. Tandem repeats: scan left to right; at `i`, for period `p` in 1..8 count repeats `k` of `list[i..i+p)`; take the `p` with the largest `p*k` (`k ≥ 2`; tie → smaller `p`); emit `loop{count:k, body: merged}` and skip `p*k`; else emit `list[i]`. Merging: the body is the first repetition with signal `values` concatenated position by position from every repetition (shapes are equal, so the trees align).
  2. Variants: maximal runs (length ≥ 2) of consecutive _fn-units_ with the same FnRef key and ≥ 2 distinct shapes, where an fn-unit is a `call` of F (count 1) or a `loop` whose body is exactly one `call` of F (count = loop count). Replace the run with `variants{fn, count: Σ, variants}`: one entry per distinct shape in first-occurrence order, count summed, values merged.
- **Step count:** each `call` and each `signal` is one step (a task-level call is the task-node → function step); `loop`/`variants` count their contents once.
- **Budget:** `summarizeWithBudget` tries no `maxDepth` first; if `countSteps > maxSteps`, retries with `maxDepth` = (deepest depth seen − 1) down to 0, returning the first that fits (`cutDepth` set); depth 0 is returned even if still over.
- **Labels:** `signalLabel`: mark → `mark <name>`; event without args → `<name>`; else `<name> ` + per arg, joined `, `: one distinct value → `<arg>=<v>`; 2–4 distinct → `<arg>∈{a,b,c}` (sorted ascending); more → `<arg> <min>–<max>`; for the configured instance arg (`instances` entry with this event name) append ` (<n> instances)` (n distinct). Call label: function name, + ` (open at end)`, + ` (+<n> calls below)`. Loop label `×<n>`; variants label `<fn> ×<n>, <k> variants, order not kept`; variant label `variant <i>: ×<c>`; par label `task <ctx>`.
- **Flow records**, in this order: `flow` (`id: ref.<slug>`, `title: Reference: <test>`, `tags: ['reference']`, `entry`: first task node, `summary`: ``Reference flow for test `<test>`, generated by `flowbook trace promote`; do not edit. Tasks: <ctx list>. Sections are per task; the order between tasks is not implied.`` + (when `cutDepth` is set) ` Calls deeper than level <d> are folded into their callers.`), the `reference` record as given, task nodes (`task.<slug(ctx)>`, title `task <ctx>`), function nodes in first-use order (id = `refSlug(name)`; when two FnRefs share a name, both become `<slug(name)>@<file base>`; `anchor` when resolved, no `fp`/`verified`), steps (`s1…`, seq 1..N in depth-first order, tasks in order; `call` from parent function node or task node to callee; `signal` self-step on its function node or, at task level, on the task node), blocks (`b1…` in the order they open: one `par` per task with all its steps, a `loop` per loop, per variants one `loop` with the variants label containing one `loop` per variant).

- [ ] **Step 1: Write failing tests** in `summarize.test.ts`, building `TraceEvent[]` by hand (a helper `call(ctx, fn, depth, children)` that emits enter/…/exit with rising `us`):
  - `folds 50 identical iterations into ×50` — app task `app_task` with 50×[`app_kind`, event `req_post` (id=i, kind=i%3), `stack_post`→`mbox_post`]; `renderText` equals exactly:
    ```
    task app
      app_task
        ×50
          app_kind
          req_post id 1–50 (50 instances), kind∈{0,1,2}
          stack_post
            mbox_post
    ```
    (with `instances: [{kind:'instance', event:'req_post', arg:'id'}]`).
  - `tandem repeat of period 3` — `[a b c] ×4` → one loop of 3; `[a a b]` → `loop ×2 [a]`, `b`.
  - `variants of one function` — 47× `step` with child `x`, 3× `step` with child `y` interleaved → one `variants` with counts 47 and 3, order of first occurrence; label `step ×50, 2 variants, order not kept`.
  - **Review Focus 1:** `open call at end of capture` — `stack_task` → `mbox_fetch` entered, never exited → both `openAtEnd`, label `mbox_fetch (open at end)`, nesting intact.
  - `unmatched exit is ignored`.
  - **Review Focus 2:** `same static name in two files` — `helper` anchored in `a.c` and in `b.c` → nodes `helper@a.c` and `helper@b.c`, each with its anchor.
  - `budget cuts deepest level first and keeps signals` — a tree of 3 levels over a budget of 4 steps → `cutDepth` 2 (or the first that fits), the cut call labelled `(+n calls below)`, a signal from level 3 present at level 2.
  - `toFlowRecords output passes core validation` — parse the records' JSONL with `parseFlow` + `validateFlow` → zero diagnostics; ids, seq 1..N contiguous; same input twice → identical JSON.
  - `signalLabel formats` — one value, 2–4 values, range, no args, mark.
- [ ] **Step 2: Run** `pnpm test -- packages/trace/src/summarize.test.ts` → FAIL.
- [ ] **Step 3: Implement** `summarize.ts` (pure: no Node imports, so it could move to core later).
- [ ] **Step 4: Run** the tests → PASS.

---

### Task 5: CLI — import, runs, show, promote, check evidence

**Files:**

- Create: `packages/cli/src/trace-commands.ts`
- Modify: `packages/cli/src/main.ts` (options `store`, `rebuild`, `promote`, `force`, `max-steps`, `ctx`, `depth`, `test`; dispatch; help text; warning filter), `packages/cli/src/commands.ts` (extract the decode setup of `traceDecode` into an exported `decodeSetup(ctx, compileCommands?)` returning `{ anchorOf, instances, warnings }`; `check` gains `store?: string` and the evidence warning), `packages/resolver/src/git.ts` (+ export)
- Test: `packages/cli/src/cli.test.ts`

**Interfaces:**

- Consumes: Task 1 records; Task 2 `resolveStore`, `listRunDirs`, `readRun`, `RunManifest`; Task 3 `TraceIndex`; Task 4 `summarizeWithBudget`, `renderText`, `toFlowRecords`, `refSlug`; existing `decode`, `parseElf`, `fileAtCommit`, `headCommitFor`, `Resolver.listSymbols/match`.
- Produces:
  - `repoTopFor(root: string, path: string): string | undefined` in `git.ts` (`git rev-parse --show-toplevel` from the file's directory).
  - `traceImport(ctx, dirs: string[], opts: { store?: string; rebuild?: boolean; promote?: boolean; compileCommands?: string }): number`
  - `traceRuns(ctx, opts: { store?: string; test?: string; json?: boolean }): number`
  - `traceShow(ctx, run: string, opts: { store?: string; ctx?: string; depth?: number; json?: boolean }): number`
  - `tracePromote(ctx, run: string, opts: { store?: string; force?: boolean; maxSteps?: number; out?: string }): number`
  - `check(ctx, opts: { strict?; json?; store? })`.

Behaviour (beyond the spec's "Commands" section):

- Store: `resolveStore(root, { flag: opts.store, env: process.env.FLOWBOOK_STORE, config: ws.config.store?.path })`. Import/runs/show/promote with no store → `error: no capture store (use --store, FLOWBOOK_STORE or a store record)`, exit 1.
- `import` line per run: `<run>  <test>  <verdict>  <events> events  <drops> drops` (+ `  (unchanged)` when the manifest hash equals the index's, which skips the decode). Errors: `error: <run dir>: <message>`, run skipped, exit 1 at the end. `--promote`: per test among the runs imported or unchanged in this call, the latest `started` with verdict `pass`, only when `.flowbook/flows/ref.<slug>.jsonl` does not exist; refusals and slug collisions print and make the exit code 1 (final review I4). A missing store directory is an error, exit 1 (M1).
- `show`/`promote` on a run not in the index import it from `<store>/runs/<run>` first.
- `promote`: refusal → `error: refusing to promote <run>: <reasons joined ", "> (use --force)` exit 1, with reasons from: verdict ≠ pass, `summary.drops > 0`, `summary.corrupt > 0`, `dirty`, any anchored file whose repo has no entry in `commits` or whose `fileAtCommit` returns undefined. With `--force`, `reference.forced` lists them (in that order). Commit key for a file: `'.'` when `repoTopFor(file) === repoTopFor(root)`, else `relative(root, top)` (POSIX). Fingerprint: `resolver.match(anchor, resolver.listSymbols(file, textAtCommit))`; `verified` = that commit. When forced over `dirty` or `commit` for a file, use the working tree and set no `verified` for that node. A node whose symbol is not found at the commit is written without `fp` (it shows unstamped) and counted in a warning. Slug collision: an existing `ref.<slug>.jsonl` whose reference `test` differs → error. Writes JSONL (one record per line, trailing newline) to `opts.out` or the flow path; prints `<flow path>: <steps> steps, <nodes> nodes, <tasks> tasks[, cut below depth <d>]`.
- `check` evidence: when the resolved store directory exists, each flow with a `reference` whose `<store>/runs/<run>/run.json` is missing → warning on the reference line: `evidence unavailable: run <run> is not in the capture store`. No store or missing directory → no output.
- `main.ts`: before anything loads SQLite, wrap `process.emitWarning` to drop warnings whose type/name is `ExperimentalWarning` and message mentions `SQLite`; pass every other warning through.

- [ ] **Step 1: Write failing tests** in `cli.test.ts` (`describe('trace store commands')`), reusing `testing/elf-builder.ts` and `testing/encode.ts` as the existing `trace decode` tests do, inside a temp root that is a git repo (`git init`, a C file with `app_task`/`work`/`helper`, `compile_commands.json`, commit) and a temp store with runs whose captures call `app_task → work` 3× and one `FB_EVENT`:
  - import prints one line per run, a second import prints `(unchanged)`; **Review Focus 5:** a run with a tampered capture → `hash mismatch`, exit 1, other runs imported.
  - `runs` lists both runs and marks the promoted one with `*`.
  - `show` prints the folded tree (`×3`).
  - promote writes `.flowbook/flows/ref.<slug>.jsonl`; then `check --strict` exits 0 and the nodes are fresh; editing `work` in the working tree → `check --strict` exits 1 with `work` stale.
  - **Review Focus 3:** commit the run, edit and commit `work` again, then promote the earlier run → `check` reports `work` stale immediately (fp from the run's commit).
  - refusals: `verdict: fail`, drops in the capture, `dirty: true`, a commit sha not in the repo → each named in the error; `--force` writes and `forced` lists the reasons.
  - **Review Focus 4:** `check --strict` with no store configured → no evidence line, exit 0; with the store present and the run's directory deleted → `evidence unavailable: run <run> is not in the capture store`, still exit 0.
  - `import --promote` promotes only tests without a reference; promoting the same run twice produces identical bytes.
- [ ] **Step 2: Run** `pnpm build && pnpm test -- packages/cli` → new tests FAIL.
- [ ] **Step 3: Implement** `repoTopFor`, `decodeSetup` (refactor `traceDecode` to use it; its tests must stay green), `trace-commands.ts`, `check` evidence, `main.ts` wiring and help lines:
  ```
  flowbook trace import [<run-dir>...] [--rebuild] [--promote]
                                         decode runs from the capture store into the index
  flowbook trace runs [--test <t>] [--json]
                                         list imported runs (* = current reference)
  flowbook trace show <run> [--ctx <name>] [--depth <n>] [--json]
                                         a run summarized per task, repeats folded
  flowbook trace promote <run> [--force] [--max-steps <n>] [--out <file>]
                                         write the run as its test's reference flow
    --store <dir>  capture store (default: $FLOWBOOK_STORE, then the config's store record)
  ```
- [ ] **Step 4: Run** `pnpm build && pnpm test -- packages/cli` → PASS; `node packages/cli/dist/flowbook.js trace runs --store /nonexistent --root fixtures/cpp-sample` prints no ExperimentalWarning.

---

### Task 6: Fixture harness, end-to-end test, docs

**Files:**

- Modify: `fixtures/trace-sample/src/main.c`, `src/app/app.h`, `src/app/app.c` (requests argument), `fixtures/trace-sample/README.md`, `fixtures/trace-sample/.flowbook/config.jsonl` (store record `build/store`)
- Create: `fixtures/trace-sample/run-test.sh`, `packages/trace/src/reference.e2e.test.ts`
- Modify: `skill/flowbook/SKILL.md`, `clib/fbtrace/README.md` ("Writing runs for import" section), `CLAUDE.md` (commands block)
- The coordinator generates and checks in `fixtures/trace-sample/.flowbook/flows/ref.requests-50.jsonl` after this task.

**Interfaces:**

- Consumes: CLI from Task 5 (`packages/cli/dist/flowbook.js`).
- Produces: `run-test.sh <store> <test>` (test `requests-<n>`, n ≥ 1, else exit 2): builds into `${BUILD:-<fixture>/build}` via `build.sh` (once), writes `<store>/runs/<UTC yyyymmddTHHMMSSZ>-<test>[-<k>]/` with `capture.fbt` (the ring file: `trace-sample capture.fbt <ring-bytes> 0 <n>`, ring bytes `max(1048576, n*512)` rounded up to a power of two), the ELF copied to `<store>/elf/<build id>.elf`, `run.json` per the spec (`commits: {".": git rev-parse HEAD}`, `dirty` from `git status --porcelain -- src build.sh ../../clib/fbtrace` being non-empty, verdict `pass` on exit 0 else `fail`, sha256 for capture and elf); prints the run directory.
- `trace-sample <ring-file> [ring-bytes] [wait-reader-ms] [requests=50]`; `APP_REQUESTS` becomes a variable set from argv; default behaviour and `expected-summary.json` unchanged.

- [ ] **Step 1: Write the failing e2e test** `reference.e2e.test.ts` (pattern of `e2e.test.ts`: needs `pnpm build`, gcc): runs `run-test.sh <tmp store> requests-50` and `requests-3`; `trace import --store <tmp> --root fixtures/trace-sample` exits 0 with 2 lines; `trace promote <requests-50 run> --force --out <tmp>/ref.jsonl` exits 0; the output equals the checked-in `fixtures/trace-sample/.flowbook/flows/ref.requests-50.jsonl` record by record, except the `reference` record's `run`, `started`, `commits`, `build`, `forced` and nodes' `verified`; it has fewer than 40 steps; `trace show <requests-3 run>` contains `×3`; `check --strict --root fixtures/trace-sample --store <tmp>` exits 0 and prints `evidence unavailable` (the checked-in reference's run is not in the temp store).
- [ ] **Step 2: Implement** the requests argument, `run-test.sh` (POSIX sh, `set -eu`, SPDX header like `build.sh`, `sha256sum` with a `shasum -a 256` fallback), README (harness example, regenerating the reference: `./run-test.sh build/store requests-50 && pnpm flowbook trace import --root fixtures/trace-sample && pnpm flowbook trace promote <run> --root fixtures/trace-sample`), the skill section ("Reference flows": generated, read with `trace show`, promote only passing runs, a stale reference means re-run and re-promote, never hand-edit), the clib README section (store layout, `run.json` fields, one `commits` entry per repo), CLAUDE.md command lines for import/promote.
- [ ] **Step 3: Hand back to the coordinator**, who generates the reference (README command), checks `check --strict --root fixtures/trace-sample` is clean, and runs the e2e test → PASS.

---

## Coordinator steps after Task 6

- [ ] Volume measurement: `run-test.sh <store> requests-100000`, time `trace import` and `trace promote`, note index size and step count; record in the tracker (P2 ruling) and decide whether enter/exit storage needs compacting now.
- [ ] Screenshot the reference flow in the webview dev server (`?flow=ref.requests-50&view=sequence` with the trace-sample root wired into the harness if needed) and check it reads.
- [ ] Full CI sequence (CLAUDE.md), then update `docs/tracker.md` (P2 section with rulings) and `docs/roadmap.md`.
