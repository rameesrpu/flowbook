# Design 3 / P1 — Trace library and capture format

Date: 2026-11-28. Status: written by the coordinator after a short brainstorm; **waiting for the
user's approval**. Part of the umbrella design
[2026-11-28-code-intelligence-design.md](2026-11-28-code-intelligence-design.md) (read that first).

## Intent

Record what a protocol stack really does while a test runs, cheaply enough that the test result
does not change, and decode it into events tied to code anchors. Everything later (reference
flows, diffs, coverage, clustering, lessons) is built from these captures, so P1 fixes a format
that every transport produces identically.

Success:

- A synthetic fixture program built with the library on Linux produces a capture that decodes to
  the expected events, every event's function resolving to a Flowbook anchor. Runs in CI.
- On real hardware (checked with the user): with full tracing of the stack's own files, a
  conformance test that passes without tracing still passes with it, and the capture reports
  zero dropped events, using the shared-memory transport.
- Per-event cost is measured by the library and reported in the capture.

## Goals, non-goals, anti-goals

Goals:

- `fbtrace`: a C library (one header, one source file, C99, MIT) with a RAM ring buffer, function
  entry/exit hooks for compiler instrumentation, explicit events with arguments, markers, task
  and ISR context, and counted drops.
- One capture format for all transports.
- Three transports: **shared memory** drained by a Linux program on another core of the same SoC
  (main), **memory dump** after each test (debugger read, e.g. a vendor scripting tool), and
  **byte stream** (UART) as the fallback.
- `flowbook trace decode`: capture + ELF → JSONL events with anchors, for inspection and for P2.
- Fingerprints ignore trace macros (umbrella cross-piece call 4).
- A buildable synthetic fixture (`fixtures/trace-sample`) and CI round-trip test.

Non-goals:

- Importing into the index, reference flows, diffs (P2, P3). P1 stops at decoded JSONL.
- Running tests, loading firmware, collecting test-tool outputs (the user's harness).
- An RTOS port layer beyond two hooks (current context, timestamp). Examples for FreeRTOS go in
  the docs, not in the library.
- DWARF parsing. ELF symbols are enough for P1.

Anti-goals:

- **Tracing that changes the result.** No formatting, no locks held across transport I/O, no
  blocking in the hooks. The library measures its own cost.
- **Silent loss.** Every dropped event is counted and the count appears in the capture.
- **A format tied to one transport.** Decode must not care which transport produced a capture.
- **An id registry to maintain.** Event ids must come from the build, not from a hand-edited
  table.

## Decided in the brainstorm (user)

1. Real-time core runs the stack; when the SoC has a Linux-capable core sharing DDR (the user's
   board does), traces go through **shared memory** to a Linux program — throughput is then not a
   constraint, so the whole stack can be traced, including the cyclic path.
2. The library supports other transports so the same captures work on boards without a Linux
   core.

## Approaches considered (coverage of the stack)

- **Hand-placed trace points only.** Precise and cheap, but edits the stack everywhere and misses
  whatever nobody thought to trace. Rejected as the main method.
- **Compiler entry/exit instrumentation only** (`-finstrument-functions`, supported by GCC, Clang
  and TI Arm Clang; TI notes it is less tested for C++). Covers every function in the
  instrumented files with no source edits, but carries no arguments.
- **Both (chosen).** Instrumentation gives the full call picture; a few explicit events add the
  arguments that matter (keys, handles, return codes, instance ids) at the public boundary and at
  the sites Flowbook rules already find (mailbox posts, callback calls, state transitions).

## The design

### Events

Every record is one of:

| Kind       | Carries                                                                      |
| ---------- | ---------------------------------------------------------------------------- |
| `enter`    | function address, timestamp, context                                         |
| `exit`     | function address, timestamp, context                                         |
| `event`    | descriptor address (see below), timestamp, context, 0–4 32-bit arguments     |
| `mark`     | descriptor address, timestamp, context (named points: "startup done", etc.)  |
| `ctx`      | context id → name (emitted once per new task, on first sight)                |
| `drop`     | number of records lost since the last record that fit                        |
| `header`   | magic, format version, timestamp clock rate, build id, per-event cost        |
| `hostmark` | written by the drain/harness side: host time + text (e.g. `test-start <id>`) |

Encoding: timestamps as varint deltas per context; addresses as 32-bit values (64-bit when the
build is 64-bit, flagged in the header). In memory the buffer holds whole records; on byte
streams records are framed (COBS or equivalent) so a reader can resync after lost bytes. Exact
byte layout is left to the plan, but it is versioned from the start.

### Event ids come from the build

- `enter`/`exit` carry the function address; decode maps it to a function name through the ELF
  symbol table (static functions are told apart through the ELF's file symbols).
- Explicit events use `FB_EVENT(name, a, b, c, d)`. The macro creates a static const descriptor
  in a dedicated section (`.fbtrace_desc`) holding the event name, `__FILE__`, `__func__` and the
  argument names (stringified). The record carries the descriptor's address. Decode reads the
  section from the ELF. No registry, no generated header, ids never collide. The section is an
  ordinary loaded read-only section (a few bytes per trace point), so it works with any linker;
  the user adds one line to the linker script.
- Build id: a string the build passes in (for example commit + build time, via a define or a
  generated file), stored in a symbol `fbtrace_build_id` and copied into the capture header.
  Decode reads the same symbol from the ELF and refuses a mismatch. No post-link step.

### Context and time

Two hooks the user implements (a FreeRTOS example is documented):

- `fbtrace_port_context()` → current task handle, or a fixed ISR id when in an interrupt.
- `fbtrace_port_timestamp()` → a free-running counter; its rate is given at init and written to
  the header.

The library maps task handles to small ids and emits a `ctx` record (with the task name from a
third, optional hook) the first time a task appears.

### Ring buffer and concurrency

- One ring buffer per producer core; records are written lock-free with interrupts briefly
  masked (or per-context reservation — choice left to the plan, with the per-event cost as the
  test).
- When the reader is behind and the buffer is full, records are dropped and counted; the next
  record that fits is preceded by a `drop`.
- Buffer location and size are set by the user (a linker section), so it can sit in memory shared
  with another core.

### Levels and exclusions

- **Full:** the stack's files are built with entry/exit instrumentation; explicit events on.
- **Light:** no instrumentation flag; explicit events only.
- A runtime enable mask (enter/exit, events, marks) so a build can switch at startup.
- **Exclusions:** hot code is excluded at build time, by building those files without the
  instrumentation flag (and, where the compiler supports it, instrumenting after inlining). No
  runtime table and no call counts: with shared memory, exclusions should rarely be needed.

### Transports

- **Shared memory (main):** the buffer lives in a DDR region both cores can see. A small Linux
  program (`fbtrace-drain`, C, in the same directory as the library) maps the region, drains it
  continuously into a capture file, and accepts commands from the harness to insert `hostmark`s
  and to start a new file per test. The region is reserved in the Linux device tree and
  configured non-cacheable (or write-through) on the real-time core, so the drain never sees stale
  data. The drain writes a periodic `hostmark` pairing host time with the newest device
  timestamp it has read (coarse clock sync). Trace data must leave the board over an interface the test
  does not use (USB or a second network port), never the port under test.
- **Memory dump:** the harness reads the buffer and its head/tail indices with a debugger script
  at the end of each test and writes them as a capture file. The buffer must hold a whole test;
  `drop` records show when it did not.
- **Byte stream:** a low-priority task writes framed records to a UART; the PC side writes the
  raw bytes to a file. For light traces.

All three produce the same capture file: a `header`, then records. One capture file per test,
cut by the harness (umbrella cross-piece call 1: the harness also writes the run manifest).

### Decode

`flowbook trace decode <capture> --elf <file> [--json]`:

- Checks the build id; reads ELF symbols and the descriptor section (a small ELF32/ELF64 reader in
  TypeScript, no external tools).
- Rebuilds absolute timestamps and per-context call depth; reports unmatched `enter`/`exit`
  (e.g. after drops) instead of failing.
- Resolves each function to a Flowbook anchor (file + symbol) through the existing resolver,
  searching only the files that were compiled (from `compile_commands.json`, which P6 needs
  anyway); static functions are told apart by the ELF file symbols. A function that does not
  resolve, or resolves to more than one file, is reported, not guessed. C only in P1: C++ names
  are reported unresolved (demangling later if needed).
- Adds an `instance` field to events whose descriptor the config names as carrying one (event
  name + argument name, umbrella cross-piece call 3). The instance is not a separate field in the
  byte format.
- Outputs JSONL events and a short summary: duration, events per kind, per context, drops,
  per-event cost, unresolved functions.
- Lives in a new Node package, `packages/trace`, used by the CLI.

### Fingerprints ignore trace macros

`symbols.ts` normalization removes calls to configured macro names (default: `FB_EVENT`,
`FB_MARK`, any `FB_*` call statement) before hashing, so adding or moving a trace point does not
make existing records stale. Config lives in `.flowbook/` (e.g. a `trace` section in the config
record — format left to the plan).

### Fixture

`fixtures/trace-sample`: a small buildable C program in the style of an RTOS stack — two or three
pthreads as tasks, a mailbox queue, a state machine, a callback registration — instrumented with
`fbtrace` (GCC `-finstrument-functions`, file transport), plus `.flowbook/` rules and machines for
it. CI builds it, runs it, decodes the capture and compares the result with a checked-in
expected summary. GCC is present on CI runners.

### Time alignment with the network capture

P1 provides what alignment needs; P4 does the alignment. Coarse: `hostmark`s at test start and
end plus the drain's periodic sync marks (host clocks synchronized by NTP or PTP). Precise: an
`FB_EVENT` in the stack's frame-send path carrying a frame identifier, which P4 matches with
frames in the network capture to compute the offset.

## Calls after the builder check (coordinator)

Build id as an embedded string (no post-link step); descriptor section loaded, not `NOLOAD`;
exclusions per file at build time, no call counts; decode limited to compiled files via
`compile_commands.json`, C only; instance from config, not the byte format; coarse sync marks in
the drain plus a frame-send event for precise alignment in P4. Cost if wrong: each is a small,
local change in a later version of the format or decode.

## Hardware check (with the user, at the end of P1)

On the user's board (a SoC with Linux cores and real-time cores sharing DDR): build the stack with full tracing, run one conformance test with and without
tracing, compare verdicts, check zero drops and the reported per-event cost, decode the capture
and look at unresolved functions. Findings go into the tracker; nothing from that stack enters
this repo.

## Left to the plan

Exact byte layout and framing, the ring-buffer write scheme, config record fields, CLI flags beyond those named, the `fbtrace-drain`
command protocol, and test cases.
