# P1 Trace Library and Capture Format Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A C trace library (`fbtrace`) for firmware, a Linux drain program, and `flowbook trace decode`, which turns a capture plus its ELF into JSONL events tied to Flowbook anchors.

**Architecture:** The C library writes COBS-framed records into a lock-protected ring buffer whose layout is fixed, so another core, a debugger dump or a UART task can read it. Every transport produces the same capture byte stream. A new Node package, `packages/trace`, parses ELF files and captures and decodes events, resolving functions to anchors with the existing tree-sitter `Resolver`. The CLI exposes it as `flowbook trace decode`.

**Tech Stack:** C99 plus `__atomic` builtins (GCC, Clang, TI Arm Clang); TypeScript (Node 22, NodeNext), vitest; GCC on the build machine and CI for the fixture and C tests.

**Spec:** [docs/superpowers/specs/2026-11-28-trace-library-design.md](../specs/2026-11-28-trace-library-design.md). Umbrella: [2026-11-28-code-intelligence-design.md](../specs/2026-11-28-code-intelligence-design.md).

## Global Constraints

- Library: one header plus one source file (`clib/fbtrace/fbtrace.h`, `fbtrace.c`), C99 plus `__atomic_*` builtins, no dynamic allocation, no stdio, no OS headers, MIT header comment in every C file.
- Every function in `fbtrace.c` carries `__attribute__((no_instrument_function))`.
- No new npm runtime dependencies. The ELF reader is hand-written.
- `packages/core` stays browser-safe: only the zod schema and parse changes go there.
- Never store line numbers in records. Descriptors carry file and function, not line.
- Only little-endian ELF32/ELF64 is supported; a big-endian ELF fails with `error: big-endian ELF not supported`.
- Nothing from a real stack goes into this repo; `fixtures/trace-sample` is synthetic.
- Implementers don't commit and don't run `pnpm add`/`install`. The coordinator does both (CLAUDE.md), so every "Commit" step below is the coordinator's.
- Run commands with `export PATH=$HOME/.nvm/versions/node/v22.23.4/bin:$PATH`.

## Capture format v1 (fixed by this plan; Task 1 writes it to `clib/fbtrace/FORMAT.md`)

**Frames.** Each record is a payload, COBS-encoded, followed by one `0x00` byte. This is the same in memory and in files. A reader can resync at any `0x00`. The largest frame is `FBTRACE_MAX_FRAME = 96` bytes.

**Payload.** Byte 0 holds the kind in bits 0–3 and, for `event`, the argument count (0–4) in bits 4–6. The fields that follow are unsigned LEB128 varints (up to 64-bit). Strings are a varint length followed by the bytes.

| Kind     | Code | Fields after byte 0                                                                                   |
| -------- | ---- | ----------------------------------------------------------------------------------------------------- |
| header   | 1    | version (=1), addr_bytes (4 or 8), clock_hz, cost_ticks, t0, build_id (string, ≤ 40 bytes, truncated) |
| enter    | 2    | ctx, t, addr                                                                                          |
| exit     | 3    | ctx, t, addr                                                                                          |
| event    | 4    | ctx, t, desc, then nargs × arg (u32)                                                                  |
| mark     | 5    | ctx, t, desc                                                                                          |
| ctx      | 6    | ctx, handle, name (string, ≤ 32 bytes, truncated)                                                     |
| drop     | 7    | t, count                                                                                              |
| hostmark | 8    | host_ns, text (string)                                                                                |

`t` is an absolute timestamp in ticks of `clock_hz`. This deviates from the spec's "varint deltas" so that the drain can cut files anywhere without decoding (recorded as a plan ruling). `ctx` is a small id: 0–31 for tasks, `254` for an interrupt (when the port's context hook returns `FBTRACE_ISR`), `255` when the table is full ("other").

**Ring in memory** (native little-endian `uint32_t` fields, 32-byte header, then data):

| Offset | Field   | Meaning                                                     |
| ------ | ------- | ----------------------------------------------------------- |
| 0      | magic   | `0x52544246` (bytes `46 42 54 52`, "FBTR")                  |
| 4      | version | 1                                                           |
| 8      | size    | data bytes, a power of two                                  |
| 12     | head    | total bytes written, wraps mod 2³² (producer, release)      |
| 16     | tail    | total bytes consumed, wraps mod 2³² (reader, release)       |
| 20     | dropped | total records dropped                                       |
| 24, 28 | —       | reserved, 0                                                 |
| 32     | data    | `size` bytes; byte `n` of the stream is at `data[n % size]` |

## Review Focus

1. **Truncated or corrupt capture** (UART byte loss, a file cut mid-frame): decode skips the bad frames, counts them as `corrupt`, and never throws. Test in Task 4.
2. **Drops that unbalance enter/exit:** call depth never goes negative, and unmatched exits and frames still open at the end are counted. Test in Task 7.
3. **Wrong ELF for a capture:** a clear `build id mismatch` error and exit 1, never silently wrong names. Test in Task 7 and Task 8.
4. **ARM Thumb addresses:** symbol values and hook addresses with bit 0 set must still resolve when `e_machine == 40`. Test in Task 3.
5. **Recursion and ring wrap:** a port hook compiled with instrumentation must not recurse forever; writes across the end of the buffer and across the 2³² head wrap must decode intact. Test in Task 1.

---

### Task 1: `fbtrace` C library, format doc and C unit tests

**Files:**

- Create: `clib/fbtrace/fbtrace.h`, `clib/fbtrace/fbtrace.c`, `clib/fbtrace/FORMAT.md` (the format section above, verbatim, plus the field semantics)
- Create: `clib/fbtrace/test/test_fbtrace.c`, `clib/fbtrace/test/instrumented_port.c`
- Create: `packages/trace/package.json` (`@flowbook/trace`, private, MIT, type module, deps `@flowbook/core`, `@flowbook/resolver`, build `tsc -b`), `packages/trace/tsconfig.json` (same shape as resolver's, references core and resolver), `packages/trace/src/index.ts`
- Create: `packages/trace/src/clib.test.ts`
- Modify: `tsconfig.json` (add `packages/trace` reference), root `package.json` `build` script (build trace after resolver, before cli)

**Interfaces:**

- Produces (C, `fbtrace.h`):
  ```c
  #define FBTRACE_CALLS  1u
  #define FBTRACE_EVENTS 2u
  #define FBTRACE_MARKS  4u
  #define FBTRACE_ALL    7u
  #define FBTRACE_ISR    ((uintptr_t)-1)
  #define FBTRACE_MAX_FRAME 96
  struct fbtrace_port {
    uint64_t (*timestamp)(void);
    uint32_t clock_hz;
    uintptr_t (*context)(void);                  /* task handle, or FBTRACE_ISR */
    const char *(*context_name)(uintptr_t);      /* optional, may be NULL */
    uint32_t (*lock)(void);                      /* optional: mask IRQs, return state */
    void (*unlock)(uint32_t);
  };
  struct fbtrace_desc { const char *list; const char *file; const char *func; };
  struct fbtrace_ring { uint32_t magic, version, size, head, tail, dropped, reserved[2]; uint8_t data[]; };
  extern const char fbtrace_build_id[];          /* defined by the user's build */
  int fbtrace_init(void *mem, uint32_t mem_bytes, const struct fbtrace_port *port); /* 0 or -1 */
  void fbtrace_enable(uint32_t mask);            /* default after init: FBTRACE_ALL */
  void fbtrace_header(void);                     /* (re-)emit the header record */
  void fbtrace_event_(const struct fbtrace_desc *d, unsigned n, uint32_t a0, uint32_t a1, uint32_t a2, uint32_t a3);
  void fbtrace_mark_(const struct fbtrace_desc *d);
  uint32_t fbtrace_ring_read(struct fbtrace_ring *r, uint8_t *out, uint32_t max); /* reader side */
  /* FB_EVENT(name, args...) with 0–4 args; FB_MARK(name). Both compile to nothing under FBTRACE_DISABLE. */
  ```
  `FB_EVENT(ar_open, handle, status)` creates `static const struct fbtrace_desc` in section `.fbtrace_desc` (`__attribute__((section(".fbtrace_desc"), used))`) with `list = "ar_open, handle, status"` (`#__VA_ARGS__`), `file = __FILE__` and `func = __func__`. It then calls `fbtrace_event_` with the argument count. `fbtrace_init` uses the largest power of two ≤ `mem_bytes - 32` as `size`, writes the ring header, measures `cost_ticks` (the mean of 32 frame encodings into a scratch buffer, timed with the port's timestamp) and emits the header record. The library also defines `__cyg_profile_func_enter/exit(void *fn, void *site)`, which emit `enter`/`exit` when `FBTRACE_CALLS` is enabled.
- Produces (TS): `packages/trace/src/clib.test.ts` exports nothing. It compiles and runs the C tests with `gcc -std=c99 -Wall -Wextra -Werror`.

Behaviour the tests pin:

- Writing a frame: take the port lock (if set), build the frame in a local `FBTRACE_MAX_FRAME` buffer, and check free space `size - (head - tail)`. If a drop is pending, write a `drop` frame first. If the frame (plus the pending drop) doesn't fit, increment `dropped` and the pending count and return. Otherwise copy with wrap, then do `__atomic_store_n(&head, ..., __ATOMIC_RELEASE)`. `tail` is read with acquire.
- A library-wide `busy` flag, set inside the lock, makes nested calls (a port hook that is itself instrumented) return immediately.
- Context table: 32 entries with a last-hit cache. A new handle emits a `ctx` frame. When the table is full, the id is 255; `FBTRACE_ISR` maps to 254 and emits no `ctx` frame.

- [ ] **Step 1: Write the failing C tests** in `clib/fbtrace/test/test_fbtrace.c`. The file has a tiny assert macro, a ring in a static buffer, a fake clock that returns 1000, 1001, …, a context returning a settable handle, and a reader that pulls the bytes with `fbtrace_ring_read`, splits at `0x00`, COBS-decodes and parses varints. Tests (each prints `ok <name>`, and `main` returns non-zero on any failure):
  - `header_first`: after init, the first frame is kind 1 with version 1, addr_bytes `sizeof(void*)`, clock_hz 1000000, and build_id equal to the test's `fbtrace_build_id` (`"test-build-1"`).
  - `enter_exit`: calling `__cyg_profile_func_enter((void*)0x1234, 0)` then `exit` gives a `ctx` frame (ctx 0) followed by kind 2 and kind 3 with addr 0x1234 and increasing `t`.
  - `event_args`: `FB_EVENT(ev_test, 7u, 0xFFFFFFFFu)` gives kind 4 with nargs 2, args `[7, 4294967295]`, and `desc` equal to the descriptor's address. Its `list` is `"ev_test, 7u, 0xFFFFFFFFu"` and `func` is `"test_event_args"`.
  - `event_zero_args`: `FB_EVENT(ev_none)` gives nargs 0.
  - `drop_then_recover`: with a 64-byte data ring, emit frames until the ring is full, check that `dropped > 0`, drain the ring, emit one more event, and check that the next frames are a `drop` (count == dropped) and then the event.
  - `wrap_buffer_end`: a 128-byte ring and 200 events read in between cause wrap-around, and every event decodes with args intact.
  - `wrap_counter`: start with `head = tail = 0xFFFFFF00` (set after init), write 20 events, and check they all decode.
  - `ctx_table_full`: 33 distinct handles give ids 0–31 and then 255; `FBTRACE_ISR` gives 254 and no `ctx` frame.
  - `enable_mask`: `fbtrace_enable(FBTRACE_EVENTS)` makes enter/exit emit nothing while events still do.
  - `recursion_guard`: `instrumented_port.c` provides a timestamp hook compiled with `-finstrument-functions`, so it calls `__cyg_profile_func_enter` itself. An instrumented call completes, and exactly one enter frame is recorded.
  - `disabled_macros`: a translation unit compiled with `-DFBTRACE_DISABLE` uses `FB_EVENT(x, 1u)` and `FB_MARK(y)`, compiles, and emits nothing.
- [ ] **Step 2: Write `packages/trace/src/clib.test.ts`.** It compiles `clib/fbtrace/fbtrace.c` (without instrumentation), `test/test_fbtrace.c` and `test/instrumented_port.c` (the latter with `-finstrument-functions`) into a temp dir with `gcc -std=c99 -Wall -Wextra -Werror -I clib/fbtrace`, runs the binary, and expects exit 0 and stdout to contain `ok <name>` for all 11 names. If `gcc` is missing, the test fails with `gcc not found` (CI has gcc).
- [ ] **Step 3: Run it to verify it fails.** Run: `pnpm vitest run packages/trace/src/clib.test.ts`. Expected: FAIL (compile error, no `fbtrace.c`).
- [ ] **Step 4: Implement `fbtrace.h` and `fbtrace.c`** per the Interfaces block and the format section. Argument counting uses the standard `FB__NARGS(...)` macro trick (0–4). Write `FORMAT.md`.
- [ ] **Step 5: Run the test to verify it passes.** Run: `pnpm vitest run packages/trace/src/clib.test.ts`. Expected: PASS, 11 `ok` lines.
- [ ] **Step 6: Commit** (coordinator: run `pnpm install` first for the new workspace package): `git add clib packages/trace tsconfig.json package.json pnpm-lock.yaml && git commit -m "Add fbtrace C library and capture format v1"`

### Task 2: `fbtrace-drain` Linux program

**Files:**

- Create: `clib/fbtrace/fbtrace-drain.c`, `clib/fbtrace/test/producer.c`
- Create: `packages/trace/src/drain.test.ts`

**Interfaces:**

- Consumes: `struct fbtrace_ring`, `fbtrace_ring_read` (Task 1; the drain compiles `fbtrace.c` with `-DFBTRACE_READER_ONLY`, which leaves out the producer side and the hooks).
- Produces: the command line
  `fbtrace-drain --mem <path> [--offset <hex>] --size <bytes> --out <capture> [--control <fifo>] [--sync-ms <n>=1000] [--poll-us <n>=200]`.
  It maps `<path>` (`/dev/mem` with `O_SYNC`, or any file) at `offset`, checks the magic, and loops: read `tail..head`, append to the output, sleep `poll-us`. It remembers the newest `header` frame (it only decodes the first payload byte of each frame). Every `sync-ms` it writes a `hostmark` with `CLOCK_REALTIME` ns and text `sync`. Control lines on the FIFO: `mark <text>` writes a `hostmark`; `cut <path>` flushes, closes and opens `<path>`, then writes the cached header frame first; `stop` does a final drain and exits 0. SIGTERM/SIGINT behave like `stop`. A bad magic gives exit 2 with `error: no fbtrace ring at <path>+<offset>`.

- [ ] **Step 1: Write `clib/fbtrace/test/producer.c`.** It mmaps a file (argv[1], 64 KiB) as the ring, inits fbtrace with a pthread-free port, and emits `argv[2]` events `FB_EVENT(p_ev, i)`, sleeping 1 ms every 100 events.
- [ ] **Step 2: Write the failing test `drain.test.ts`.** It builds the drain and producer with gcc and creates the ring file (the producer inits it; the drain is started after the producer writes the magic, polling for the file's magic). Then:
  - `drains every event across a cut`: start the drain with `--control fifo --out a.cap --sync-ms 50`, run the producer for 2000 events, send `mark half` and then `cut b.cap` once the producer is past 1000 (the producer prints `1000` to stdout), wait for it to exit, and send `stop`. Assert: `a.cap` plus `b.cap` frames contain exactly 2000 kind-4 frames with args 0..1999 in order; `b.cap` starts with a kind-1 frame; at least one hostmark `sync` and exactly one hostmark `half` appear; the drain exits 0.
  - `rejects a file without a ring`: a 4 KiB zero file gives exit 2 and stderr containing `no fbtrace ring`.
  - The test parses frames with a 15-line helper in the test file (COBS plus varint). Task 4's parser replaces it later; don't import from Task 4.
- [ ] **Step 3: Run it to verify it fails.** Run: `pnpm vitest run packages/trace/src/drain.test.ts`. Expected: FAIL (no `fbtrace-drain.c`).
- [ ] **Step 4: Implement `fbtrace-drain.c`** (POSIX, `-std=c99 -D_POSIX_C_SOURCE=200809L`), plus the `FBTRACE_READER_ONLY` guard in `fbtrace.c`.
- [ ] **Step 5: Run it to verify it passes.** Same command. Expected: PASS.
- [ ] **Step 6: Commit:** `git add clib packages/trace/src/drain.test.ts && git commit -m "Add fbtrace-drain for shared-memory capture"`

### Task 3: ELF reader

**Files:**

- Create: `packages/trace/src/elf.ts`, `packages/trace/src/elf.test.ts`, `packages/trace/src/testing/elf-builder.ts` (test helper that writes minimal ELF32/ELF64 LE files with `.symtab`, `.strtab`, a data section and a given `e_machine`)

**Interfaces:**

- Produces:

  ```ts
  export interface ElfFunction {
    name: string;
    addr: number;
    size: number;
    isStatic: boolean;
    fileBase?: string;
  }
  export interface Elf {
    addrBytes: 4 | 8;
    machine: number;
    /** Function containing addr (Thumb bit masked when machine === 40), or undefined. */
    functionAt(addr: number): ElfFunction | undefined;
    /** Bytes at a virtual address from the section containing it, or undefined. */
    read(addr: number, length: number): Uint8Array | undefined;
    readCString(addr: number, max?: number): string | undefined;
    readPointer(addr: number): number | undefined;
    /** Value of a symbol by name (first match), or undefined. */
    symbolAddr(name: string): number | undefined;
  }
  export function parseElf(bytes: Uint8Array): Elf; // throws Error with the messages below
  ```

  `fileBase` is the basename from the nearest preceding `STT_FILE` symbol, for local (`STB_LOCAL`) functions. Addresses are JS numbers (64-bit values above 2⁵³ throw `error: address out of range`). Errors: `error: not an ELF file`, `error: big-endian ELF not supported`, `error: ELF has no symbol table`.

- [ ] **Step 1: Write the failing tests** in `elf.test.ts`:
  - `reads functions from a gcc-built object`: compile `int g(void){return 1;} static int s(void){return 2;} int main(void){return g()+s();}` in `a.c` with `gcc -O0 -g0` into a temp executable. `functionAt(symbolAddr('g')!)` has name `g` and `isStatic` false; `functionAt` at the address of `s` + 1 has name `s`, `isStatic` true, `fileBase` `a.c`.
  - `masks the Thumb bit on ARM`: a builder ELF32 with machine 40 and function `f` at `0x1001`, size 8. `functionAt(0x1000)` and `functionAt(0x1001)` both give `f`.
  - `reads strings and pointers`: builder data section at `0x2000` with a 4-byte pointer to `0x2010` and `"hello\0"` at `0x2010`. `readCString(readPointer(0x2000)!)` is `hello`.
  - `rejects big-endian`: builder with `EI_DATA = 2` throws `big-endian ELF not supported`.
  - `rejects non-ELF`: `Uint8Array.of(1, 2, 3)` throws `not an ELF file`.
- [ ] **Step 2: Run it to verify it fails.** Run: `pnpm vitest run packages/trace/src/elf.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement `parseElf`** in `elf.ts`, using a sorted function array and binary search for `functionAt`. Also implement `elf-builder.ts`.
- [ ] **Step 4: Run it to verify it passes.** Expected: PASS.
- [ ] **Step 5: Commit:** `git add packages/trace/src && git commit -m "Add ELF reader for trace decode"`

### Task 4: Capture parser

**Files:**

- Create: `packages/trace/src/capture.ts`, `packages/trace/src/capture.test.ts`, `packages/trace/src/testing/encode.ts` (test-only encoder: COBS, varints, one function per kind)

**Interfaces:**

- Produces:

  ```ts
  export type CaptureRecord =
    | {
        kind: 'header';
        version: number;
        addrBytes: number;
        clockHz: number;
        costTicks: number;
        t0: bigint;
        buildId: string;
      }
    | { kind: 'enter' | 'exit'; ctx: number; t: bigint; addr: number }
    | { kind: 'event'; ctx: number; t: bigint; desc: number; args: number[] }
    | { kind: 'mark'; ctx: number; t: bigint; desc: number }
    | { kind: 'ctx'; ctx: number; handle: bigint; name: string }
    | { kind: 'drop'; t: bigint; count: number }
    | { kind: 'hostmark'; hostNs: bigint; text: string };
  export interface ParsedCapture {
    records: CaptureRecord[];
    corrupt: number;
    ringDropped?: number;
  }
  export function parseCapture(bytes: Uint8Array): ParsedCapture;
  ```

  If the first 4 bytes are `46 42 54 52`, the input is a ring dump: read `size`, `head`, `tail`, `dropped` from the ring header, take the stream bytes `tail..head` (wrapping), and set `ringDropped`. If `head - tail > size`, treat the dump as corrupt from the start, scan from the first `0x00` after `head - size`, and count one corrupt frame. Otherwise the input is a stream. A frame that fails COBS, has an unknown kind, or runs out of bytes mid-field counts in `corrupt` and is skipped. Trailing bytes without a `0x00` count as one corrupt frame.

- [ ] **Step 1: Write the failing tests** using `testing/encode.ts`:
  - `round-trips every kind`: one of each kind (event with 4 args including `0xFFFFFFFF`, header `t0 = 2n**40n`) parses to equal records, with `corrupt` 0.
  - `skips corrupt frames and resyncs`: valid, garbage `[0x05, 0x01, 0x00]`, valid parses to 2 records and `corrupt` 1.
  - `counts a truncated tail`: a valid frame plus the first 3 bytes of another gives 1 record and `corrupt` 1.
  - `unwraps a ring dump`: a 64-byte-data ring with head 0x100000010 mod 2³² and tail 16 bytes before it, with frames split across the end of `data`, parses in order, and `ringDropped` equals the header field.
- [ ] **Step 2: Run it to verify it fails.** Run: `pnpm vitest run packages/trace/src/capture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `parseCapture`.**
- [ ] **Step 4: Run it to verify it passes.** Expected: PASS.
- [ ] **Step 5: Commit:** `git add packages/trace/src && git commit -m "Add capture parser"`

### Task 5: `instance` record in `config.jsonl`

**Files:**

- Modify: `packages/core/src/schema.ts:95-105`, `packages/core/src/parse.ts:35` (the `Config` interface) and `:113-116`, `skill/flowbook/references/schema.md` (the `config.jsonl` section)
- Test: `packages/core/src/core.test.ts`

**Interfaces:**

- Produces:
  ```ts
  export type InstanceRecord = z.infer<typeof InstanceRecord>; // exported from @flowbook/core
  export const InstanceRecord = z
    .object({
      kind: z.literal('instance'),
      event: z.string().min(1).describe('FB_EVENT name, e.g. "ar_open"'),
      arg: z
        .string()
        .min(1)
        .describe('Argument expression as written in the FB_EVENT call, e.g. "handle"'),
    })
    .strict();
  // ConfigFileRecord gains InstanceRecord; Config gains `instances: InstanceRecord[]`
  ```
- [ ] **Step 1: Write the failing test** in `core.test.ts`: `parseConfig('{"kind":"config","version":1}\n{"kind":"instance","event":"ar_open","arg":"handle"}', 'c')` gives `instances` equal to `[{kind:'instance',event:'ar_open',arg:'handle'}]` with no diagnostics; an extra field `x` gives one diagnostic.
- [ ] **Step 2: Run it to verify it fails.** Run: `pnpm --filter @flowbook/core build; pnpm vitest run packages/core`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Add the record, extend the `Config` interface and `parseConfig`, and document it in `schema.md` with one example line and the sentence: "Names which argument of an `FB_EVENT` carries the instance id (a connection, session or channel); `flowbook trace decode` adds `instance` to those events."
- [ ] **Step 4: Rebuild core and run the tests.** Run: `pnpm --filter @flowbook/core build && pnpm vitest run packages/core`. Expected: PASS, and `schema/flowbook.schema.json` regenerated with `instance`.
- [ ] **Step 5: Commit:** `git add packages/core skill schema && git commit -m "Add instance record to config"`

### Task 6: Fingerprints ignore `FB_*` trace statements

**Files:**

- Modify: `packages/resolver/src/symbols.ts:146-163` (`fingerprint`)
- Test: `packages/resolver/src/resolver.test.ts`

**Interfaces:**

- Produces: `fingerprint(node)` also cuts every `expression_statement` whose expression is a `call_expression` with an `identifier` function matching `/^FB_[A-Z0-9_]+$/`, in addition to comments. Plan ruling: a fixed `FB_` prefix, not configurable.

- [ ] **Step 1: Write the failing test**: the fingerprint of `void f(int a){ g(a); }` equals the fingerprint of `void f(int a){ FB_EVENT(f_in, a); g(a); FB_MARK(done); }`, and differs from that of `void f(int a){ fb_event(a); g(a); }` (lowercase is a real call).
- [ ] **Step 2: Run it to verify it fails.** Run: `pnpm vitest run packages/resolver/src/resolver.test.ts`. Expected: FAIL on the first assertion.
- [ ] **Step 3: Implement the cut** in the `walk` of `fingerprint`.
- [ ] **Step 4: Run the resolver tests and the strict fixture check.** Run: `pnpm --filter @flowbook/resolver build && pnpm vitest run packages/resolver && pnpm build && pnpm flowbook check --strict --root fixtures/cpp-sample`. Expected: PASS, and the check reports 0 stale (the fixture has no `FB_` calls, so no fingerprint changes).
- [ ] **Step 5: Commit:** `git add packages/resolver && git commit -m "Ignore FB_ trace statements in fingerprints"`

### Task 7: Decode

**Files:**

- Create: `packages/trace/src/decode.ts`, `packages/trace/src/anchors.ts`, `packages/trace/src/decode.test.ts`
- Modify: `packages/trace/src/index.ts` (export `parseElf`, `parseCapture`, `decode`, `functionAnchors`, and their types)

**Interfaces:**

- Consumes: `parseElf`/`Elf` (Task 3), `parseCapture`/`CaptureRecord` (Task 4), `Config.instances` (Task 5), and `Resolver.listSymbols(path, text)` from `@flowbook/resolver`.
- Produces:

  ```ts
  export interface FnAnchor {
    file: string;
    symbol: string;
  }
  export type AnchorResult =
    | { status: 'ok'; anchor: FnAnchor }
    | { status: 'ambiguous'; files: string[] }
    | { status: 'missing' };
  /** Index of compiled sources: name → definitions, built once. `files` are root-relative. */
  export function functionAnchors(
    resolver: Resolver,
    root: string,
    files: string[],
  ): (fn: ElfFunction) => AnchorResult;
  /** Root-relative compiled files from compile_commands.json (entries outside root dropped), or undefined if absent. */
  export function compiledFiles(root: string, compileCommandsPath?: string): string[] | undefined;

  export interface TraceEvent {
    kind: 'enter' | 'exit' | 'event' | 'mark' | 'drop' | 'hostmark';
    us?: number; // device µs since the first header's t0, 3 decimals
    ctx?: string; // name from ctx record, "isr", "other", or "ctx<n>"
    depth?: number; // enter/exit: call depth in that ctx after enter / before exit, ≥ 0
    fn?: string;
    anchor?: FnAnchor; // absent when unresolved
    event?: string; // event/mark name (first item of desc.list)
    args?: Record<string, number>; // event: arg expression → value
    instance?: number;
    count?: number; // drop
    hostNs?: string; // hostmark (bigint as decimal string)
    text?: string;
  }
  export interface DecodeSummary {
    buildId: string;
    clockHz: number;
    costTicks: number;
    durationUs: number;
    records: Record<string, number>;
    contexts: { name: string; records: number }[];
    drops: number;
    corrupt: number;
    unmatchedExits: number;
    openAtEnd: number;
    unresolved: string[];
    ambiguous: string[]; // function names, sorted, unique
  }
  export interface DecodeInput {
    capture: Uint8Array;
    elf: Uint8Array;
    anchorOf: (fn: ElfFunction) => AnchorResult;
    instances: InstanceRecord[];
  }
  export function decode(input: DecodeInput): { events: TraceEvent[]; summary: DecodeSummary }; // throws Error('build id mismatch: capture <a>, ELF <b>') or Error('capture has no header')
  ```

  Rules: the ELF build id is `readCString(symbolAddr('fbtrace_build_id'))`; a missing symbol throws `ELF has no fbtrace_build_id symbol`. Every header in the capture must match. `anchorOf` filters candidates by `fileBase` for static functions. Depth: a per-ctx stack; an exit that doesn't match the top pops down to its match if one is on the stack, otherwise counts `unmatchedExits` and leaves depth unchanged. `drops` = sum of `drop` counts (plus `ringDropped` minus that sum, when positive). Descriptor `list` is split on top-level commas (outside parentheses). The first item is the event name and the rest are the arg names, in order.

- [ ] **Step 1: Write the failing tests** in `decode.test.ts`. They use a builder ELF (Task 3 helper: functions `a` at 0x1000 and `b` at 0x1100, a descriptor at 0x3000 whose `list` is `"ar_open, handle, st"`, `file` `src/x.c`, `func` `a`, and `fbtrace_build_id` → `"B1"`), captures from `testing/encode.ts`, and a stub `anchorOf` mapping `a` → `{file:'src/x.c',symbol:'a'}` and `b` → missing.
  - `decodes calls, events and contexts`: ctx 0 `"main"`, enter a, event (args 5, 0), enter b, exit b, exit a. Events: depths 1, 2, 2, 1; the event has `event: 'ar_open'`, `args: {handle:5, st:0}`; `ctx: 'main'`; summary `unresolved` is `['b']`.
  - `adds instance from config`: with `instances: [{kind:'instance',event:'ar_open',arg:'handle'}]`, the event has `instance: 5`.
  - `rejects a mismatched ELF`: capture build id `"B2"` throws `build id mismatch: capture B2, ELF B1`.
  - `survives drops`: enter a, drop(3), exit b, exit a gives `unmatchedExits` 1, `drops` 3, no negative depth, and `openAtEnd` 0.
  - `converts time`: header clock 1000000, t0 1000; enter at t=1500 gives `us: 500`.
  - `functionAnchors`: with the fixture-like temp root (two files both defining `static int helper`, and one defining `int g`), `g` resolves ok; `helper` with `fileBase` `one.c` resolves to `one.c`; `helper` without `fileBase` is ambiguous.
  - `compiledFiles`: a `compile_commands.json` with one entry inside root (`"file": "src/x.c"`, `"directory": root`) and one outside gives `['src/x.c']`.
- [ ] **Step 2: Run it to verify it fails.** Run: `pnpm vitest run packages/trace/src/decode.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `decode.ts` and `anchors.ts`.**
- [ ] **Step 4: Run it to verify it passes.** Run: `pnpm --filter @flowbook/trace build && pnpm vitest run packages/trace`. Expected: PASS.
- [ ] **Step 5: Commit:** `git add packages/trace && git commit -m "Decode captures into anchored events"`

### Task 8: `flowbook trace decode` CLI command

**Files:**

- Modify: `packages/cli/src/main.ts` (help text, options `elf`, `out`, `compile-commands`, and a `trace` command dispatching sub-command `decode`), `packages/cli/src/commands.ts` (add `traceDecode`), `packages/cli/package.json` (dependency `@flowbook/trace`)
- Test: `packages/cli/src/cli.test.ts`

**Interfaces:**

- Consumes: `decode`, `functionAnchors`, `compiledFiles` (Task 7); `readWorkspace(root).config.instances`.
- Produces: `export function traceDecode(ctx: Context, capture: string, opts: { elf?: string; out?: string; json?: boolean; strict?: boolean; compileCommands?: string }): number`.
  Help line: `flowbook trace decode <capture> --elf <file> [--out <events.jsonl>] [--json] [--strict]`.
  Behaviour: a missing `--elf` gives exit 1 with `error: --elf is required`. `compile_commands.json` is looked up at `--compile-commands`, then `<root>/compile_commands.json`, then `<root>/build/compile_commands.json`. If none is found, it warns on stderr `warning: no compile_commands.json; resolving against all source files` and uses `listSourceFiles(root)`. Events are written as JSONL to `--out` when given. The summary goes to stdout: with `--json`, one JSON object; otherwise lines:

  ```
  build B1, 1000000 Hz, 12 ticks/record, 0.500 ms
  records: enter 2, exit 2, event 1
  contexts: main 5
  drops 0, corrupt 0, unmatched exits 0, open at end 0
  unresolved: b
  ```

  (the `unresolved:`/`ambiguous:` lines appear only when non-empty). Exit codes: 0; 1 on a thrown decode error (message as `error: <msg>`) or, with `--strict`, when unresolved/ambiguous/drops/corrupt is non-zero.

- [ ] **Step 1: Write the failing tests** in `cli.test.ts` (`describe('trace decode')`). Write a builder ELF and an encoded capture into the temp root (reusing the Task 3/4 test helpers via a relative import from `packages/trace/src/testing`):
  - text summary lines as above;
  - `--out` writes one JSON object per event line;
  - `--strict` with an unresolved function returns 1;
  - a mismatched build id returns 1 and stderr contains `build id mismatch`;
  - a missing `--elf` returns 1.
- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm vitest run packages/cli`. Expected: FAIL.
- [ ] **Step 3: Implement `traceDecode` and the dispatch.**
- [ ] **Step 4: Build and run.** Run: `pnpm build && pnpm vitest run packages/cli && pnpm flowbook trace --help`. Expected: PASS, and the help shows the new line.
- [ ] **Step 5: Commit** (coordinator runs `pnpm install` for the new dependency): `git add packages/cli pnpm-lock.yaml && git commit -m "Add flowbook trace decode"`

### Task 9: Synthetic fixture and end-to-end tests

**Files:**

- Create: `fixtures/trace-sample/README.md`, `fixtures/trace-sample/build.sh`, `fixtures/trace-sample/src/port.c` (port hooks, not instrumented), `src/main.c`, `src/app/app.c`, `src/stack/mbox.c`, `src/stack/sm.c`, `src/stack/stack.c`, `src/stack/stack.h`
- Create: `fixtures/trace-sample/.flowbook/config.jsonl` (`config` plus `{"kind":"instance","event":"req_post","arg":"id"}`), `fixtures/trace-sample/expected-summary.json`
- Create: `packages/trace/src/e2e.test.ts`
- Modify: `.github/workflows/ci.yml` (add `pnpm flowbook check --strict --root fixtures/trace-sample` after the cpp-sample check), `.gitignore` (`fixtures/trace-sample/build/`)

**Interfaces:**

- Consumes: the library (Task 1), the drain (Task 2), `pnpm flowbook trace decode` (Task 8).
- Produces: `build.sh <outdir>` builds `<outdir>/trace-sample` with `gcc -std=c99 -O1 -pthread`. `src/app` and `src/stack` are compiled with `-finstrument-functions`; `port.c` and `fbtrace.c` are not. It generates `<outdir>/build_id.c` defining `fbtrace_build_id` as `"trace-sample-"` plus the first 12 hex digits of the sha1 of the sources, and writes `fixtures/trace-sample/compile_commands.json` (gitignored, regenerated) listing the instrumented files. It also builds `<outdir>/fbtrace-drain`. `trace-sample <ring-file> [ring-bytes=1048576]` mmaps the ring file. Task `app` posts 50 requests `FB_EVENT(req_post, id, kind)` to the mailbox. Task `stack` fetches them, steps the state machine IDLE → CONNECTING → CONNECTED → IDLE per request (`FB_EVENT(sm_set, from, to)`), and calls the callback the app registered (`app_on_done`). `FB_MARK(startup_done)` comes after both tasks start. The program exits after the 50th callback. Function call counts are deterministic.

- [ ] **Step 1: Write the fixture program and `build.sh`.** Run `fixtures/trace-sample/build.sh /tmp/ts && /tmp/ts/trace-sample /tmp/ts/ring` and confirm exit 0.
- [ ] **Step 2: Write the failing `e2e.test.ts`:**
  - `memory-dump path`: build into a temp dir, run the program on a fresh ring file, run `flowbook trace decode <ring> --elf <bin> --root fixtures/trace-sample --json --strict` (via `node packages/cli/dist/flowbook.js`), and expect exit 0. In the summary JSON: `drops` 0, `corrupt` 0, `unresolved` `[]`, `ambiguous` `[]`, and contexts include `app` and `stack`. The per-function enter counts computed from `--out` events equal `expected-summary.json.calls`, which the implementer fills in from a run and checks by hand against the program (e.g. `sm_step: 150`, `app_on_done: 50`). Every `req_post` event has `instance` equal to `args.id`.
  - `shared-memory path`: start the built `fbtrace-drain` on the ring file (`--out live.cap --control fifo`), run the program, send `stop`, and decode `live.cap`. Assert the same counts and zero drops.
  - `small ring drops are reported`: run with ring bytes `4096` without a reader. The summary has `drops > 0` and `unmatchedExits >= 0`, the plain decode exits 0, and `--strict` exits 1.
- [ ] **Step 3: Run it to verify it fails, then fill in `expected-summary.json`** from a verified run. Run: `pnpm build && pnpm vitest run packages/trace/src/e2e.test.ts`. Expected: FAIL first, then PASS.
- [ ] **Step 4: Check the fixture.** Run: `pnpm flowbook check --strict --root fixtures/trace-sample`. Expected: `0 flows, 0 nodes: 0 errors, 0 warnings …` (exit 0).
- [ ] **Step 5: Commit:** `git add fixtures/trace-sample packages/trace/src/e2e.test.ts .github/workflows/ci.yml .gitignore && git commit -m "Add trace-sample fixture and end-to-end trace tests"`

### Task 10: Porting guide, skill and repo docs

**Files:**

- Create: `clib/fbtrace/README.md`
- Modify: `skill/flowbook/SKILL.md` (a short "Traces" section), `CLAUDE.md` (layout rows for `clib/fbtrace`, `packages/trace`, `fixtures/trace-sample`; commands `pnpm flowbook trace decode …`; build order core → resolver → trace → cli → webview → extension), `docs/tracker.md` (design 3 / P1 section: rulings below, current state), `docs/roadmap.md` (P1 status)

**Interfaces:** none (docs).

`clib/fbtrace/README.md` must cover, each with a code snippet:

1. Adding the two files to a build, and instrumenting only the stack's files (`-finstrument-functions` per file; hooks and port in uninstrumented files).
2. The linker-script line for `.fbtrace_desc`, for GNU ld (`KEEP(*(.fbtrace_desc))` in a read-only output section) and for TI's linker (`.fbtrace_desc : {} > <ROM/RAM region>` in the `SECTIONS` block of the `.cmd` file).
3. Defining `fbtrace_build_id` from the build (a generated C file).
4. A FreeRTOS port example: `xTaskGetCurrentTaskHandle`, `xPortIsInsideInterrupt()` (or the port's equivalent) → `FBTRACE_ISR`, `pcTaskGetName`, a free-running timer for `timestamp`, and IRQ mask/restore for `lock`/`unlock`.
5. Shared memory with a Linux core: reserving the region in the device tree (`reserved-memory` with `no-map`), making it non-cacheable or write-through on the real-time core (MPU region), running `fbtrace-drain --mem /dev/mem --offset … --size …`, and the harness commands `mark`/`cut`. Trace data must leave the board on an interface the test does not use.
6. Memory dump: dump the ring's address range (32-byte header + data) to a file with a debugger script after each test; `flowbook trace decode` reads ring dumps directly.
7. UART: a low-priority task looping on `fbtrace_ring_read` and writing to the UART; the PC side saves raw bytes.
8. `FB_EVENT` rules: 0–4 integer arguments, simple expressions (no top-level commas), name is an identifier; and `instance` records.
9. Time alignment: put one `FB_EVENT` in the stack's frame-send path carrying a frame identifier (P4 matches it against the network capture); the drain's `sync` hostmarks give coarse alignment.

- [ ] **Step 1: Write the docs.**
- [ ] **Step 2: Run the full CI sequence.** Run: `pnpm install --frozen-lockfile && pnpm build && pnpm typecheck && pnpm lint && pnpm exec prettier --check . && pnpm test && pnpm flowbook check --strict --root fixtures/cpp-sample && pnpm flowbook check --strict --root fixtures/trace-sample && pnpm --filter flowbook package`. Expected: all pass.
- [ ] **Step 3: Commit:** `git add -A clib skill CLAUDE.md docs && git commit -m "Document fbtrace porting and trace decode"`

## Plan rulings (coordinator)

1. Timestamps are absolute varints, not deltas, so the drain can cut files at any frame without decoding. Cost: about 3–5 more bytes per record.
2. The trace-macro prefix `FB_` is fixed, not configurable. Cost: a project with its own trace macro names can't reuse them for fingerprint stripping.
3. Decode resolves only against files in `compile_commands.json`, with a fallback to all sources plus a warning. Functions defined in headers (static inline) come out unresolved. Cost: some noise in `unresolved` for header-heavy code.
4. The `.fbtrace_desc` section is loaded (read-only), not `NOLOAD`. Cost: a few bytes of flash or RAM per trace point.

## Hardware check (with the user, after Task 10; not an agent task)

On the user's board: add `fbtrace` to the stack build with full instrumentation of the stack's files, run the drain on the Linux core, and run one conformance test with and without tracing. Then compare verdicts, check `drops 0`, note `ticks/record`, decode with `--strict`, and review `unresolved`. Record the findings (numbers only, nothing from the stack) in `docs/tracker.md`.
