# Flowbook capture format v1

This is the byte format written by `fbtrace` (`fbtrace.h`, `fbtrace.c`) and read by
`@flowbook/trace`. It is the same in target memory, on the wire and in capture files.

## Capture format v1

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

`t` is an absolute timestamp in ticks of `clock_hz`; timestamps must be monotonic 64-bit values (a port with a 32-bit counter extends it, see README). This deviates from the spec's "varint deltas" so that the drain can cut files anywhere without decoding (recorded as a plan ruling). `ctx` is a small id: 0–31 for tasks, `254` for an interrupt (when the port's context hook returns `FBTRACE_ISR`), `255` when the table is full ("other").

**Ring in memory** (native little-endian `uint32_t` fields, 32-byte header, then data):

| Offset | Field      | Meaning                                                     |
| ------ | ---------- | ----------------------------------------------------------- |
| 0      | magic      | `0x52544246` (bytes `46 42 54 52`, "FBTR")                  |
| 4      | version    | 1                                                           |
| 8      | size       | data bytes, a power of two, at least 256                    |
| 12     | head       | total bytes written, wraps mod 2³² (producer, release)      |
| 16     | tail       | total bytes consumed, wraps mod 2³² (reader, release)       |
| 20     | dropped    | total records dropped (including skips not yet reported)    |
| 24     | generation | incremented by every `fbtrace_init` on this memory          |
| 28     | —          | reserved, 0                                                 |
| 32     | data       | `size` bytes; byte `n` of the stream is at `data[n % size]` |

## Field semantics

### Framing

- COBS is standard COBS: each code byte gives the distance to the next zero (1–255); a code of
  `0xFF` marks a full block of 254 non-zero bytes with no implied zero after it. The encoded
  payload never contains `0x00`, so `0x00` only ever ends a frame.
- A frame is at most 96 bytes including its trailing `0x00`, so a payload is at most 94 bytes.
  Strings are truncated (to 40 and 32 bytes) so every record the library writes fits.
- Byte 0 of a payload is never `0`. A frame that decodes to an empty payload, has an unknown kind,
  ends inside a varint or string, or has bytes left over is corrupt; a reader skips it and resyncs
  at the next `0x00`.
- Bits 4–6 of byte 0 are 0 for every kind except `event`. Bit 7 is reserved and 0.

### Fields

- **version**: the capture format version, `1`.
- **addr_bytes**: `sizeof(void *)` on the target (4 or 8). Addresses (`addr`, `desc`, `handle`)
  are written as varints of their native value, so this only tells the reader how wide they are.
- **clock_hz**: the frequency of the port's `timestamp` clock; `t`, `t0` and `cost_ticks` are in
  these ticks.
- **cost_ticks**: the mean time, in ticks, of one full event write — port lock, `timestamp` and
  `context` hooks, encoding and the copy into the ring — measured at `fbtrace_init` over 32 writes
  into the data area before `head` is published (no reader sees them). A decoder may subtract it to
  correct for tracing overhead. It can be 0 when the clock is coarse.
- **t0**: the timestamp read when the header record was written. Like every `t` it is a monotonic
  64-bit tick count; a wrapping 32-bit counter must be extended by the port.
- **build_id**: the target's `fbtrace_build_id` string (defined by the user's build, normally the
  ELF build id in hex or a version string), at most 40 bytes. A decoder checks it against the ELF.
- **ctx**: the context id (see above). A `ctx` record announces a task id the first time a task
  handle is seen, before the record that uses it. `254` (interrupt) and `255` (other) are never
  announced. If the `ctx` record cannot be written (ring full), the record that needed it uses
  `255` and the handle is announced on a later attempt. The lost `ctx` record itself counts as one
  dropped record.
- **handle**: the port's context value for the task (for example a task control block address).
- **name**: the port's `context_name(handle)`, or empty when the hook is not set.
- **t**: absolute timestamp (see above). For `drop` it is the time of the record that ended the
  drop run (the first one written after it).
- **addr**: the function address passed to `__cyg_profile_func_enter`/`exit`. On ARM Thumb targets
  bit 0 may be set; a decoder masks it when `e_machine == 40`.
- **desc**: the address of a `struct fbtrace_desc` in the target's `.fbtrace_desc` section. Its
  `list` is the stringified macro arguments (`"name, arg-expr, ..."`), `file` is `__FILE__` and
  `func` is `__func__`. A decoder reads them from the ELF.
- **arg**: an event argument, a `uint32_t`.
- **count**: the number of records dropped since the previous `drop` record (or since the ring was
  initialised). The ring's `dropped` field holds the running total, updated by the writer before it
  releases the ring, so it also counts drops that no later record has reported yet. Counts are records, not user
  events: a lost `ctx` announcement and a record skipped by the busy flag (see below) each count
  as one.
- **host_ns**, **text** (`hostmark`): written by the host-side drain, never by the target:
  host wall-clock time in nanoseconds since the Unix epoch, and a free-form label. The drain
  writes `sync` periodically, the harness's `mark` texts, and `dropped <n>` (the ring's `dropped`
  field, decimal) right after the header at the start of every file, at its end, and around a ring
  re-initialisation. A decoder reports the larger of the summed `drop` counts and the growth of the
  `dropped <n>` totals within the file (a total lower than the previous one restarts from 0).

### Ring protocol

- `fbtrace_init` needs 4-byte aligned memory of at least `32 + 2 * FBTRACE_MAX_FRAME` bytes, and
  uses the largest power of two that is ≤ `mem_bytes - 32` as `size`, which must hold two maximum
  frames (so `size` ≥ 256; else it returns -1). It sets `generation` to the previous value plus one
  if `magic` was already valid (else 1) while clearing `magic`, resets the other fields, writes
  `magic` last (release) and then writes the `header` record, which is always the first record in
  the ring. The header can be re-emitted with `fbtrace_header()` (for example after a reader
  attaches). It returns -2, leaving the memory untouched and tracing off, when the port's
  `lock`/`unlock` hooks are instrumented (they would recurse).
- A reader that keeps its own position watches `generation` (and `head` moving backwards): when it
  changes, the target restarted the ring, and the reader continues from the ring's `tail` (0 after
  a restart). While `magic` is not valid an initialisation is in progress and the reader waits.
  Readers on another core read the header fields and the data with aligned 32-bit loads.
- The target is the only writer of `head`, `dropped` and `generation`; the reader is the only
  writer of `tail` (except that `fbtrace_init` resets it). Free space is `size - (head - tail)` in
  `uint32_t` arithmetic; a `tail` ahead of `head` counts as a full ring.
- A record is written whole or not at all. When it does not fit, `dropped` is incremented and the
  record is lost. The next record that fits is preceded by a `drop` record with the count of
  records lost in between, and both must fit for either to be written.
- Every record takes the port lock, then claims a busy flag, writes, clears the flag and only then
  calls unlock. The lock serializes producers; an interrupt that was pending while masked is taken
  inside unlock and recorded normally. The busy flag only catches re-entry: a record made while it
  is held — by an instrumented `timestamp`/`context`/`context_name` hook, by an interrupt above
  the lock's mask, or by a concurrent producer when there is no lock — is skipped and counted
  locally; the holder adds it to `dropped` before it releases the flag, and the next writer
  reports it in its `drop` record. Port hooks should not be instrumented; if they are, their own
  enter/exit calls show up as drops rather than recursing.
- Ring memory is only accessed with plain 32-bit loads and stores (plus barriers), never with an
  atomic read-modify-write; only the flag holder writes `dropped`.
- The writer copies the frame bytes (wrapping at the end of `data`) and then publishes them with a
  release store to `head`. The reader loads `head` with acquire, copies `head - tail` bytes and
  publishes the new `tail` with release.
