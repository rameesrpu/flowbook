# Design 3 / P2 — Trace import and reference flows

Date: 2026-11-28. Status: approved and built (branch design-3-p2-reference-flows). Part of
the umbrella design [2026-11-28-code-intelligence-design.md](2026-11-28-code-intelligence-design.md)
(read that first); builds on P1 ([2026-11-28-trace-library-design.md](2026-11-28-trace-library-design.md),
[clib/fbtrace/FORMAT.md](../../../clib/fbtrace/FORMAT.md)).

## Intent

P1 turns one capture into anchored events. P2 makes runs **durable and queryable** and turns a
passing run into the **reference flow** for its test: a short, reviewable summary in git of what
the stack did in that test (which tasks ran, which functions they called in what order, which
trace events fired, what repeated), anchored to the code and flagged by `check` when the code
moves on.

An agent reading a reference flow should learn in one page what it would otherwise piece
together from twenty files: "in test T, task `stack` fetches from the mailbox, steps the
connection machine three times and calls the app back; this repeats 50 times, once per request
id".

Success:

- On `fixtures/trace-sample`, a script playing the harness writes runs into a capture store;
  `flowbook trace import` loads them; `flowbook trace promote` writes a reference flow that
  `check --strict` accepts, that the webview shows, and that is byte-for-byte reproducible from
  the same run (CI test).
- Editing a function that the reference names makes `check` report that node stale; deleting the
  run from the store makes `check` report "evidence unavailable" without failing.
- The reference flow for the fixture's 50-request test stays under 40 steps (repeats folded).

## Goals, non-goals, anti-goals

Goals:

- A **capture store** layout and run manifest (`run.json`) the user's harness writes.
- `flowbook trace import`: verify and decode runs from the store into a local SQLite **index**.
- `flowbook trace runs`: list what the index holds.
- `flowbook trace show <run>`: the summarized run as compact text (for agents, before P6 exists).
- `flowbook trace promote <run>`: write or replace the test's reference flow in git.
- A `reference` record in flow files naming the run, test and commit the flow came from.
- `check`: references are stale-checked like any flow; missing evidence is reported.
- Fixture: a harness script and two synthetic tests; one checked-in reference flow.

Non-goals:

- Diffing runs against a reference (P3). P2 stores what P3 needs; it does not compare.
- Cross-task hops (mailbox post → handler) as `async` steps. They need the connection rules
  joined with the trace; recorded as a follow-up (see "Later").
- Inferring `alt` structure beyond "same function, different bodies" (see Summarizing).
- Network captures and test-tool reports beyond storing their paths (P4).
- Windows; the VS Code extension reading the index (it only reads flow files).

Anti-goals:

- **A reference nobody can read.** A summary that is as long as the raw trace has failed; the
  flow has a step budget and drops depth before it drops breadth.
- **A reference that lies about freshness.** Fingerprints are taken from the source _at the
  run's commit_, never from whatever the working tree holds at promote time.
- **Silent promotion of a bad run.** A failed, dropped-event or dirty-build run is refused unless
  the user forces it, and a forced reference says so in its record.
- **Raw evidence in git.** Captures, ELFs and the index never enter the repo.

## Constraints (from the umbrella and P1)

- Capture store outside git, owned by the user's harness (cross-piece call 1); index in Node's
  built-in SQLite, rebuildable, Linux only (call 6); instance key from config (call 3); synthetic
  fixture only (call 2).
- Reference flows go to git and reuse the flow schema so the webview shows them. Schema changes
  touch `core/src/schema.ts`, `skill/flowbook/references/schema.md` and the fixtures together.
- `packages/core` stays browser-safe: summarizing (pure, on decoded events) may live in core or
  in `packages/trace`; anything touching SQLite or the file system lives in `packages/trace`.
- Capture format v1 is unchanged by P2. If Monday's hardware check changes it, only decode
  (P1) changes; P2 consumes `TraceEvent` and `DecodeSummary`.

## Approaches considered (shape of the reference flow)

- **A. One section per task, call trees with repeats folded (chosen).** Each task's activity is
  its own `par` block; inside it, the call tree as `call` steps, trace events and marks as
  `signal` self-steps, repeats as `loop` blocks. Stable across runs, because the order within one
  task is deterministic for a given test while the interleaving between tasks depends on timing.
  Cost: the order _between_ tasks is not shown (the flow summary says so).
- **B. One time-ordered sequence across tasks.** Shows cross-task order, but on hardware the
  interleaving changes run to run, so loops stop folding and every new reference would differ
  from the last. Rejected.
- **C. Events and marks only, no function calls.** Tiny, but loses "which function, in which
  task", the main thing an agent lacks. Rejected; it stays reachable as the budget's last
  fallback (depth 0).

## The design

### Capture store

A directory the harness owns. Its path comes from, in order: `--store <dir>`, the environment
variable `FLOWBOOK_STORE`, or a `store` record in `.flowbook/config.jsonl`
(`{"kind":"store","path":"../captures"}`, relative to the root or absolute). Layout:

```
<store>/
  runs/<run-id>/run.json        manifest (below)
  runs/<run-id>/<capture file>  fbtrace capture (drain file or ring dump)
  runs/<run-id>/...             report, network capture (P4), anything else
  elf/<name>.elf                optional shared ELFs, referenced from manifests
```

`run.json` (strict; unknown fields are errors so typos surface):

```json
{
  "format": 1,
  "run": "2026-11-30T09-12-03-requests-50",
  "test": "requests-50",
  "verdict": "pass",
  "started": "2026-11-30T09:12:03Z",
  "commits": { ".": "1fa97ec…", "third_party/rtos": "9c0d2e1…" },
  "dirty": false,
  "capture": "capture.fbt",
  "elf": "../../elf/trace-sample-3f2a.elf",
  "files": { "capture.fbt": "sha256:…", "../../elf/trace-sample-3f2a.elf": "sha256:…" },
  "report": "report.xml",
  "network": "frames.json"
}
```

- `run` must equal the directory name and match the flow `Id` pattern; `test` is free text (the
  reference file name is derived from it, see below). `verdict` is `pass | fail | error |
unknown`. `commits` maps each git repo the build used (its top-level path relative to
  `--root`, `"."` for the root's own repo; submodules and nested repos get their own entry) to
  the commit the firmware was built from, as a hex SHA (7-64 chars; names like `HEAD` are
  rejected). This follows the design rule that `verified` is the
  commit of the repo _containing the source file_. `dirty` says some build tree had local
  changes. Paths are relative to the run directory.
- `files` maps paths to content hashes; import verifies them and refuses a mismatch. `report`
  and `network` are optional and only stored as paths in P2.
- The fixture's harness script is the worked example; the trace library README gets a short
  "writing runs for import" section.

### Index

`<root>/.flowbook/cache/index.sqlite`, with `.flowbook/cache/.gitignore` containing `*` written
on first use (no user setup, never committed). A `meta` table holds a schema version; on a
mismatch the index is deleted and rebuilt from the store. Deleting it loses nothing.

Tables (P2 creates these; later pieces add their own):

- `runs` — run id (key), test, verdict, started, commit, dirty, build id, manifest hash, store
  path, imported-at, the decode summary as JSON (drops, corrupt, unresolved, ...).
- `functions` — id, name, anchor file, anchor symbol (null when unresolved).
- `events` — run id, sequence number, ctx, kind, µs, depth, function id, event name, args (JSON),
  instance. Index on (run, seq) and (run, ctx, seq).

All decoded events go in. The fixture is ~1.3 k events per run; the real volume per conformance
test is unknown until the hardware check (a measurement for Monday, see the end). The plan
includes a synthetic volume test (a long fixture run) and records import time and index size;
if it is too slow or too large, enter/exit storage gets compacted then, not now.

### Commands

All under `flowbook trace`, all taking `--root` and `--store`:

- `import [<run-dir>…] [--rebuild] [--promote]` — with no arguments, imports every run in the
  store that is new or whose manifest hash changed; `--rebuild` drops the index first. Per run:
  read and validate `run.json`, verify hashes, decode (the P1 path: build id check, anchors via
  `compile_commands.json`, instance config), write rows in one transaction. Prints one line per
  run (`requests-50  2026-…-requests-50  pass  1312 events  0 drops`). A run that fails to decode
  is reported and skipped; exit 1 if any run failed. A run whose `run.json` hash equals the
  index's is skipped without reading its other files. A store directory that does not exist is
  an error. `--promote` then promotes each imported passing run whose test has **no reference
  yet** (it never replaces one); a refused promote, or an existing file holding another test's
  reference (slug collision), is reported and makes the exit code 1.
- `runs [--test <t>] [--json]` — one line per run: run, test, verdict, started, events, drops,
  and `*` for the run a reference currently names.
- `show <run> [--ctx <name>] [--depth <n>] [--json]` — the summarized run (same summarizer as
  promote) as indented text, one line per step or loop. Imports the run first if needed.
- `promote <run> [--force] [--max-steps <n>]` — writes `.flowbook/flows/<ref-id>.jsonl` (below),
  replacing the previous reference of that test. Refuses, unless `--force`: verdict other than
  `pass`, drops > 0, corrupt frames, `dirty: true`, or a commit not found in the repo. With
  `--force` the reference record lists what was overridden (`forced: ["drops"]`). Unresolved
  functions never refuse: they appear as unanchored nodes and are counted in the record.

### Summarizing a run

Pure function: decoded events of one run → a tree per task → flow records. Steps:

1. **Call trees per ctx.** Rebuild each ctx's tree from `enter`/`exit` (depth is already in the
   events). Events and marks attach to the open call in their ctx. A call still open at the end
   of the capture ends there and is marked "(open at end)"; an unmatched exit is ignored (P1
   already counts both).
2. **Shapes.** A node's shape is its function plus the shapes of its children, plus, for events,
   the event name and argument _names_ (not values). Shapes are hashed bottom-up.
3. **Folding, per children list, bottom-up:**
   - runs of consecutive children with the same shape → one child, repeated `n` times;
   - then tandem repeats of a block of up to 8 children (`[a b c][a b c]…`) → one loop over the
     block;
   - then runs of ≥ 2 consecutive calls to the **same function** whose shapes differ → one
     outer loop (`<fn> ×50, 2 variants, order not kept`) holding one nested `loop` block per
     distinct shape, labelled with its count (`variant 1: ×47`, `variant 2: ×3`), ordered by
     first occurrence. This keeps a data-dependent branch inside a cyclic task from breaking
     the loop into fragments. Nested loops, not `alt`: today's `alt` only marks single-step
     alternatives (shared seq), and a variant is a whole subtree; nested `loop` blocks need no
     schema or webview change. The exact order of the variants is lost in git; the index keeps it.
4. **Values.** For each folded event, the label summarizes argument values: a single value
   (`to=2`), a short set (`to∈{0,1,2}`), or a range for many (`id 1–50`). The configured
   instance argument gets the count: `id 1–50 (50 instances)`.
5. **Budget.** If the flow would exceed `--max-steps` (default 300), the deepest call level is
   cut first, repeatedly, until it fits; a cut call's step label says `(+n calls below)`. Trace
   events and marks under a cut call are kept and lifted to the cut call (they are the explicit,
   chosen signal). Depth 0 leaves only task entries, events and marks.

Instances in P2 annotate, they do not split: a task serving several instances shows one
sequence, with instance values in the labels. P3 groups by instance from the index, where
every event's instance is stored.

### Reference flow records

File `.flowbook/flows/ref.<slug>.jsonl`, where `slug` is the test id with every character outside
`[A-Za-z0-9._-]` replaced by `-`; two tests mapping to one slug is an error at promote. Content,
in this order:

- `flow`: id `ref.<slug>`, title `Reference: <test>`, tags `["reference"]`, summary in plain words
  (run, commit, date, duration, tasks, and "sections are per task; order between tasks is not
  implied"), entry = the first task node.
- `reference` (new record kind, see Schema): test, run, commit, started, build id, events,
  drops, unresolved count, `forced` when used, `maxSteps` used.
- `node`s: one per task (`task.<ctx>`, no anchor, title `task <ctx>`), one per function seen
  (id from the function name, anchored when resolved, `fp`/`verified` filled as below).
  A function called from several tasks is one node, as today (one node per anchor).
- `step`s, seq 1..N, tasks in order of first activity (by name since P2b), each task's steps contiguous:
  `task.<ctx>` → root function (`call`); caller → callee (`call`); trace event or mark →
  self-step on its function (`signal`, label `req_post id 1–50 (50 instances), kind∈{0,1,2}` /
  `mark startup_done`).
- `block`s: one `par` per task (`task <ctx>`), `loop` per fold (`×50`) and per variant. No `alt`.

Node ids: the function name; a static function whose name also occurs in another file gets
`<name>.<file base>` (core ids do not allow `@`); task nodes `task.<ctx>`. The flow summary is run-independent (test,
tasks, the per-task note); everything run-specific (run, commit, date, build id, duration)
lives only in the `reference` record, so two promotes of equivalent runs differ only there.

Ids are derived deterministically (function names, `s1…sN`, `b1…`), so promoting the same run
twice gives the same bytes, and a new reference of the same test diffs readably in a PR.

Reference flows are **generated**: promote overwrites the whole file. Hand notes belong in
hand-written flows or (later) lessons. The skill says so.

**Fingerprints from the run's commit.** For each anchored node, promote finds the repo containing
the file (as `headCommitFor` does), looks up that repo's entry in `commits`, reads the file at
that commit (`fileAtCommit`) and stores that fingerprint with `verified` = that commit, expanded
to its full SHA in that repo (the `reference` record keeps `commits` as the manifest gives them). A file in
a repo with no entry, or whose commit is not in the local clone, refuses the promote (`commit` in
`forced` when overridden; then the working tree is used for those files). If the
code changed after the run, the reference is stale the moment it is written, which is the truth.
A `dirty` run forced through takes the working tree instead and says so in `forced`.

### Schema changes

- `ReferenceRecord` (`kind: "reference"`) in the flow-file union: `test` (string), `run` (Id),
  `commits` (repo path → sha, as in the manifest), `started` (string), `build` (string), `events`, `drops`, `unresolved`
  (non-negative ints), `maxSteps` (positive int), `forced` (optional array of
  `verdict | drops | corrupt | dirty | commit`). At most one per flow file; only valid in a flow
  tagged `reference` (validation errors otherwise).
- `StoreRecord` (`kind: "store"`, `path`) in the config-file union; at most one.
- `Flow` gains `reference?: Located<ReferenceRecord>`. The webview needs no change (the flow
  summary carries the human text); the type change compiles through `protocol.ts`.
- `run.json` is a zod schema in `packages/trace` (not core: it is store data, not repo data).

### `check`

- Reference flows are flows: anchors and fingerprints are checked as today, so a changed or
  removed function shows up as stale/missing on that node, `--strict` fails on stale.
- When a store is configured and present: a reference whose run directory is missing gets a
  **warning** "evidence unavailable: run R not in the store" (never fails `--strict`; the record
  stays valid). When no store is configured or the path does not exist, evidence is not checked
  and nothing is printed (CI has no store).

### Fixture

- `fixtures/trace-sample` gains a `requests` argument (default 50, so `expected-summary.json`
  holds) and a `run-test.sh <store> <test>` harness script: builds if needed, runs the sample
  with a ring file, writes `runs/<run-id>/` with the ring dump as capture, copies the ELF into
  `elf/`, writes `run.json` with hashes, `commits` (`{".": git rev-parse HEAD}`), `dirty` (from
  `git status --porcelain` over the build inputs only: `src/`, `build.sh`, `clib/fbtrace`, so
  the checked-in reference file never makes a run dirty) and verdict from the exit code.
  Tests: `requests-50` and `requests-3`.
- Checked in: `.flowbook/flows/ref.requests-50.jsonl` and a `store` record pointing at
  `build/store` (gitignored). The e2e test runs the script into a temp store, promotes, and
  compares the result with the checked-in file: every record must match except the
  `reference` record's run-specific fields (run, started, commits, build) and `verified` on
  nodes. Structure, labels, counts and fingerprints must match exactly (the fixture's schedule
  is deterministic).
- The skill (`SKILL.md`) gets a short section: what reference flows are, that they are
  generated, how to read them (`trace show`), and when to promote.

## Calls made by the coordinator (each with its cost if wrong)

1. Approach A, per-task sections; cross-task order not shown. Cost: an agent can't read "post in
   `app` happens before handle in `stack`" from the reference until cross-task hops arrive.
2. Instances annotate, not split. Cost: one task serving many connections shows one merged
   sequence; per-instance views wait for P3/P6 (the index has the data).
3. Variants of the same function fold into one loop holding a nested loop per variant with its
   count (not `alt`, which only marks single-step alternatives); order of variants lost in git.
   Cost: a pattern like "every 10th cycle does X" reads as "×9 / ×1".
4. Step budget 300 by default, depth cut first, events and marks always kept. Cost: deep detail
   only through `trace show --depth` or the index.
5. Fingerprints from the run's commit. Cost: needs the commit in the local repo (shallow CI
   clones may miss it → promote refuses unless forced).
6. All events in the index, measured before optimizing. Cost: possibly large index on real
   captures until compacted.
7. Index under `.flowbook/cache/` with a self-written `.gitignore`. Cost: one more directory in
   the stack repo's `.flowbook/`.
8. `import --promote` fills only missing references; replacing is always an explicit promote.
   Cost: one manual step per moved reference (intended: a reference change should be a decision).
9. Reference files live in `flows/` (shown in the tree beside hand-written flows, tagged
   `reference`). Cost: the flow list grows with the suite; a tree filter may follow.
10. Manifest carries one commit per repo (`commits`), not one per run, so anchors in submodules
    or vendor repos get the right `verified`. Cost: the harness must list every repo it built.
11. Builder-level details settled in the plan: `import --promote` picks the newest passing run
    per test when several arrive together; the budget cuts depth across all tasks together;
    hostmarks are stored but not shown in the flow; the CLI filters the SQLite
    ExperimentalWarning and needs Node ≥ 22.13.
12. P1 ruling 13 revised: trace-sample rules and machines arrive with the piece that uses them
    (cross-task hops), not in P2.

## Later (recorded, not built)

- Cross-task hops: join connection rules (send site function ↔ reactor) with the run to add
  `async` steps between task sections.
- State names on `sm_set`-style events from `machines.jsonl`.
- A tree filter for reference flows in the extension; log replay in the webview (roadmap "Later").
- Compacting enter/exit storage if the hardware volume demands it.

## Hardware check (with the user, after P2)

Nothing in P2 needs the board to be correct; these are measurements on a real capture from the
P1 hardware run:

- Event count per conformance test, `trace import` time and index size for it.
- Steps in the promoted reference before and after the budget, and whether the folded loops read
  sensibly for the cyclic path (the main risk to calls 3 and 4).
- Unresolved/ambiguous functions on the real stack (already a P1 item; affects anchored nodes).
- That the harness can write `run.json` (commit, dirty flag, hashes) and the commit is present
  in the repo where promote runs.
