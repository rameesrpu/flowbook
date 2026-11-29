# P2b Stable References Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Inline dispatch loops fold, task order is stable, `trace show --json` summarizes values,
and the trace-sample fixture exercises the dispatch case end to end.

**Architecture:** A fourth folding stage (`cycles`) runs after tandem and same-function variants,
in both the batch `foldLevel` and the streaming `Folder`. The `variants` item is generalized from
one call per variant to a list of items per variant. Tasks sort by ctx name. JSON value summaries
are mapped at the CLI boundary from a pure helper in `summarize.ts`.

**Tech Stack:** TypeScript, vitest, C99 fixture (gcc), pnpm workspaces.

**Spec:** [docs/superpowers/specs/2026-11-29-stable-references-design.md](../specs/2026-11-29-stable-references-design.md)

## Global Constraints

- Node 22 from nvm: prefix shell commands with `export PATH=$HOME/.nvm/versions/node/v22.23.4/bin:$PATH`.
- Implementers do not commit and do not run `pnpm add`/`install`. The coordinator commits.
- Repo is public: no employer, product, board or proprietary-stack names anywhere.
- `summarize.ts` stays pure (no Node imports).
- `MAX_PERIOD` = 8 bounds segment length and leader distance.
- Same events → same bytes; incremental folding (`Folder`) must equal batch folding (`foldLevel`)
  for every threshold.
- Same-function variants output (labels, flow records) stays byte-identical to today.
- JSON distinct-value cap: 16.
- Build: `pnpm --filter @flowbook/core build && pnpm --filter @flowbook/resolver build` before
  `pnpm test` if `dist/` is missing.

## Review Focus

1. Startup sequences (`lock a unlock lock b unlock lock c unlock`, no repeated segment) must not
   fold — pinned in Task 1 (`does not fold distinct segments`).
2. A trailing partial iteration or an `(open at end)` leader must stay outside the cycle —
   pinned in Task 1 (`keeps an open-at-end leader outside the cycle`).
3. Streaming equals batch on dispatch-shaped input at thresholds 1, 5, 32 — pinned in Task 1
   (random dispatch runs added to the equivalence test).
4. The existing fixture shapes (`[mbox_fetch stack_handle]×50` then open `mbox_fetch`, nested
   `sm_step` repeats) are unchanged — pinned by the existing tests staying green in Task 1.
5. A cycle inside a loop body merged across iterations (counts become totals) — pinned in Task 1
   (`cycles merged over loop iterations are totals`).

---

### Task 1: Cycle folding (fold rule) — task reviewer

**Files:**

- Modify: `packages/trace/src/summarize.ts`
- Test: `packages/trace/src/summarize.test.ts`

**Interfaces:**

- Produces: `Item` variant type changes to
  `{ type: 'variants'; fn: FnRef; count: number; cycle?: true; variants: { count: number; items: Item[] }[]; total?: true }`
  (`item: Item` → `items: Item[]`; one-item lists for same-function variants; `cycle: true` for
  leader-aligned cycles with multi-item segments). `countSteps`, `renderText`, `toFlowRecords`,
  `summarizeRun`, `summarizeWithBudget` keep their signatures.

Rules (from the spec, §1): lead key = call to F, loop over a single call to F, or variants item of
F. Segment = items from a leader up to (excl.) the next item leading with the same F, ≤ 8 items.
A tandem loop whose body is exactly one segment (body.length ≥ 2, body[0] leads with F, no other
body item does) counts as `count` segments. Scan left to right; item i is a candidate when the
next item leading with its F is ≤ 8 positions on; grow while each next leader is ≤ 8 on. Last
segment: include only if its first L items (L = 8 down to 1) match a segment shape already in the
run; else end the run before that leader and resume scanning at it. Fold only if some segment
shape occurs ≥ 2 times (counting loop counts). One distinct shape → `loop` (count = segments,
body = merged segment items, not refolded); a run that is a single existing item is emitted
unchanged. Two or more shapes → `variants` with `cycle: true`, entries by first occurrence,
counts summed, values merged. Shape key of a cycle item: `V(<fnKey>,cycle)`; same-function stays
`V(<fnKey>)`.

Labels: cycle outer `<leader> … ×<count><inTotal>, <k> variants, order not kept`; nested
`variant i: ×n<inTotal>` (as today). Same-function labels unchanged.

- [ ] **Step 1: Write failing tests** in `summarize.test.ts` (new `describe('cycles')`), using the
      existing `call`/`enter`/`event` helpers:
  - `folds an inline dispatch loop`: replace the body of the existing
    `known limit: inline dispatch loop without per-iteration call` test (rename it to this) with
    the same 2000-iteration generator; assert `cutDepth` is `undefined`, `countSteps(tasks)` ≤ 20,
    and `renderText` lines start with
    `['task disp', '  dispatch_task (open at end)', '    recv … ×2000, 4 variants, order not kept']`
    and contain, for each handler `h`, a `      variant i: ×n` line followed by
    `        recv`, `        h`, `          reply`; the four `n` sum to 2000.
  - `does not fold distinct segments`: `root` with children `lock a unlock lock b unlock lock c unlock`
    → renderText shows the 9 calls flat, unchanged.
  - `single-shape cycle becomes a loop` (the "tandem after variants" case): `step` calls with
    child `x` or `y` (two shapes). Segment patterns P0 = `step(x) step(y) report`,
    P1 = `step(x) step(x) step(y) report`, P2 = `step(x) step(y) step(y) report`, in the order
    0,1,2,0,2,1,0,1,2,1 under `root` (no tandem period ≤ 8 on the raw list; variants turns each
    `step` run into one `V(step)` item, so every segment is `[V(step) report]`) → one `×10` loop
    whose body is `step ×… in total, 2 variants, order not kept` and `report`. Assert lines
    contain `    ×10` and no `report` line outside it.
  - `keeps an open-at-end leader outside the cycle`: `disp` task, `dispatch_task` with
    `[recv hA][recv hB][recv hA][recv hB][recv hA]` then an unclosed `recv` at end → last line
    `    recv (open at end)` after the cycle block.
  - `keeps the order tandem found`: children `x a x b x a x b` → `×2` loop over `x a x b`
    (no variants).
  - `cycles merged over loop iterations are totals`: an outer `×3` loop whose body call contains
    a dispatch cycle → the cycle label ends `in total, 2 variants, order not kept`.
  - Equivalence: extend `incremental folding gives the same trees as folding at the end` with a
    `randomDispatchRun(seed)` generator (leader `recv`, 1–4 random handlers, some with a child,
    occasionally a repeated identical iteration, sometimes an unclosed final call) for seeds 1–20.
  - JSON round-trip test still passes with the new `items` field (update fixtures in it only if
    it constructs `variants` items by hand).

- [ ] **Step 2: Run, verify the new tests fail**
      Run: `pnpm vitest run packages/trace/src/summarize.test.ts`
      Expected: new `cycles` tests FAIL; all others PASS.

- [ ] **Step 3: Generalize variants to `items: Item[]`** across `clone`, `merge` (merge item lists
      pairwise), `shape`, `itemSteps`, `renderText`, `toFlowRecords` (emit each item of a variant
      inside its block), `functionsInOrder`, `variants()`, `VariantsStage`. Run the test file:
      the existing tests pass byte-identical.

- [ ] **Step 4: Implement batch `cycles(list: Item[]): Item[]`** and make
      `foldLevel = (l) => cycles(variants(tandem(l)))`.

- [ ] **Step 5: Implement the streaming stage** `CyclesStage` fed by `VariantsStage` (VariantsStage
      pushes into it instead of its own `out`; `Folder.finish()` flushes both and returns the
      cycles output). Hold a lookahead window of up to `MAX_PERIOD + 1` items, hold raw items of
      a run only until some shape repeats (monotone), then accumulate merged entries. Its result
      must equal `cycles` on the whole list.

- [ ] **Step 6: Run all trace tests**
      Run: `pnpm vitest run packages/trace`
      Expected: PASS (e2e reference test still matches: the fixture has no dispatch task yet and
      task order is unchanged in this task).

- [ ] **Step 7: Typecheck and lint**
      Run: `pnpm typecheck && pnpm lint`
      Expected: clean. (Coordinator commits.)

### Task 2: Task order by name and `show --json` summaries

**Files:**

- Modify: `packages/trace/src/summarize.ts` (sort in `buildTrees`; new export)
- Modify: `packages/trace/src/index.ts` (export the new helper)
- Modify: `packages/cli/src/trace-commands.ts` (`traceShow` JSON branch)
- Test: `packages/trace/src/summarize.test.ts`, `packages/cli/src/cli.test.ts`

**Interfaces:**

- Consumes: `Item` with `variants[].items` (Task 1).
- Produces: `export function tasksToJson(tasks: TaskTree[]): unknown` — same tree, but every
  signal's `values: number[][]` replaced by
  `values: { count: number; distinct: number; min: number; max: number; values?: number[] }[]`
  (`values` = sorted distinct set when `distinct ≤ 16`, omitted otherwise). Signals with no
  args get `values: []`.

- [ ] **Step 1: Write failing tests**
  - Rename `interleaved tasks are separate and sorted by first activity` →
    `tasks are sorted by ctx name`; with tasks `stack` starting before `app` and `main`, assert
    order `['app', 'main', 'stack']` regardless of start times (also run with start times
    swapped: same `JSON.stringify`).
  - `tasksToJson summarizes values`: a signal folded 50× with `id 1..50` and `kind i%3` →
    `[{count:50,distinct:50,min:1,max:50}, {count:50,distinct:3,min:0,max:2,values:[0,1,2]}]`
    (no `values` key on the first).
  - In `cli.test.ts`, next to the existing `traceShow` tests: `show --json` output parses, and no
    signal in it has a `values` entry that is an array of arrays.
  - Fix any other test whose expectation depended on first-activity order (budget/flow-record
    tests) by updating the expected order, not the code.

- [ ] **Step 2: Run, verify failures**
      Run: `pnpm vitest run packages/trace/src/summarize.test.ts packages/cli/src/cli.test.ts`
      Expected: the new tests FAIL.

- [ ] **Step 3: Implement** — sort `out` in `buildTrees` by ctx (code-unit `<`); drop the
      first-activity comparison (`firstUs` stays on `TaskTree`). Add `tasksToJson`; `traceShow`
      prints `JSON.stringify(tasksToJson(tasks), null, 2)`.

- [ ] **Step 4: Run tests**
      Run: `pnpm vitest run packages/trace packages/cli`
      Expected: everything PASSES except `reference.e2e.test.ts` "matches the checked-in
      reference" (order changed; the coordinator regenerates in Task 3). Report it, don't edit
      the checked-in file.

- [ ] **Step 5: Docs touch** — `skill/flowbook/SKILL.md` reference-flow section: sections are
      ordered by task name; `--json` gives value summaries (count, distinct, min, max, set ≤ 16).
      Spec P2 line "tasks in order of first activity" gets "(by name since P2b)".

### Task 3: Inline-dispatch task in the fixture

**Files:**

- Create: `fixtures/trace-sample/src/disp/disp.c`, `fixtures/trace-sample/src/disp/disp.h`
- Modify: `fixtures/trace-sample/src/main.c` (create task `disp` after `app`; `disp_init()` in
  `system_start` after `stack_init()`), `src/app/app.c` (post to disp; shutdown waits for both),
  `src/app/app.h`, `build.sh` (`inst` list and the build-id hash list), `run-test.sh` (`inputs`
  already covers `src`; check), `expected-summary.json`, `README.md`
- Test: `packages/trace/src/e2e.test.ts` (task names include `disp`)

**Interfaces:**

- `void disp_init(void); void disp_post(uint32_t id); void disp_task(void);` in `disp.h`.
  `void app_disp_done(void);` in `app.h`.

Shape (C, the part the plan fixes):

```c
static uint32_t disp_op(uint32_t id) { return (id * 2654435761u) >> 30; } /* 0..3, irregular */

void disp_task(void) {
  struct req m;
  uint32_t n = 0;
  for (;;) {
    disp_recv(&m); /* static, wraps mbox_fetch on the disp mailbox */
    switch (m.kind) {
      case 0: disp_on_read(m.id); break;
      case 1: disp_on_write(m.id); break; /* calls disp_reply(id) */
      case 2: disp_on_status(m.id); break;
      default: disp_on_reset(m.id); break;
    }
    if (++n == app_requests) app_disp_done();
  }
}
```

`disp_post(id)` builds `struct req{id, disp_op(id)}` and calls `mbox_post` on the disp mailbox;
`app_task` calls it right after `stack_post`. `app.c` counts stack callbacks and the disp
completion and calls `os_shutdown()` only when both are done. Handlers must not be empty to the
optimizer at `-O1`: give each a side effect on a static (e.g. a counter) so gcc keeps the calls.

- [ ] **Step 1: Update the e2e expectation** — `e2e.test.ts` asserts task names contain `disp`.
- [ ] **Step 2: Write the C files and wire them in** (`build.sh` lists, `main.c`, `app.c/.h`).
- [ ] **Step 3: Build and run twice**
      Run: `sh fixtures/trace-sample/build.sh fixtures/trace-sample/build && for i in 1 2; do fixtures/trace-sample/build/trace-sample /tmp/x$i.ring; pnpm flowbook trace decode /tmp/x$i.ring --elf fixtures/trace-sample/build/trace-sample --root fixtures/trace-sample > /tmp/x$i.txt; done`
      (use the scratchpad instead of `/tmp`) Expected: exit 0 both times, identical per-function
      call counts.
- [ ] **Step 4: Update `expected-summary.json`** with the measured call counts (`disp_*`,
      `mbox_fetch`, `mbox_post` change).
- [ ] **Step 5: README** — describe task `disp` (inline dispatch loop, no per-iteration wrapper,
      4 handlers chosen by a hash of the id) in the bullet list.
- [ ] **Step 6: Run** `pnpm vitest run packages/trace/src/e2e.test.ts` — PASS. Also run
      `trace show` on a fresh `requests-50` run (into a temp store) and include the `disp`
      section in the report: it must show `disp_recv … ×…, N variants, order not kept` with
      no depth cut. Do not touch `ref.requests-50.jsonl`.

### Task 4 (coordinator): regenerate, CI, docs

- [ ] Commit Tasks 1–3 sources (clean tree), then regenerate from the repo root:
      `run=$(basename "$(fixtures/trace-sample/run-test.sh fixtures/trace-sample/build/store requests-50)") && pnpm flowbook trace import --root fixtures/trace-sample && pnpm flowbook trace promote "$run" --root fixtures/trace-sample`
- [ ] Check the new reference: < 40 steps, `reference.forced` absent, `disp` section folded;
      `pnpm flowbook check --strict --root fixtures/trace-sample` clean. Commit it.
- [ ] Final whole-branch review on Fable; one fix wave.
- [ ] Full CI sequence: install → build → typecheck → lint → prettier → test → strict fixture
      checks (cpp-sample, trace-sample) → package.
- [ ] `docs/tracker.md` (P2b section with rulings, tick P2 open points with commits, current
      state) and `docs/roadmap.md` (P2b row); hardware checklist for the user.
