# fbtrace

A tiny trace recorder for [Flowbook](../..). It writes call enters/exits, events and marks into a
single-producer ring in memory, in the capture format described in [FORMAT.md](FORMAT.md).
`flowbook trace decode` turns a capture into anchored events. Two source files, no dependencies
beyond `<stdint.h>`: `fbtrace.h` and `fbtrace.c`. The working example is
[fixtures/trace-sample](../../fixtures/trace-sample).

## Constraints

- **Port hooks stay uninstrumented.** `timestamp`, `context`, `context_name`, `lock` and `unlock`
  must live in files built without `-finstrument-functions` (or carry
  `__attribute__((no_instrument_function))`). An instrumented `timestamp`/`context`/`context_name`
  re-enters the library; that re-entry is skipped and shows up as drops (with a non-recursive mutex
  as `lock` it deadlocks instead). Instrumented `lock`/`unlock` would recurse, so `fbtrace_init`
  detects them and returns -2.
- **The lock serializes producers.** Every record takes `lock`, then an internal busy flag (a
  recursion guard), writes, releases the flag and calls `unlock`. On a single-core RTOS, `lock`
  masks interrupts: an ISR that fires meanwhile stays pending, runs inside `unlock` and is recorded
  normally. Interrupts above the mask (above `configMAX_SYSCALL_INTERRUPT_PRIORITY` on FreeRTOS, or
  an FIQ) still preempt the library: keep their code uninstrumented, or their records show up as
  drops. Between threads (the Linux fixture), `lock` is a mutex. Without `lock`/`unlock`, a record
  that arrives while another is being written is skipped and counted as a drop. Producers on
  several cores sharing one ring need a lock that works across cores; v1 has no per-core rings.
- **Init first.** Call `fbtrace_init` before other contexts trace. It returns 0; -1 for bad
  arguments, too little or misaligned memory, or when another `fbtrace_init` is running; -2 when
  `lock`/`unlock` are instrumented (tracing stays off).
- **Non-PIE ELF.** `flowbook trace decode` maps recorded addresses to the ELF, so the firmware must
  be linked at fixed addresses. Linux test programs need `-no-pie`. The decoder warns about an
  `ET_DYN` (PIE) ELF, and `--strict` fails on it.
- **Memory.** `fbtrace_init` needs at least `32 + 2 * FBTRACE_MAX_FRAME` bytes, and the data area
  (rounded down to a power of two) must hold two maximum frames, so the smallest ring is 32 + 256
  bytes. For the memory-dump transport, size the ring to hold a whole test.
- **No exclusive accesses (`FBTRACE_NO_ATOMICS`).** The ring itself (in shared memory) is only ever
  read and written with plain loads and stores plus barriers, in every build. By default the
  library's own busy flag and skip counter, which live in its `.bss` with the rest of your data,
  use `__atomic` exchange/add (LDREX/STREX on ARMv7). If that `.bss` sits in memory where exclusives
  do not work (no global monitor, for example some uncached regions on a Cortex-R5) and trace
  calls hang, build `fbtrace.c` with `-DFBTRACE_NO_ATOMICS`: those become plain volatile accesses,
  which is valid when `lock` masks interrupts on one core.
- **Compilers.** Checked with GCC and Clang on Linux, and with TI Arm Clang 5.1 for Cortex-R5
  (`-mcpu=cortex-r5`, ARM and Thumb, with `-finstrument-functions`). On that target the default
  build has LDREX/STREX only on the library's own `.bss` state; the `FBTRACE_NO_ATOMICS` build has
  none.

## 1. Add it to the build

Add `fbtrace.c` to the build and put this directory on the include path. Instrument only the stack's
files; keep `fbtrace.c`, the port and the build-id file uninstrumented.

```make
CFLAGS_FBTRACE = -I$(FBTRACE_DIR)
SRCS += $(FBTRACE_DIR)/fbtrace.c port_fbtrace.c build_id.c

# only the stack under test is instrumented
$(STACK_OBJS): CFLAGS += -finstrument-functions
```

`-finstrument-functions` makes the compiler call `__cyg_profile_func_enter/exit` (provided by
`fbtrace.c`) around every function in that file. Define `FBTRACE_DISABLE` to turn `FB_EVENT` and
`FB_MARK` into no-ops in production builds.

`flowbook trace decode` resolves addresses against the files in `compile_commands.json`, so
generate one that lists the instrumented files (falling back to all sources, with a warning).

## 2. Place the descriptor section

Each `FB_EVENT`/`FB_MARK` site emits a `struct fbtrace_desc` into the section `.fbtrace_desc`. The
section is loaded (read-only), not `NOLOAD`, because the target stores its address. Keep it from
being garbage-collected.

GNU ld:

```ld
SECTIONS
{
  .fbtrace_desc : {
    KEEP(*(.fbtrace_desc))
  } > FLASH
}
```

TI linker (`.cmd` file):

```
SECTIONS
{
    .fbtrace_desc : {} > FLASH_REGION
}
```

Use the read-only (or, if code runs from RAM, the RAM) region your other constants live in.

## 3. Define `fbtrace_build_id`

The capture header carries the build id (truncated to 40 bytes) so the decoder can refuse an ELF
that is not the one that ran. Generate a C file in the build, from a hash of the sources or the
commit:

```sh
printf 'const char fbtrace_build_id[] = "%s";\n' "$(git rev-parse --short=12 HEAD)" > build_id.c
```

Rebuild whenever the instrumented code changes (the build id must change with the binary).

## 4. Write the port (FreeRTOS example)

```c
/* port_fbtrace.c: NOT built with -finstrument-functions */
#include "FreeRTOS.h"
#include "task.h"
#include "fbtrace.h"

/* A free-running 32-bit counter, extended to 64 bits. Called only with the lock held. */
static uint64_t port_time(void) {
  static uint32_t last, high;
  uint32_t now = timer_read();
  if (now < last) high++; /* wrapped since the previous call */
  last = now;
  return ((uint64_t)high << 32) | now;
}

static uintptr_t port_context(void) {
  if (xPortIsInsideInterrupt()) return FBTRACE_ISR;  /* or the port's equivalent */
  return (uintptr_t)xTaskGetCurrentTaskHandle();
}

static const char *port_context_name(uintptr_t h) { return pcTaskGetName((TaskHandle_t)h); }

static uint32_t port_lock(void) { return portSET_INTERRUPT_MASK_FROM_ISR(); }
static void port_unlock(uint32_t s) { portCLEAR_INTERRUPT_MASK_FROM_ISR(s); }

static const struct fbtrace_port port = {
    port_time, TIMER_HZ, port_context, port_context_name, port_lock, port_unlock,
};

static uint32_t ring_mem[RING_BYTES / 4]; /* 4-byte aligned */

void trace_start(void) {
  fbtrace_init(ring_mem, sizeof ring_mem, &port); /* 0; -1 bad memory/port; -2 see above */
  /* optional: fbtrace_enable(FBTRACE_CALLS | FBTRACE_EVENTS | FBTRACE_MARKS); default is all */
}
```

`timestamp` is required and must be a monotonic 64-bit count at `clock_hz`; a 32-bit counter has to
be extended as above (call it often enough that it never wraps twice between calls). The other
hooks may be `NULL`. Without `lock`/`unlock` the library relies on its busy flag alone.
`fbtrace_header()` re-emits the header record (for example after a reader attaches late).

## 5. Shared memory with a Linux core

For a SoC with Linux-capable cores and real-time cores sharing DDR, the real-time core writes the
ring and the Linux core drains it, so the trace leaves the board on an interface the test does not
use.

Reserve the region in the device tree so Linux does not use it:

```dts
reserved-memory {
    #address-cells = <2>;
    #size-cells = <2>;
    ranges;

    fbtrace_ring: fbtrace@a0000000 {
        reg = <0x0 0xa0000000 0x0 0x00100000>;
        no-map;
    };
};
```

On the real-time core, put the ring in that range (a linker section or a fixed address) and make it
non-cacheable or write-through with an MPU region, or the Linux core will not see current data.

On Linux, run the drain (build it from `fbtrace-drain.c` and `fbtrace.c` with
`-DFBTRACE_READER_ONLY`, see its header comment):

```sh
mkfifo /tmp/fbtrace.ctl
fbtrace-drain --mem /dev/mem --offset a0000000 --size 1048576 \
              --out run.fbt --control /tmp/fbtrace.ctl --sync-ms 1000 &
```

`--offset` is hex and must be 4-byte aligned (the drain reads the ring with aligned 32-bit loads
only), `--size` is the whole ring including the 32-byte header, `--sync-ms` is the
period of the `sync` hostmarks (0 disables them), `--poll-us` the poll interval. The harness steers
it through the control FIFO, one line per command:

```sh
echo "mark test_17_start" > /tmp/fbtrace.ctl   # hostmark (text up to 64 bytes) in the capture
echo "cut test_17.fbt"    > /tmp/fbtrace.ctl   # finish the current frame, start a new file
echo "stop"               > /tmp/fbtrace.ctl   # drain what is left and exit (SIGTERM does too)
```

`cut` starts the new file with the last header record, so every file decodes on its own. Every file
also carries a `dropped <n>` hostmark (the ring's dropped total) after its header and at its end, so
drops that no later record reported still show in the decoded summary. If the target restarts and
calls `fbtrace_init` on the ring again, the drain notices the new `generation` and keeps writing the
new run to the current file. Exit codes: 0 clean stop, 2 no usable ring, 1 other errors.

## 6. Memory dump

Without a second core, dump the ring (the 32-byte header plus the data bytes) to a file after each
test with a debugger script, then decode the file directly; `flowbook trace decode` accepts a ring
dump as well as a drained capture.

```
# gdb / OpenOCD style
dump binary memory test_17.ring &ring_mem ((char *)&ring_mem + sizeof ring_mem)
```

```sh
pnpm flowbook trace decode test_17.ring --elf build/firmware.elf --root .
```

A full ring keeps the oldest records and drops new ones (counted in the summary), so size it for a
whole test.

## 7. UART

A low-priority task drains the ring and writes the bytes to a UART; the PC saves them raw.

```c
static void trace_task(void *arg) {
  static uint8_t buf[256];
  struct fbtrace_ring *r = (struct fbtrace_ring *)ring_mem;
  (void)arg;
  for (;;) {
    uint32_t n = fbtrace_ring_read(r, buf, sizeof buf);
    if (n) uart_write(buf, n);
    else vTaskDelay(1);
  }
}
```

```sh
cat /dev/ttyUSB0 > run.fbt   # after stty -F /dev/ttyUSB0 <baud> raw
```

The task's own calls are traced too unless its file is uninstrumented. Frames end at `0x00`, so the
decoder resyncs after lost bytes. Pick a UART that is not the one under test.

## 8. Events, marks and instances

```c
FB_EVENT(sm_set, from, to);      /* name, then 0 to 4 integer arguments */
FB_EVENT(frame_sent, frame_id);
FB_MARK(startup_done);           /* a named point in time */
```

- The first argument is the event name and must be an identifier. 0 to 4 arguments follow; five or
  more is a compile error.
- Arguments are simple expressions converted to `uint32_t`, with no commas at the top level (wrap a
  call with several arguments in a helper or a variable). They are evaluated only when the site is
  reached.
- The decoder reads each site's text (`list`), so argument expressions are shown as written.
- `FB_*(...);` statements are ignored by Flowbook fingerprints, so adding or moving one never makes
  a flow node stale.

To group events by connection, session or channel, name the argument that carries its id in
`.flowbook/config.jsonl`:

```json
{ "kind": "config", "version": 1 }
{ "kind": "instance", "event": "sm_set", "arg": "conn_id" }
```

`arg` is the argument expression as written in the call. Decoded events of that name get an
`instance` field.

## 9. Time alignment

Put one `FB_EVENT` in the stack's frame-send path carrying a frame identifier, so a later step can
match it against the network capture:

```c
FB_EVENT(frame_tx, frame_id, frame_len);
```

Until then, the drain's `sync` hostmarks (the Linux wall clock, in nanoseconds, written every
`--sync-ms`) give coarse alignment between the target's tick clock and the host.

## Decoding

```sh
pnpm flowbook trace decode run.fbt --elf build/firmware.elf --root . \
    --out events.jsonl --strict
```

`--out` writes the events as JSONL, `--json` prints the summary as JSON, and `--strict` exits 1 when
anything is unresolved, ambiguous, dropped or corrupt, or the ELF is PIE. Check `drops 0` and the
`ticks/record` line (the measured cost of one record) in the summary before trusting timings.

## Writing runs for import

`flowbook trace import` reads runs from a capture store: a directory the test harness owns, given
by `--store <dir>`, the `FLOWBOOK_STORE` environment variable, or a store record in
`.flowbook/config.jsonl` (`{"kind":"store","path":"../captures"}`, relative to the root or
absolute). Keep it out of git. The harness writes one directory per run:

```
<store>/
  runs/<run-id>/run.json        manifest
  runs/<run-id>/capture.fbt     the capture (drain file or ring dump)
  elf/<build id>.elf            the ELF, shared by runs of the same build
```

```json
{
  "format": 1,
  "run": "20261130T091203Z-requests-50",
  "test": "requests-50",
  "verdict": "pass",
  "started": "2026-11-30T09:12:03Z",
  "commits": { ".": "1fa97ec…", "third_party/rtos": "9c0d2e1…" },
  "dirty": false,
  "capture": "capture.fbt",
  "elf": "../../elf/trace-sample-3f2a.elf",
  "files": { "capture.fbt": "sha256:…", "../../elf/trace-sample-3f2a.elf": "sha256:…" }
}
```

- `run` equals the directory name (letters, digits, `.`, `_`, `-`); `test` names the test, and
  the reference flow is `ref.<test>.jsonl`. `verdict` is `pass`, `fail`, `error` or `unknown`.
- `commits` has one entry per git repo the build used: its top-level path relative to the
  Flowbook root (`"."` for the root's own repo; each submodule or nested repo its own entry), and
  the commit the firmware was built from. Reference fingerprints come from these commits.
- `dirty` is true when any build input had local changes (`git status --porcelain` over the
  build inputs only).
- Paths are relative to the run directory. `files` maps each to its `sha256:`; import refuses a
  mismatch. Optional `report` and `network` paths are stored as given. Unknown fields are errors.

[`fixtures/trace-sample/run-test.sh`](../../fixtures/trace-sample/run-test.sh) is a complete
harness in POSIX sh.
