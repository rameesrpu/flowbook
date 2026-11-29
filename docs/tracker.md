# Flowbook tracker

The memory between conversations. Read this first in every new session; update it before
ending one. Direction and order: [roadmap.md](roadmap.md). Ready-to-run briefs:
[agent-workflows/backlog.md](agent-workflows/backlog.md).

How to use it:

- **Current state** says where work stopped and what is next. Overwrite it each session.
- Each feature gets a section with its **rulings** (decisions made without the user, each with
  what it costs if wrong), **open points** (`- [ ]`, ticked when resolved, with the commit) and
  **waiting on the user**.
- Keep entries one or two lines. Detail belongs in the design doc, the plan or the commit.

## Current state (2026-11-29, session 7)

- P2b (stable references) built subagent-driven on `design-3-p2b-stable-references`, merged
  into `main` (`8b8e16c`) and pushed: cycle folding for inline dispatch loops, tasks ordered by name, `show --json` value
  summaries, fixture task `disp`, regenerated `ref.requests-50` (38 steps). Final review on Opus
  (Fable no longer available), one fix wave, scoped re-review. Full CI sequence green.
- Next: the P1 + P2 hardware check, then the P3 brainstorm.
- Repo goes public: keep project/workflow specifics the user shares as background out of docs.

## Waiting on the user

- [x] Branches: `design-1b-rule-format` merged into local `main` (`3bebdd6`); push still waits
      for the user.
- [x] Design 2 skimmed: CLI + lenses first, webview diagram later; build when the timing is right.
- [x] Push local `main` to `origin` (2026-11-21). Merged branches `design-1b-rule-format` and
      `ccr-576e715a-wiy3tf` are kept; delete them when the user says so.
- [x] Push `main` (design 2 merge) to `origin`; merged branches deleted (user, 2026-11-22).
- [x] Design 2 ruling 15 (`test` source) approved by the user (2026-11-22).
- [x] Push `design-3-code-intelligence` and merge into `main` (user, 2026-11-28; `d47e1b9`).
- [x] Push `design-3-p2-reference-flows` and merge into `main` (user, 2026-11-29; `57cdb19`).
- [x] Push `design-3-p2b-stable-references` and merge into `main` (user, 2026-11-29; `8b8e16c`).
- [ ] P2 hardware check (list under P2 open points, plus the P2b items), with the P1 one.
- [ ] P1 hardware check on the user's board (shared-memory drain, one conformance test with and
      without tracing, `drops 0`, `ticks/record`, `--strict` decode). Record numbers only.
- [ ] Publishing name (npm `flowbook` / `flowbook-cli` are taken) — only needed before release.

## Design 1 — Connection points and the editor jump (done)

Design `docs/superpowers/specs/2026-11-15-connection-points-design.md`, plan
`docs/superpowers/plans/2026-11-15-connection-points.md`.

Rulings:

1. Implementers don't commit; the coordinator runs CI and commits (CLAUDE.md over the skill).
2. No separate worktree; worked on the existing branch.
3. Models: Sonnet for mechanical tasks, Opus for integration tasks and reviews, the most capable
   model only for planning. Reviewers only on the riskiest tasks plus one final review (token
   budget). Cost: the final review found four important issues in unreviewed tasks (all fixed).
4. `Go to Reactor` opens the `case` directly when the only other target is its handler.
5. `&fn` and `(fn)` count as naming a handler.
6. The scan cache (`{rulesKey, files}`) invalidates itself when rules change.
7. A keyed connection on a rule with receive matchers needs a receive site with that key.
8. A handler is unconfirmed when its dispatch `case` is missing; `NULL`/`nullptr`/`0` is not a
   registration.
9. Matchers with an invalid regex are skipped by the scan and reported by `check`.
10. `flowbook sites` exits 1 when the rule file has errors.
11. Files over 2 MB or that fail to parse are skipped with a warning and not cached.
12. Follow-ups found on real stacks were recorded, not built (backlog F1–F7).

Open points:

- [x] F1–F4 rule format gaps → design 1b. F5 deferred (see design 1b).
- [ ] F6 callback slots without the application (document in the skill; multi-directory root?).
- [ ] F7 small items, including timing the scan inside VS Code on a root with thousands of files.

Measured: p-net (~59k lines) cold `flowbook sites` 1.2 s, unchanged rescan 12 ms; i-link job
queue 36 keys paired; p-net scheduler 41/42 handlers resolved.

## Design 1b — Rule format follow-ups (done)

Design `docs/superpowers/specs/2026-11-21-rule-format-followups-design.md`, plan
`docs/superpowers/plans/2026-11-21-rule-format-followups.md`. Matchers gain `keyMember` and
`keys`; send sites forwarding a parameter are marked and counted apart; dispatcher connections
(`receive` anchors only) confirm every key handled in a function.

Rulings:

1. Branch named `design-1b-rule-format` (user: "name branches properly"); one branch per design.
   Cost: none; rename is free.
2. F1 member keys are opt-in (`keyMember`), not the default. Cost: agents must know to set it.
3. F2 marks forwarding sites and warns with the matcher to add, instead of deriving wrapper
   matchers automatically. Cost: wrappers still need one manual matcher each.
4. F3 `keys` applies to every site of a matcher, including forwarding ones. Cost: a filtered
   wrapper site raises no forwarding warning.
5. F4 dispatcher form (names the function read) instead of a regex key. Cost: per-key titles are
   lost unless a keyed connection is added.
6. F5 (exclude one receive site, run-time flag values) deferred: one harmless case each.
7. `post(&m)` with parameter `m` counts as forwarding. Registration assigns (`as: "handler"`)
   never forward. Cost: callback-registration wrappers stay unresolved.
8. Every forwarding send site counts under `forwarding`, never as a paired key (final review).
9. Task reviewers only on Tasks 2 and 3; final review on Fable as the most capable model; Task 3
   dispatched while Task 2 was in review (different files). Cost: unreviewed bugs in 1, 4, 5 —
   the final review found one crash (fixed).
10. Implementers don't commit; the coordinator runs CI and commits per task.

Open points:

- [ ] F5 stays in the backlog. F7 gains: forwarding hint lists only the key position; lambda
      parameters; overload duplicate warnings; qualified C++ names in the hint.

Measured: i-link records 48 → 8 (mbox 13/13 paired, 0 unpaired; job 36 keys, 3 forwarding); p-net 13 → 4. Numbers in both
READMEs.

## Design 2 — State machines (done)

Design `docs/superpowers/specs/2026-11-21-state-machines-design.md`, plan
`docs/superpowers/plans/2026-11-21-state-machines.md`. Records in `.flowbook/machines.jsonl`;
transitions found in the scan; `flowbook states`; machine checks in `check`; transition lenses.

Design rulings (session 2):

1. `machine` and `scope` records live in a separate `.flowbook/machines.jsonl` but load into the
   existing `Connections` object. Cost: a later split if machines grow their own lifecycle.
2. Source state derived from code where possible; tables need an agent-written `from` map. Cost:
   a changed index→state map goes stale until `check` sees an unknown state.
3. No per-transition confirmation records (F4 lesson). Cost: nothing marks one transition reviewed.
4. Unknown source states are counted, not warned. Cost: they can be ignored.
5. Editor lenses built last; milestones 1–4 ship without the editor.
6. Guards are display-only source text. Cost: one more field.

Build rulings (session 3):

7. `Connections.machines`/`scopes` are optional fields. Cost: `?? []` at each reader.
8. Prefilter fragments also come from `states`, only inside each machine's `files` globs. Cost:
   p-net parses 32 files instead of 29.
9. Files named by `scope` anchors are always parsed and join the cache key. Cost: none.
10. Task 6 (lenses) on Opus, not Sonnet; Task 3 dispatched while Task 2 was in review. Cost: tokens.
11. Timing judged as relative cost (alternating runs with and without `machines.jsonl`), because
    absolute cold times on this laptop moved 1.4–3.1 s with load during the session. Measured
    +2.4 %, +7.7 %, +4.5 % (p-net). Cost: drift since 1b is not visible; re-time when quiet.
12. Event fallback is display-only: CLI and lens show `in <function>` when no event case. Cost:
    JSON consumers must do the same.
13. "`from` key matches no table" sees only tables with a kept row. Cost: a rare false error.
14. A fall-through group with several event labels gives one transition per event (p-net CMSM
    RUN → IDLE on DATA and on ABORT).
15. New source derivation `test` (setter inside `if (state == X)`), after `case`: not in the
    spec's a–d list, but it is the CMDEV/CMPBE shape and as strong as a case. `||` with a
    non-state operand, `!=` and `else` give no source. Cost: one more `via` value.
16. Guards drop comments; a guard equal to the test `if` is omitted; for a test source the
    guard and triggers come from the `if`'s consequence.
17. Triggers still count sends in sibling branches (backlog G2). Cost: "sets off" over-reports
    (p-net cmio 3 vs 1).
18. CMDEV reaches 18/22 (82 %) known without scopes against the spec's 90 %; 20/22 (91 %) with
    one scope; 18/21 (86 %) without the genuine any-state abort. Accepted, not chased with more
    rules (the `else` case needs negation). Cost: spec target missed by two transitions.
19. Lenses group transitions sharing site, target, event and guard (`A, B → C`); the CLI keeps
    one line each. A computed key `c ? A : B` gives two transitions.
20. Reviews: task reviewers only on Tasks 2 and 3 (plus scoped re-reviews of both fix rounds);
    final review on Fable. Cost: Tasks 1, 4, 5, 6 unreviewed until the final review, which found
    two wrong-source bugs (nested callers, `||` tests), both fixed.

Measured (2026-11-21): p-net 6 machines, 7 unknown sources; CMSM exactly the spec's 4
transitions incl. `sched → pf_cmsm_timeout`; i-link DL message handler 30/33 (91 %) known without
scopes, 32/33 with; CM 32 rows → 32 transitions with `from` map and actions. Numbers in both
READMEs.

Open points:

- [x] Diagram view: not in the first cut (user, 2026-11-21) → backlog G1.
- [x] Guards: kept as display-only source text.
- [ ] Track G follow-ups (G2 sibling-branch triggers, G3 small items).

## Design 3 — Code intelligence for agents (umbrella approved)

Design `docs/superpowers/specs/2026-11-28-code-intelligence-design.md`. Approach C: git for
knowledge, rebuildable SQLite index for evidence. Seven cross-piece calls listed in the design
(capture store outside git, synthetic fixture, instance key, trace macros ignored by
fingerprints, benchmark checkpoint after P3, Linux only, full suite before P5).

Rulings:

1. Plans are written one piece at a time by the coordinator, not all up front and not by
   subagents (later pieces depend on earlier results). Cost: slower start on P4–P7.
2. P1 execution: subagent-driven (user). Task reviewers only on Tasks 1, 4, 7 (format, parser,
   decode) plus one final review on the most capable model. Cost: Tasks 2, 3, 5, 6, 8–10
   unreviewed until the final review.

Open points:

- [x] P1 brainstorm: shared memory to a Linux core as main transport; design + plan written.
- [ ] Consider a first cut of P6 (MCP + clangd over existing knowledge) in parallel after P1's design.

### P1 — Trace library and capture format (built 2026-11-28)

Design `docs/superpowers/specs/2026-11-28-trace-library-design.md`, plan
`docs/superpowers/plans/2026-11-28-trace-library.md`. Capture format v1 in `clib/fbtrace/FORMAT.md`.

Rulings (build):

1. `fbtrace_init` resets all library state; port hooks run only under lock + busy guard.
2. Final order is lock → busy (recursion guard only) → write → clear busy → unlock. The first
   order (busy before lock) lost every ISR pending at unlock (final review C1). An instrumented
   `lock`/`unlock` is detected at init (returns -2), not tolerated. Cost: init must run before
   other contexts trace; a live re-init with instrumented ISRs pending can misreport -2.
3. Every skipped or ring-full record is counted in the ring's `dropped`; the drain writes
   `dropped <n>` hostmarks at file start and at cut/stop, and decode takes the max of drop
   records, ring field and hostmark delta. Cost: a restart with a higher total can undercount.
4. No read-modify-write atomics on ring memory; `FBTRACE_NO_ATOMICS` makes the busy/skip counters
   plain too (single core, masking lock). Cost: concurrent multi-core producers are skipped and
   counted (one instance per core later).
5. Ring header `reserved[0]` is a generation counter; the drain resyncs on a target re-init.
   Cost: a narrow stale-tail race remains, self-healing.
6. Drain copies with aligned 32-bit reads; `--offset` must be 4-aligned. Minimum ring
   32 + 2 × 96 bytes.
7. `cost_ticks` times full writes (lock, hooks, copy into the ring) at init.
8. Decode supports non-PIE ELF only and warns on `ET_DYN` (`--strict` fails). Fixture links
   `-no-pie`.
9. Globals never anchor to a same-named static; the build id compares on the first 40 bytes.
10. `records`/`contexts` in the summary count emitted event kinds only (not `ctx`/header).
11. Explicit `--compile-commands` to a missing file is an error; absent → defaults → all sources
    with a warning.
12. Fingerprints ignore any `FB_[A-Z0-9_]+(...)` statement (spec default). Cost: an unrelated
    `FB_*` macro hides changes from staleness.
13. `fixtures/trace-sample/.flowbook` holds config + instance only. Revised in P2 (P2 design
    call 12): rules and machines join with cross-task hops, not in P2. Cost: spec deviation, small.
14. Reviews: task reviewers on Tasks 1, 4, 7 (each needed one fix round); Tasks 3, 4, 5, 6, 7, 8
    partly run in parallel on disjoint files; final review on Fable plus one extra targeted round
    for an exclusive-access regression the fix wave introduced. Cost: tokens.
15. An ESP32 on USB was offered for UART tests; no ESP-IDF toolchain installed, not used.
16. Cortex-R5 check (TI Arm Clang 5.1.1, `-mcpu=cortex-r5 -mfloat-abi=hard -mfpu=vfpv3-d16 -O2`,
    ARM and Thumb): library and an instrumented file compile cleanly; default build has 44
    LDREX/STREX, all on `S.busy`/`S.skipped`/`S.probe`; `FBTRACE_NO_ATOMICS` build has 0. Use
    `FBTRACE_NO_ATOMICS` for the first hardware run (single core, masking lock). Cost: none while
    the stack runs on one core.

Open points:

- [ ] Hardware check (waiting on the user).
- [ ] Optional: UART byte-stream smoke test on a spare board (ESP32 offered) once a toolchain is set up.
- [ ] Sync hostmark paired with the newest device timestamp (P4).
- [ ] Deferred minors: varint 10th-byte range, ring-dump detection by magic only, overrun test
      gaps; duplicate arg names, re-init time base, contexts merged by name, header addr size vs
      ELF, quotes in `FB_EVENT` args, relative `directory` in compile_commands; `FB_EVENT` 13+
      args; re-init with a different port struct; a skip after the last fold of a run stays
      uncounted until the next record; a reboot finished between drain polls with generation 1
      is missed (restart the drain after a reboot).

### P2 — Trace import and reference flows (built 2026-11-29)

Design `docs/superpowers/specs/2026-11-28-reference-flows-design.md` (calls 1–12), plan
`docs/superpowers/plans/2026-11-28-reference-flows.md`. Branch `design-3-p2-reference-flows`.

Rulings (build):

1. Tasks 1, 2, 4 dispatched in parallel (disjoint files), then 3; coordinator owns
   `packages/trace/src/index.ts` exports. Cost: a conflict if an agent strays.
2. Duplicate-name node ids use `.` (`helper.a.c`), not `@`: core's Id disallows `@`. Cost: none known.
3. Variant counts in merged loops stay totals, labelled "in total". Cost: longer labels.
4. Task 5 ran parallel to the Task 4 review, Task 6 parallel to reviews. Cost: wording drift (none seen).
5. Task 7 added: streamed events, incremental folding, refusals checked before events load, ring
   `max(1 MiB, n×1024)`. Cost: summarizer churn after its review.
6. Import still holds all decoded events (~360 B/event) — deferred until the hardware event count
   is known. Cost: ~10 GB at 30 M events.
7. Dev harness `root=trace` added by the coordinator. Cost: none.
8. Final review fixes: budget bisects cut depth (≤ 2 + ⌈log2 D⌉ passes; early abort skipped —
   folding can shrink a list late, so a running count is no lower bound); manifest commits must be
   hex 7–64 and resolve via `rev-parse`; `verified` holds the full SHA, `reference.commits` keeps the
   manifest's strings; `import --promote` exits 1 on any refusal or slug collision; unchanged
   `run.json` skips file hashing; missing store dir is an error. Cost: a store whose files change
   under an unchanged `run.json` is not re-verified.
9. Not fixed, logged: `show --json` prints raw value arrays (M3); task order by first activity can
   flip between runs and renumber ids (M4); C++ overloads in one file share an anchor (M6, P1 limit).

Volume (fixture, 100 k requests): 2.8 M events, 0 drops; import 29 s / 999 MB RSS; promote 30 s /
231 MB → 19 steps; show 26 s / 205 MB.

Open points:

- [x] **Inline dispatch loops don't fold** → P2b cycle folding (`5c8e409..9c7e045`): 2000
      iterations → 13 steps, no cut. Memory is still O(n) when a trace doesn't fold.
- [ ] Hardware check: events per conformance test; import time, RSS and index size; promote step
      count and whether loops read well on the cyclic path; unresolved function count; harness
      writes `run.json` (commits per repo, dirty, hashes) with those commits present locally.
- [ ] Budget bisect assumes step count never shrinks as depth grows (re-review residual; no
      counterexample found). If a hardware run shows a too-shallow cut, compare with a linear scan.
- [ ] Import memory (rule 6) once the event count is known.
- [x] Task order stability (M4) → tasks by ctx name (`a15993b`). `show --json` raw arrays (M3) →
      value summaries (`a15993b`).
- [ ] Deferred minors: `runs` creates the index with no store dir; refusal texts not bare codes;
      unstamped warning wording; corrupt/single-reason refusal tests; SQLite ExperimentalWarning in
      vitest output; e2e imports into the fixture's real index; `sm_set` labels lose from/to
      (machines, later).

### P2b — Stable reference flows (built 2026-11-29)

Design `docs/superpowers/specs/2026-11-29-stable-references-design.md`, plan
`docs/superpowers/plans/2026-11-29-stable-references.md`. Branch `design-3-p2b-stable-references`.
A `cycles` stage after tandem and same-function variants folds leader-aligned iterations
(`recv … ×n, k variants, order not kept`); tasks sort by ctx name; `show --json` summarizes values.

Rulings:

1. Implementers don't commit; the coordinator commits per task. Task reviewer only on Task 1 (fold
   rule); final review on Opus (user: Fable no longer available). Cost: Tasks 2, 3 unreviewed until
   the final review (it found doc and comment drift only).
2. Task 3 (fixture) ran parallel to the Task 1 review (disjoint files). Cost: none seen.
3. Task 1 widened the spec: a tandem loop spanning several segments joins a cycle, and cycle items
   lead. Fix round: such a loop supplies a repeat only when its shape also occurs at another
   position, and as last segment it needs a matching shape. Cost: a dispatch whose repeats all sit
   inside one tandem loop keeps tandem's form.
4. Final review: a run folds only when some segment shape occurs **≥ 3 times** (spec said 2), so a
   startup sequence with one repeated helper call keeps its order. Cost: a dispatch with at most
   2 repeats of any iteration stays unfolded and the budget cuts depth as before.
5. The stream's skip shortcut checks `suffixMayFold` (found by the fix wave: with threshold 3 a
   suffix of a non-folding run can fold on a shorter last segment). Cost: none; linear time kept.
6. Fixture trimmed to keep the reference under 40 steps: no `disp_recv` wrapper (`disp_task` calls
   `mbox_fetch` directly), shutdown check inlined. Cost: the fixture's leader is shared with `stack`.
7. Entry of a reference is the first task by name (`task.app`, not `task.main`). Cost: none known.
8. `run-test.sh` resolved a relative store (and `BUILD`) after its `cd`, writing runs under the
   fixture dir; fixed by the coordinator (pre-existing). Cost: none.
9. Variant order stays first occurrence; timing-driven dispatchers can number variants (and so
   `s`/`b` ids) differently between equivalent runs. Deferred to P3 (match by structure, or sort
   variants by shape string). Cost: P3 must not diff ids.
10. Parked (re-review of the fix wave): streaming is quadratic on a long run that never folds and
    ends on a twice-seen tail (skip disabled by `suffixMayFold`). A non-folding run is at most
    ~2 × (distinct iteration shapes) segments, so the cost is quadratic in distinct shapes, not
    trace length (8000 distinct shapes → 22 s; tens → ms). Cost: a pathological trace with
    thousands of structurally distinct iterations promotes slowly; bounded-skip fix described in
    the review if a hardware run shows it.
11. `show --json` caps the distinct set at 16; exported JSON types deferred.

Volume (fixture, 100 k requests, 4 tasks): 3.85 M events, 0 drops; import 33 s / 1.26 GB RSS;
promote 33 s / 250 MB → 39 steps. Linear against P2. Reference e2e stable over 6 repeated runs
(it failed ~1 in 6 before, on task order).

Open points:

- [ ] Hardware check additions: does the cyclic path fold with no depth cut (look for
      `… ×n, k variants` on the dispatch task, not `(+n calls below)`); task section names; how
      many variants the dispatcher shows and whether they read as the real message types.
- [ ] P3: variant order and ids not stable across runs with different message order (ruling 9).
- [ ] Bounded skip for the cycles stream (ruling 10) if promote time grows on a real trace.
- [ ] Deferred minors: `Seg` duplicates `Variant`; exported `tasksToJson` types; unnamed contexts
      (`ctx<n>`) still sort by first-trace id.
