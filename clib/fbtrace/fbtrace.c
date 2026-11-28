/*
 * fbtrace: a tiny trace recorder for Flowbook. See fbtrace.h and FORMAT.md.
 *
 * C99 plus __atomic builtins. No dynamic allocation, no stdio, no OS headers.
 * Every function is excluded from -finstrument-functions so the library can
 * be linked into instrumented builds.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "fbtrace.h"

#include <stdint.h>

#define FB_NOINST __attribute__((no_instrument_function))

/* FBTRACE_READER_ONLY keeps just fbtrace_ring_read (used by fbtrace-drain). */
#ifndef FBTRACE_READER_ONLY

#define RING_MAGIC 0x52544246u /* "FBTR" little-endian */
#define FORMAT_VERSION 1u
#define RING_HEADER 32u
#define CTX_SLOTS 32u
#define CTX_ISR 254u
#define CTX_OTHER 255u
#define BUILD_ID_MAX 40u
#define CTX_NAME_MAX 32u
#define COST_SAMPLES 32u
/* COBS adds one code byte per 254 payload bytes; the frame ends with 0x00. */
#define MAX_PAYLOAD (FBTRACE_MAX_FRAME - 2)

enum { K_HEADER = 1, K_ENTER = 2, K_EXIT = 3, K_EVENT = 4, K_MARK = 5, K_CTX = 6, K_DROP = 7 };

static struct {
  struct fbtrace_ring *ring;
  const struct fbtrace_port *port;
  uint32_t mask;
  uint32_t busy;    /* claimed (atomic exchange) while the library runs */
  uint32_t skipped; /* records skipped because busy was held; folded into pending */
  uint32_t pending; /* records dropped since the last drop frame was written */
  uint64_t cost_ticks;
  uint32_t nctx, last;
  uintptr_t ctx[CTX_SLOTS];
} S;

/* ---- encoding -------------------------------------------------------- */

struct buf {
  uint8_t b[MAX_PAYLOAD];
  uint32_t n;
};

FB_NOINST static void put_u8(struct buf *p, uint8_t v) {
  if (p->n < MAX_PAYLOAD) p->b[p->n++] = v;
}

FB_NOINST static void put_varint(struct buf *p, uint64_t v) {
  while (v >= 0x80) {
    put_u8(p, (uint8_t)(v | 0x80));
    v >>= 7;
  }
  put_u8(p, (uint8_t)v);
}

FB_NOINST static void put_str(struct buf *p, const char *s, uint32_t max) {
  uint32_t len = 0, i;
  if (s)
    while (len < max && s[len]) len++;
  put_varint(p, len);
  for (i = 0; i < len; i++) put_u8(p, (uint8_t)s[i]);
}

/* Standard COBS. Writes the encoded bytes plus the 0x00 terminator. */
FB_NOINST static uint32_t frame_encode(const struct buf *p, uint8_t *out) {
  uint32_t code_at = 0, o = 1, i;
  uint8_t code = 1;
  for (i = 0; i < p->n; i++) {
    if (p->b[i] == 0) {
      out[code_at] = code;
      code_at = o++;
      code = 1;
    } else {
      out[o++] = p->b[i];
      if (++code == 0xFF) {
        out[code_at] = code;
        code_at = o++;
        code = 1;
      }
    }
  }
  out[code_at] = code;
  out[o++] = 0;
  return o;
}

/* ---- ring ------------------------------------------------------------ */

/* Counts n lost records: the ring was full, or busy was held (skips). */
FB_NOINST static void count_drops(uint32_t n) {
  S.pending += n;
  __atomic_store_n(&S.ring->dropped, S.ring->dropped + n, __ATOMIC_RELAXED);
}

/*
 * Writes one frame (preceded by a pending drop frame, if any). Caller holds
 * the lock and the busy flag. Returns 1 if written, 0 if dropped.
 */
FB_NOINST static int ring_put(const struct buf *p, uint64_t t) {
  struct fbtrace_ring *r = S.ring;
  uint8_t frame[FBTRACE_MAX_FRAME], drop[FBTRACE_MAX_FRAME];
  uint32_t flen = frame_encode(p, frame), dlen = 0, head, tail, mask, i;

  if (S.pending) {
    struct buf d;
    d.n = 0;
    put_u8(&d, K_DROP);
    put_varint(&d, t);
    put_varint(&d, S.pending);
    dlen = frame_encode(&d, drop);
  }

  head = r->head;
  tail = __atomic_load_n(&r->tail, __ATOMIC_ACQUIRE);
  if (flen + dlen > r->size - (head - tail)) {
    count_drops(1);
    return 0;
  }

  mask = r->size - 1;
  for (i = 0; i < dlen; i++) r->data[(head++) & mask] = drop[i];
  for (i = 0; i < flen; i++) r->data[(head++) & mask] = frame[i];
  S.pending = 0;
  __atomic_store_n(&r->head, head, __ATOMIC_RELEASE);
  return 1;
}

/*
 * Claims the library, then takes the port lock. The busy flag is claimed
 * before any hook runs, so a hook that is itself instrumented (or an ISR that
 * preempts the library) returns at once; that skip is counted and reported
 * as a drop by the next writer. Returns 0 when the caller must not write.
 */
FB_NOINST static int lib_enter(uint32_t *state) {
  uint32_t n;
  if (__atomic_exchange_n(&S.busy, 1u, __ATOMIC_ACQUIRE)) {
    if (S.ring) __atomic_fetch_add(&S.skipped, 1u, __ATOMIC_RELAXED);
    return 0;
  }
  if (!S.ring) {
    __atomic_store_n(&S.busy, 0u, __ATOMIC_RELEASE);
    return 0;
  }
  *state = S.port->lock ? S.port->lock() : 0;
  n = __atomic_exchange_n(&S.skipped, 0u, __ATOMIC_RELAXED);
  if (n) count_drops(n);
  return 1;
}

FB_NOINST static void lib_leave(uint32_t state) {
  if (S.port->unlock) S.port->unlock(state);
  __atomic_store_n(&S.busy, 0u, __ATOMIC_RELEASE);
}

/* Maps the current context to its small id, announcing new handles. */
FB_NOINST static uint32_t ctx_id(uint64_t t) {
  uintptr_t h = S.port->context ? S.port->context() : 0;
  uint32_t i;
  struct buf p;

  if (h == FBTRACE_ISR) return CTX_ISR;
  if (S.nctx && S.ctx[S.last] == h) return S.last;
  for (i = 0; i < S.nctx; i++)
    if (S.ctx[i] == h) return S.last = i;
  if (S.nctx == CTX_SLOTS) return CTX_OTHER;

  i = S.nctx;
  p.n = 0;
  put_u8(&p, K_CTX);
  put_varint(&p, i);
  put_varint(&p, h);
  put_str(&p, S.port->context_name ? S.port->context_name(h) : 0, CTX_NAME_MAX);
  /* Only claim the slot once the reader has been told about it. */
  if (!ring_put(&p, t)) return CTX_OTHER;
  S.ctx[i] = h;
  S.nctx = i + 1;
  return S.last = i;
}

/* Common prefix of enter/exit/event/mark: kind, ctx, t. */
FB_NOINST static uint64_t begin_record(struct buf *p, uint8_t kind_byte) {
  uint64_t t = S.port->timestamp();
  uint32_t id = ctx_id(t);
  p->n = 0;
  put_u8(p, kind_byte);
  put_varint(p, id);
  put_varint(p, t);
  return t;
}

FB_NOINST static void emit_call(uint8_t kind, void *fn) {
  struct buf p;
  uint32_t st;
  uint64_t t;
  if (!(S.mask & FBTRACE_CALLS) || !lib_enter(&st)) return;
  t = begin_record(&p, kind);
  put_varint(&p, (uintptr_t)fn);
  ring_put(&p, t);
  lib_leave(st);
}

/* ---- public API ------------------------------------------------------ */

FB_NOINST static void write_header(void);

FB_NOINST int fbtrace_init(void *mem, uint32_t mem_bytes, const struct fbtrace_port *port) {
  struct fbtrace_ring *r = (struct fbtrace_ring *)mem;
  uint32_t size = 1, st, i;
  uint64_t t_start, t_end;
  uint8_t scratch[FBTRACE_MAX_FRAME];
  struct buf p;

  if (!mem || ((uintptr_t)mem & 3u) || !port || !port->timestamp ||
      mem_bytes < RING_HEADER + FBTRACE_MAX_FRAME)
    return -1;
  while (size <= (mem_bytes - RING_HEADER) / 2 && size < 0x80000000u) size <<= 1;

  /* Claim the library before any hook runs (see lib_enter). */
  if (__atomic_exchange_n(&S.busy, 1u, __ATOMIC_ACQUIRE)) return -1;
  S.ring = 0; /* skips while there is no ring are not counted */
  S.port = port;
  S.mask = FBTRACE_ALL;
  S.pending = 0;
  S.nctx = S.last = 0;
  for (i = 0; i < CTX_SLOTS; i++) S.ctx[i] = 0;
  st = port->lock ? port->lock() : 0;

  r->magic = 0;
  r->version = FORMAT_VERSION;
  r->size = size;
  r->head = 0;
  r->tail = 0;
  r->dropped = 0;
  r->reserved[0] = r->reserved[1] = 0;

  /* cost_ticks: mean time to build and encode a full event frame. */
  t_start = port->timestamp();
  for (i = 0; i < COST_SAMPLES; i++) {
    p.n = 0;
    put_u8(&p, (uint8_t)(K_EVENT | (4u << 4)));
    put_varint(&p, i);
    put_varint(&p, t_start + i);
    put_varint(&p, (uintptr_t)&S);
    put_varint(&p, 0xFFFFFFFFu - i);
    put_varint(&p, i << 20);
    put_varint(&p, i << 10);
    put_varint(&p, i);
    frame_encode(&p, scratch);
  }
  t_end = port->timestamp();
  S.cost_ticks = (t_end - t_start) / COST_SAMPLES;

  __atomic_store_n(&r->magic, RING_MAGIC, __ATOMIC_RELEASE);
  __atomic_store_n(&S.skipped, 0u, __ATOMIC_RELAXED);
  S.ring = r;
  write_header(); /* still inside the claim, so the header is the first record */
  if (port->unlock) port->unlock(st);
  __atomic_store_n(&S.busy, 0u, __ATOMIC_RELEASE);
  return 0;
}

FB_NOINST void fbtrace_enable(uint32_t mask) { S.mask = mask & FBTRACE_ALL; }

/* Writes the header record. Caller holds busy (and the lock). */
FB_NOINST static void write_header(void) {
  struct buf p;
  uint64_t t0 = S.port->timestamp();
  p.n = 0;
  put_u8(&p, K_HEADER);
  put_varint(&p, FORMAT_VERSION);
  put_varint(&p, sizeof(void *));
  put_varint(&p, S.port->clock_hz);
  put_varint(&p, S.cost_ticks);
  put_varint(&p, t0);
  put_str(&p, fbtrace_build_id, BUILD_ID_MAX);
  ring_put(&p, t0);
}

FB_NOINST void fbtrace_header(void) {
  uint32_t st;
  if (!lib_enter(&st)) return;
  write_header();
  lib_leave(st);
}

FB_NOINST void fbtrace_event_(const struct fbtrace_desc *d, unsigned n, uint32_t a0, uint32_t a1,
                              uint32_t a2, uint32_t a3) {
  struct buf p;
  uint32_t st, args[4];
  uint64_t t;
  unsigned i;
  if (!(S.mask & FBTRACE_EVENTS) || !lib_enter(&st)) return;
  if (n > 4) n = 4;
  args[0] = a0;
  args[1] = a1;
  args[2] = a2;
  args[3] = a3;
  t = begin_record(&p, (uint8_t)(K_EVENT | (n << 4)));
  put_varint(&p, (uintptr_t)d);
  for (i = 0; i < n; i++) put_varint(&p, args[i]);
  ring_put(&p, t);
  lib_leave(st);
}

FB_NOINST void fbtrace_mark_(const struct fbtrace_desc *d) {
  struct buf p;
  uint32_t st;
  uint64_t t;
  if (!(S.mask & FBTRACE_MARKS) || !lib_enter(&st)) return;
  t = begin_record(&p, K_MARK);
  put_varint(&p, (uintptr_t)d);
  ring_put(&p, t);
  lib_leave(st);
}

#endif /* !FBTRACE_READER_ONLY */

FB_NOINST uint32_t fbtrace_ring_read(struct fbtrace_ring *r, uint8_t *out, uint32_t max) {
  uint32_t head = __atomic_load_n(&r->head, __ATOMIC_ACQUIRE);
  uint32_t tail = r->tail, n = head - tail, mask = r->size - 1, i;
  if (n > max) n = max;
  for (i = 0; i < n; i++) out[i] = r->data[(tail + i) & mask];
  __atomic_store_n(&r->tail, tail + n, __ATOMIC_RELEASE);
  return n;
}

#ifndef FBTRACE_READER_ONLY
FB_NOINST void __cyg_profile_func_enter(void *fn, void *site) {
  (void)site;
  emit_call(K_ENTER, fn);
}

FB_NOINST void __cyg_profile_func_exit(void *fn, void *site) {
  (void)site;
  emit_call(K_EXIT, fn);
}
#endif /* !FBTRACE_READER_ONLY */
