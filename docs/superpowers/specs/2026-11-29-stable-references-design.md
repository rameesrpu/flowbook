# P2b — Stable reference flows (follow-up before P3)

Date: 2026-11-29. Status: proposed. Follows
[2026-11-28-reference-flows-design.md](2026-11-28-reference-flows-design.md) (P2); closes the P2
open points "inline dispatch loops don't fold", "task order stability (M4)" and "raw value arrays
in `show --json` (M3)". Branch `design-3-p2b-stable-references`.

## Intent

P3 diffs a new run against the test's reference. That only works if two equivalent runs give the
same reference. Today two things break that: a task whose loop body has no wrapper call
(`for(;;){ recv(); switch(msg){ … handleX(); } }`) does not fold at all, so the 300-step budget
cuts the task to a single step; and tasks are ordered by first activity, so two tasks starting
almost together swap between runs and renumber every `s`/`b` id. Fix both, and make
`trace show --json` small enough to read.

## Goals, non-goals, anti-goals

Goals:

- An inline dispatch loop folds into one loop with a nested loop per distinct iteration
  ("variant"), like the same-function variants of P2.
- Task sections ordered by ctx name, so the order never depends on timing.
- `trace show --json` gives per-argument summaries instead of every value.
- `fixtures/trace-sample` gains an inline-dispatch task, so the case runs end to end and sits in
  the checked-in reference.

Non-goals: recovering the order of variants (the index keeps it); `alt` blocks; schema or webview
changes; folding across tasks; P3 itself.

Anti-goals:

- **False loops.** A startup sequence like `lock a unlock lock b unlock lock c unlock` must not
  become "×3, 3 variants, order not kept". Folding that loses order has to pay for itself.
- **Non-determinism.** Same events → same bytes, and incremental folding must give exactly what
  folding at the end gives (the existing streaming tests extend to the new pass).

## Approaches (fold rule)

- **A. Leader-aligned cycles after variants (chosen).** After tandem and same-function variants,
  look for an item that recurs within 8 positions (the _leader_, e.g. `recv`), cut the list into
  segments that each start at the leader, and fold a run of segments into one loop with a nested
  loop per distinct segment shape. Cheap (one more linear stage), deterministic, and it reuses the
  variants machinery and labels. Cost: when the leader is not the first call of the real iteration,
  segments are rotated (still folded, labels read a little off).
- **B. Run variants before tandem / generalize tandem to "same period, different shapes".**
  Matching blocks by period alone folds things that only happen to have equal length and loses
  order where tandem would have kept it (`[x a x b]×2` becomes "2 variants"). Rejected.
- **C. Tandem pass after variants (the review's second candidate) on its own.** Folds
  `[V(sm_step) report]×n` but not the dispatch case, whose segments differ. Approach A with one
  shape covers this case too (it emits a plain `×n` loop), so no separate pass. Call 3 below.

## The design

### 1. Cycle folding

The fold of one children list becomes `cycles(variants(tandem(list)))`; streaming gets a matching
stage after `VariantsStage` (same contract: `finish()` equals the batch result).

- **Lead key.** An item _leads with_ function F when it is a call to F, a loop over a single call
  to F, or a same-function variants item of F.
- **Segment.** Starting at an item leading with F, the items up to (not including) the next item
  leading with F. At most 8 items (`MAX_PERIOD`).
- **Whole-segment loops.** A loop from tandem whose body is exactly one segment (body[0] leads
  with F, no other body item does) counts as `count` segments of that shape. Any other loop is an
  ordinary item. This is what lets `[recv hA][recv hA]` folded by tandem still join the cycle, and
  keeps `[x a x b]×2` as tandem made it.
- **Finding a run.** Scan left to right. At position i, the item is a leader candidate if the next
  item leading with the same F is at most 8 positions on. The run then grows segment by segment
  while each next leader is within 8. The **last** segment (after the final leader) has no end
  marker: it is included only if its first L items (L ≤ 8, longest first) have the shape of a
  segment already in the run; otherwise the run ends before that leader and scanning goes on from
  it (this keeps an `(open at end)` fetch outside, as today).
- **When a run folds.** Only when some segment shape occurs at least twice (counting whole-segment
  loops). This is the anti-goal guard: `lock a unlock lock b unlock lock c unlock` has three
  distinct segments, none repeated, and stays as it is. The condition is monotone (once true it
  stays true as the run grows), so the streaming stage can hold raw items only until it holds, then
  switch to accumulating.
- **What it emits.** One distinct shape → a plain `loop ×n` over the segment (this subsumes a
  tandem pass after variants). Two or more → a variants item generalized to segments: each variant
  holds a list of items instead of one call; counts and values merge as today. The existing
  same-function variants become the one-item case, so their output is unchanged.
- **Labels.** Multi-item variants: `recv … ×2000, 4 variants, order not kept` (leader name, `…`
  meaning "and what follows"), nested `variant 1: ×512`, `in total` as before. Shape key of a
  cycle item includes the leader and a cycle marker, so it never merges with a same-function
  variants item of the same function.
- **Known-limit test** becomes a real test: the 2000-iteration dispatch folds under the budget
  with no cut, roughly `dispatch_task → recv … ×2000, 4 variants → variant k: ×n_k → recv,
handleX → reply` (about 13 steps instead of 4126).

### 2. Task order

Tasks sorted by ctx name (code-unit order), in `buildTrees` and so everywhere (text, JSON, flow
records). Ctx ids are assigned at a task's first trace record, so they are no more stable than
first activity; names are. The flow's `entry` is the first task in that order. Cost: the
checked-in reference renumbers once (app, disp, main, stack instead of main, stack, app), and the
startup task (`main`) is no longer first.

### 3. `show --json`

`trace show --json` keeps the tree shape but each signal's `values` becomes, per argument,
`{ "count": n, "distinct": n, "min": a, "max": b, "values": [...] }`, where `values` is the sorted
distinct set when it has at most 16 entries and is left out otherwise. Text output, flow labels
and the internal `Item` type do not change (the mapping happens at the JSON boundary).

### 4. Fixture

A third task `disp` in `fixtures/trace-sample/src/disp/` with the inline shape:
`for(;;){ disp_recv(&m); switch (m.op) { case …: disp_on_read(); … } }` over 4 handlers, one of
them calling a shared `disp_reply`. The app posts one message per request into the disp mailbox
(right after `stack_post`); `op` comes from a multiplicative hash of the id (top 2 bits of
`id * 2654435761`), which is irregular, so tandem alone cannot fold it, but fixed, so the
schedule and counts stay deterministic. Shutdown waits for both the stack's and disp's last
message. `expected-summary.json`, the README and the build input lists get the new file;
`ref.requests-50` is regenerated from a clean tree after committing the sources.

Expected effect on the existing sections: `app` gains a `disp_post` call inside its `×50` loop;
`main` and `stack` keep their structure; every id renumbers because of the new task order and the
new section. That is the one regeneration; the reference e2e test pins it.

## Calls made by the coordinator (each with its cost if wrong)

1. Approach A, leader-aligned cycles after variants. Cost: a rotated cycle when the first
   recurring call is not the iteration's first call.
2. A run folds only if some segment shape repeats. Cost: a dispatch loop whose iterations are all
   different (no repeat) stays long; the budget then cuts depth as today.
3. No separate tandem pass after variants: a single-shape cycle is that pass. Cost: a repeat whose
   period block does not start at its first recurring item is missed.
4. Variants generalized to segment lists instead of a new item type; one-item case keeps today's
   labels so same-function variants output is byte-identical. Cost: a little churn in merge/clone
   and the JSON tree shape (`item` → `items`).
5. Tasks by ctx name; entry = first by name. Cost: entry is no longer the startup task.
6. `show --json` summaries at the JSON boundary, cap 16 distinct values. Cost: JSON consumers lose
   raw per-occurrence values (they are in the index).
7. Fixture: new `disp` task fed by the app, hash-based op. Cost: the reference grows by one section
   (target stays under 40 steps).
8. Reviews: task reviewer only on the fold-rule task, one final whole-branch review on Fable
   (user).

## Left to the builder

Exact streaming stage structure (window of up to 9 items plus held raw items), test names, the
precise hash expression, and where `disp_post` lives (app or a disp header).
