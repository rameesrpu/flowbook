# Design 3 — Code intelligence for agents (umbrella)

Date: 2026-11-28. Status: umbrella design from a brainstorm with the user; **approved by the
user** (2026-11-28). Each piece below gets its own design (brainstorm → design → plan → build)
before it is built. This document fixes the direction, the shape of the data and the order.

## Intent

Flowbook's main purpose becomes **code intelligence for coding agents** working on large embedded
C/C++ protocol stacks. The diagrams and the VS Code extension stay, but become a side effect:
human review of diagrams does not scale once agents do most of the development.

The target task: an agent builds new features or a new application layer on top of a protocol
stack. Given only an API list, the stack source and the protocol spec, it misses the internal
mechanisms a working device depends on: which task a call runs in, what must happen before
startup, the order callbacks arrive in, who owns which buffer. Learning those by trial and error
costs many iterations of build, flash and conformance testing.

Flowbook closes that gap by **instrumenting the stack code and recording what really happens**
in every conformance test and scenario, compressing that into a form an agent can read without
opening 20 files, and keeping it checked against the code as the code changes.

### The workflow it serves

1. The stack code is instrumented with Flowbook's trace library.
2. A conformance suite (for example PROFINET's Automated RT Tester) or scenario tests run against
   a build of the stack. Each test produces a trace, plus whatever the test tool reports (a
   verdict report, a network capture).
3. Flowbook imports each passing run as the **reference flow** for that test.
4. A **coverage check** per test: every pass criterion in the test spec and every frame the device
   sends in the network capture must be explained by trace events. Unexplained items are gaps:
   add a trace point, or record a _requirement outside the traced code_ that the design must
   supply.
5. Flowbook **clusters** the reference flows (tests × functions/events) into candidate
   components, shared base parts and cross-cluster edges. A capable model decides the
   architecture: components, shared parts, interfaces and dependency directions. Flowbook
   records it.
6. Agents build component by component in dependency order and run each component's tests (with
   the user's own test harness, outside Flowbook).
7. A failing run is imported automatically and **diffed against the reference**: the first
   divergence per task, tied to code. When newer code passes a test, its run can replace that
   test's reference.
8. After a fix, the agent writes a **lesson** (what diverged, root cause, fixing commit), anchored
   and stale-checked like other Flowbook knowledge.
9. Throughout, agents query all of this, plus clangd's exact symbol facts, through one **MCP
   server** that returns compact answers.

Success is measured, not assumed (see Evaluation).

## Prior art and where Flowbook fits

What coding agents use today for code intelligence, and the gap each leaves for an embedded
stack:

| Approach                                    | Gives the agent                                                         | Gap for an RTOS protocol stack                              |
| ------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------- |
| Language server via MCP (clangd)            | Exact definitions, references, types, macros under the real build flags | Synchronous calls only; no "what happens next" across tasks |
| Ranked repo map (tree-sitter + PageRank)    | A compact overview of important symbols                                 | Shallow; no mechanisms                                      |
| Embedding search over code                  | Fuzzy "where is X handled"                                              | Imprecise; misses indirect paths                            |
| Code property graphs / dataflow query tools | Dataflow and impact queries                                             | Heavy; blind to queues, callbacks, dispatch tables          |
| Generated wikis                             | Prose explanations                                                      | Drift from the code; unverifiable                           |
| Runtime traces                              | What really happens, in order                                           | Need hardware and good scenarios                            |
| Agent memory of past tasks                  | Lessons                                                                 | Usually unanchored and unchecked                            |

Flowbook's position: combine these layers, each grounded in something checkable — facts from
clangd, async edges from Flowbook rules, behaviour from traces, meaning from anchored and
stale-checked agent notes, and links out to spec clauses and tests — behind one query interface
with compact answers. What Flowbook already has that the others lack: knowledge that knows when
it is stale (anchors + fingerprints), and the async hops (mailbox posts, callback registrations,
dispatch, state transitions) where most of an RTOS stack's mechanism lives.

## Principles from the brainstorm

- **Answers, not files.** The agent should get a one-page model of a component or scenario
  instead of reading 20 files and possibly missing half.
- **Mechanical work in Flowbook, judgment in the model.** Flowbook computes (decode, diff,
  cluster, coverage numbers) deterministically; the agent names, decides and explains; `check`
  keeps the result honest. Flowbook never calls a model.
- **Use the most capable model for rare, high-stakes decisions** (the architecture), cheaper
  models for routine work.
- **Failures are noise, lessons are signal.** Failed runs are diffed automatically and their raw
  traces kept only for a while; what survives is the lesson.
- **The reference moves.** A passing run of newer code replaces the old reference, so references
  describe the code as it is, not as it was.
- **Measure before polishing.** The benchmark decides which pieces stay.

## Goals, non-goals, anti-goals

Goals:

- A C trace library for firmware, and the import that decodes its output into events tied to code
  anchors.
- Reference flows per test, kept in git in summarized form.
- Reference diff for failed runs, tolerant of a different architecture.
- Coverage check of traces against test-spec criteria and the network capture.
- Clustering with the numbers an architect needs, and an architecture record that `check` keeps
  honest against new traces.
- Lessons from fixed failures.
- An MCP server combining Flowbook's knowledge, the trace evidence and clangd facts.
- A benchmark showing whether all this helps an agent.

Non-goals:

- Flashing, running test tools or controlling hardware. That is the user's harness in the stack
  repo; Flowbook consumes its outputs.
- Calling a language model. Flowbook prepares input and records decisions; the model comes from
  whatever agent the user runs. This keeps it offline- and CI-friendly.
- Spec search. A separate spec tool (for example an MCP server over the spec) does that;
  Flowbook stores clause references only.
- Tracing code the user is not allowed to instrument. Flowbook only records the code it is
  pointed at.
- Languages other than C/C++; servers or accounts.

Anti-goals (failure even if it technically works):

- **Context bloat.** An answer that makes the agent read as much as the raw code or raw log
  defeats the purpose. Every query has an output budget and drill-down handles.
- **Knowledge that drifts silently.** Anything stored in git must know what it was built from and
  be flagged by `check` when that changes.
- **Tracing that changes the result.** If enabling traces makes timing tests fail, the traces are
  useless as references.
- **A diff that flags legitimate differences.** New code may call the stack in a different order
  and from different tasks; that must not show up as divergence.
- **Project data in the Flowbook repo.** Traces and knowledge from a user's stack stay in that
  stack's repo. Flowbook's own fixtures are synthetic.

## Constraints

- Target: RTOS firmware (for example an Arm Cortex-R MCU with FreeRTOS, a clang-based vendor
  compiler, UART for logs). The trace library must be plain C with no OS or vendor dependency;
  transport is a hook the user implements.
- Test tools may run on another machine (for example Windows) and produce a verdict report and a
  network capture per run.
- Local and CI only; git holds knowledge; MIT licence.
- `packages/core` stays browser-safe (the webview bundles it); Node-only work goes in
  `packages/resolver` or new Node packages.
- Existing design rules still hold for git-stored records: anchors are file + symbol (+ sig),
  never line numbers; unknown fields are errors.
- Protocol-specific knowledge (frame types, record indices) must not be hard-coded in Flowbook.
  Wire data comes in through a generic format (for example tshark's JSON export, which already
  has dissectors for most industrial protocols); anything protocol-specific is configuration in
  the user's repo.

## Approaches considered

- **A. Everything in git as JSONL.** One data model, reuses anchors and `check` directly.
  Rejected: hundreds of runs with thousands of events each bloat the repo, make diffs noise, and
  make cross-run queries slow.
- **B. A database at the centre.** Fast cross-run queries, natural for clustering. Rejected:
  near-rewrite, and decisions and lessons would stop travelling with the code or being
  reviewable in a PR.
- **C. Git for knowledge, a rebuildable local index for evidence. Chosen by the user.**
  - In git (`.flowbook/`): what was decided or learned — summarized reference flows, the
    architecture, coverage results and requirements outside the traced code, lessons, plus
    today's flows, rules and machines. Small, anchored, reviewable.
  - Local index (SQLite, not committed, rebuilt on demand): the evidence — decoded events, the
    clangd symbol and call index, the merged graph. Deleting it loses nothing that can't be
    rebuilt from the capture store and the code.
  - Cost: two stores to keep in step. Every git record built from traces names the runs it came
    from, so `check` can tell when it is outdated.

## Decided in the brainstorm (user)

1. Flowbook's main purpose is code intelligence for agentic models; human review is secondary.
   Earlier roadmap goals are not binding.
2. Behaviour is recorded by instrumenting the stack code (its public boundary and its internal
   mechanisms) while conformance tests and scenarios run.
3. The architecture of new code may be anything that passes the tests; optimizing comes later.
4. Traces are checked against the test spec (and the network capture) for gaps before they are
   relied on.
5. Failed runs are diffed against the reference automatically; failures are not kept as
   permanent flows, but fixed failures become lessons.
6. Clustering: the mechanical half in Flowbook, the judgment half by a model.
7. Approach C.
8. **Repos:** the Flowbook repo is completely separate from any stack repo. A stack repo has its
   own `.flowbook/` where all knowledge lives (reference flows, coverage, architecture, lessons).
   Nothing built from a user's stack goes into the Flowbook repo.

## The pieces

Order is the build order; each piece is usable on a small set of tests before the next starts.

### P1. Trace library and capture format

A small C library (header + one source file, MIT) linked into the firmware.

- An event is compact binary: event id, task/ISR id, timestamp, a few integer arguments, and an
  optional instance id (see cross-piece call 3). No string formatting inside the stack.
- Events go into a RAM ring buffer and are drained outside the critical path (a low-priority task
  writing to UART, or a debugger read). Transport is a user hook. Dropped events are counted and
  reported, never silent.
- Event ids map to code: the build produces a map (id → file + symbol) from the ELF/map file, so
  decoded events become anchors.
- Two levels: **full** for reference runs, **light** (public boundary only) for routine runs.
- Open for the P1 design: how the whole stack is covered — compiler function-entry
  instrumentation (no source edits, address-based, heavy volume; support in vendor compilers
  varies) versus trace points at selected places (boundary functions, plus the sites Flowbook
  rules already find: mailbox posts, callback calls, state transitions), or both; how arguments
  are chosen; how runs are cut into one capture per test (likely the harness runs one test per
  invocation); how timestamps line up with network-capture time.

### P2. Import and reference flows

- `flowbook trace import` decodes a capture (with its id map and the build's commit) into events
  in the local index, tagged with test id and run id.
- For a passing run promoted to reference, Flowbook writes a **summarized reference flow** to git:
  per task and per instance, the sequence of events with repeats collapsed into loops, using the
  existing flow schema where it fits so the webview can show it. It records its source run and
  commits.
- `check` flags a reference whose anchors no longer resolve or whose functions changed
  fingerprint since it was recorded.

### P3. Reference diff

- `flowbook trace diff <run>` compares a run with its test's reference and reports, per task and
  per instance, the first divergence, the events around it and the code location.
- Tolerant of a different architecture: compares as a partial order (events in different tasks
  may interleave differently); the stack's responses and the wire are the hard requirements;
  calls made in a different order by the layer above are reported as soft differences.
- Output is short enough for an agent to read in full.
- Promotion: when newer code passes a test, its run can replace the reference.

### P4. Coverage check

- Inputs per test: the test's pass criteria, the network capture (as generic frames), the trace.
- Mechanical part (Flowbook): frames the device sent that have no trace event nearby in time;
  trace gaps; dropped events.
- Judgment part (agent, with a spec tool): map each pass criterion to the events that explain
  it. The criteria come from the test spec, extracted once by an agent into records.
- Result in git: per test, covered / gaps, and **requirement** records for behaviour the design
  must supply that the trace cannot show (port/PHY setup, indicator LEDs, non-volatile storage,
  generated data contents, timing limits).

### P5. Clustering and the architecture record

- `flowbook cluster` builds the graph of tests × functions and events from all reference flows,
  runs a standard community-detection algorithm, and reports in compact form: candidate clusters
  with their tests and functions, hub functions used by most clusters (candidates for shared
  base components), cross-cluster edges, and a dependency matrix.
- A capable model (the user's choice; recommended: the most capable available, since this runs a
  few times in a project's life) names and adjusts clusters and decides components, shared parts,
  interfaces (call, event or queue) and dependency directions.
- The decision is written to git as `component` and `interface` records: each component with its
  functions, tests and allowed interfaces; requirements assigned to components.
- `check` against new traces: a call crossing components without a declared interface is flagged
  (architecture drift); a component whose tests all pass is reported done.
- Gives the build order: dependencies first.

### P6. MCP server and clangd

- One MCP server (stdio) over git knowledge, the local index and clangd.
- clangd runs on the project's `compile_commands.json` (from the vendor build; vendor-specific
  compiler flags need handling) and provides exact definitions, references and call hierarchy.
  Flowbook joins its async edges (mailbox, callback, dispatch, state transition) onto clangd's
  call graph to give an **effective call graph across tasks**, stored in the index.
- Example questions it answers: "what happens after `X`", "who reaches `Y`, across tasks", "what
  breaks if I change `Z`" (functions, tests and components affected), "component `C`: its
  functions, interfaces, tests, requirements", "reference flow for test `T`", "first divergence
  of run `R`", "lessons about `X`".
- Every tool has an output budget and returns handles for drilling down instead of dumping.
- Absorbs the old roadmap design 4 (MCP server).

### P7. Lessons

- `lesson` records in git: the symptom, the divergence, the root cause, the fixing commit, the
  tests involved; anchored to the code they explain and fingerprint-checked.
- Written by the agent after a fix (the skill tells it when and how), retrieved through the MCP
  server by symbol, component or test.

## Evaluation

A benchmark on a small first feature: the same development tasks done by the same agent with and
without Flowbook's MCP server. Measured per task: build-flash-test iterations to green, tokens,
wall time, files read, and whether the result passes the component's tests. Run once on P1–P3
(traces and diffs only) and again after P6. If Flowbook does not reduce iterations or tokens, the
pieces that don't help are dropped rather than polished.

## Effect on the roadmap

- Old design 3 (walkthrough mode, "you are here") is deprioritized; the webview and extension get
  only what comes for free (showing reference flows).
- Old design 4 (MCP server) becomes P6. Old design 5 (spec references) becomes clause references
  in coverage, component and lesson records.
- Existing parts carry over: anchors and fingerprints, the tree-sitter resolver, rules, sites,
  pairing, machines, the scan cache, flows and `check`.

## Cross-piece calls (coordinator, after the builder check)

These were settled without the user; each says what it costs if wrong.

1. **Raw evidence lives in a capture store outside git**: a folder the user's harness owns (path
   in Flowbook config), one directory per run holding the capture, the id map, the test tool's
   report and the network capture, plus a manifest with run id, test id, commits and a content
   hash. Import reads it and the index is rebuilt from it. If a run a git record names is no
   longer in the store, `check` reports "evidence unavailable", not "stale". Cost: old evidence
   can be lost if the user deletes the store; records stay valid but can't be rebuilt.
2. **Synthetic stand-in for Flowbook's own tests and CI**: a small program that runs on Linux,
   uses the trace library and emits events the way firmware would, plus synthetic tshark-JSON
   frames and fake test reports, all in `fixtures/`. It tests Flowbook's code, not any stack. At
   the end of each piece, an agent working in a real stack repo runs it on hardware with the user
   in the loop. Cost: the fixture can miss real-hardware problems (timing, UART throughput) until
   that run.
3. **Generic instance key**: events may carry an instance id (a connection, session or channel).
   Config in the user's repo says which argument of which event is the instance. P2, P3 and P5
   group by task + instance. Part of P1's format from the start. Cost: one more config item to get
   right.
4. **Trace points may edit the stack's source.** Fingerprint normalization strips calls to
   configured trace macros, so adding or moving a trace point does not make references and
   lessons stale. Cost: a change in `symbols.ts` that every piece relies on, built in P1.
5. **The benchmark is a checkpoint, not an automatic stop**: run after P3, results go to the user,
   who decides whether P4–P7 go ahead as planned. Cost: the benchmark tasks and measurement are
   built during P3, not later.
6. **Flowbook runs on Linux.** The user's harness fetches test-tool outputs from other machines
   into the capture store. The index uses Node's built-in SQLite. Cost: a Windows-only user can't
   run it until a later port.
7. **Order with the full suite**: P1–P4 are built and checked on a few tests. Then the full suite
   is captured and coverage-checked. P5 runs on the full suite, because clustering a few tests
   gives no meaningful architecture. Building new components starts after P5's architecture
   exists. Cost: component work waits for the full capture.

## Left to each piece's design

Record formats, command names and flags, the trace binary format, id-map generation, clustering
algorithm and parameters, partial-order diff algorithm, clangd integration details, MCP tool list
and output budgets, index schema, and how the skill guides agents through the workflow.
