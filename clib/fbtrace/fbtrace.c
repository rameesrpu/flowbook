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

/* FBTRACE_READER_ONLY keeps just fbtrace_ring_read. */
#ifndef FBTRACE_READER_ONLY

/*
 * Ring memory (head, tail, dropped, generation) is only ever accessed with
 * plain-width __atomic loads/stores (a normal LDR/STR plus a barrier on ARM),
 * never with a read-modify-write. The local counters S.busy, S.skipped and
 * S.probe use __atomic exchange/add, which compile to LDREX/STREX on ARMv7;
 * FBTRACE_NO_ATOMICS turns those into plain volatile accesses, valid when the
 * port lock masks interrupts on one core.
 */
#ifdef FBTRACE_NO_ATOMICS
FB_NOINST static uint32_t xchg_u32(uint32_t *p, uint32_t v) {
  volatile uint32_t *q = p;
  uint32_t old = *q;
  *q = v;
  return old;
}
#define XCHG(p, v) xchg_u32((p), (v))
#define ADD(p, v) (*(volatile uint32_t *)(p) += (v))
#define LOAD(p) (*(volatile uint32_t *)(p))
#define CLEAR(p) (*(volatile uint32_t *)(p) = 0u)
#else
#define XCHG(p, v) __atomic_exchange_n((p), (v), __ATOMIC_ACQ_REL)
#define ADD(p, v) ((void)__atomic_fetch_add((p), (v), __ATOMIC_RELAXED))
#define LOAD(p) __atomic_load_n((p), __ATOMIC_ACQUIRE)
#define CLEAR(p) __atomic_store_n((p), 0u, __ATOMIC_RELEASE)
#endif

#define RING_MAGIC 0x52544246u /* "FBTR" little-endian */
#define FORMAT_VERSION 1u
#define RING_HEADER 32u
#define MIN_DATA (2u * FBTRACE_MAX_FRAME)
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
  uint32_t busy;    /* recursion guard, claimed under the port lock */
  uint32_t skipped; /* records skipped since the last writer reported them */
  uint32_t probe;   /* re-entries seen while fbtrace_init holds busy */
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

/*
 * ring->dropped lives in shared memory, so it is never touched by an atomic
 * read-modify-write (no LDREX/STREX there in any build): only the busy holder
 * updates it, with a plain store.
 */
FB_NOINST static void add_dropped(struct fbtrace_ring *r, uint32_t n) {
  __atomic_store_n(&r->dropped, __atomic_load_n(&r->dropped, __ATOMIC_RELAXED) + n,
                   __ATOMIC_RELAXED);
}

/* Busy holder: moves skips (counted in local S.skipped) into pending and dropped. */
FB_NOINST static void fold_skips(void) {
  uint32_t n = XCHG(&S.skipped, 0u);
  if (n) {
    S.pending += n;
    add_dropped(S.ring, n);
  }
}

/*
 * Writes one frame (preceded by a pending drop frame, if any). Caller holds
 * the lock and the busy flag. Returns 1 if written, 0 if dropped. A tail that
 * is ahead of head (a reader wrote a stale value) counts as a full ring.
 */
FB_NOINST static int ring_put(const struct buf *p, uint64_t t) {
  struct fbtrace_ring *r = S.ring;
  uint8_t frame[FBTRACE_MAX_FRAME], drop[FBTRACE_MAX_FRAME];
  uint32_t flen = frame_encode(p, frame), dlen = 0, head, used, mask, i;

  if (S.pending) {
    struct buf d;
    d.n = 0;
    put_u8(&d, K_DROP);
    put_varint(&d, t);
    put_varint(&d, S.pending);
    dlen = frame_encode(&d, drop);
  }

  head = r->head;
  used = head - __atomic_load_n(&r->tail, __ATOMIC_ACQUIRE);
  if (used > r->size || flen + dlen > r->size - used) {
    S.pending++;
    add_dropped(r, 1u);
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
 * Takes the port lock, then claims the busy flag. The lock serializes
 * producers (tasks, ISRs below the mask, threads); busy only catches
 * re-entry from a port hook that is instrumented anyway. Such a skip is
 * counted in S.skipped; the busy holder adds it to the ring's dropped total
 * before it releases busy, and the next drop record reports it. Returns the port to pass to lib_leave, or 0 when the caller must
 * not write.
 */
FB_NOINST static const struct fbtrace_port *lib_enter(uint32_t *state) {
  const struct fbtrace_port *pt;
  struct fbtrace_ring *r = S.ring;
  if (!r) {
    if (LOAD(&S.busy)) ADD(&S.probe, 1u); /* fbtrace_init is probing the hooks */
    return 0;
  }
  pt = S.port;
  *state = pt->lock ? pt->lock() : 0;
  if (XCHG(&S.busy, 1u)) {
    ADD(&S.skipped, 1u);
    if (pt->unlock) pt->unlock(*state);
    return 0;
  }
  if (S.ring != r) { /* re-initialised (or stopped) while we waited for the lock */
    CLEAR(&S.busy);
    if (pt->unlock) pt->unlock(*state);
    return 0;
  }
  fold_skips();
  return pt;
}

/*
 * Folds the skips made meanwhile into dropped, then releases busy before
 * unlock(): an interrupt taken inside unlock() is recorded.
 */
FB_NOINST static void lib_leave(const struct fbtrace_port *pt, uint32_t state) {
  fold_skips();
  CLEAR(&S.busy);
  if (pt->unlock) pt->unlock(state);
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
  const struct fbtrace_port *pt;
  struct buf p;
  uint32_t st;
  uint64_t t;
  if (!(S.mask & FBTRACE_CALLS) || !(pt = lib_enter(&st))) return;
  t = begin_record(&p, kind);
  put_varint(&p, (uintptr_t)fn);
  ring_put(&p, t);
  lib_leave(pt, st);
}

/* ---- public API ------------------------------------------------------ */

FB_NOINST static void write_header(void);

/*
 * cost_ticks: the mean time of one full event write (lock, hooks, encoding
 * and the copy into the ring), measured over COST_SAMPLES writes into
 * r->data. head is not published, so no reader sees these bytes. Like every
 * timestamp call, the two around the loop are made with the lock held.
 */
FB_NOINST static uint64_t locked_time(const struct fbtrace_port *port) {
  uint32_t st = port->lock ? port->lock() : 0;
  uint64_t t = port->timestamp();
  if (port->unlock) port->unlock(st);
  return t;
}

FB_NOINST static uint64_t measure_cost(const struct fbtrace_port *port, struct fbtrace_ring *r,
                                       uint32_t size) {
  uint8_t frame[FBTRACE_MAX_FRAME];
  uint32_t i, k, flen, at = 0, st;
  uint64_t t_start = locked_time(port), t;
  uintptr_t h;
  struct buf p;
  for (i = 0; i < COST_SAMPLES; i++) {
    st = port->lock ? port->lock() : 0;
    t = port->timestamp();
    h = port->context ? port->context() : 0;
    p.n = 0;
    put_u8(&p, (uint8_t)(K_EVENT | (4u << 4)));
    put_varint(&p, h == FBTRACE_ISR ? CTX_ISR : 0u);
    put_varint(&p, t);
    put_varint(&p, (uintptr_t)&S);
    put_varint(&p, 0xFFFFFFFFu - i);
    put_varint(&p, i << 20);
    put_varint(&p, i << 10);
    put_varint(&p, i);
    flen = frame_encode(&p, frame);
    for (k = 0; k < flen; k++) r->data[(at++) & (size - 1)] = frame[k];
    if (port->unlock) port->unlock(st);
  }
  return (locked_time(port) - t_start) / COST_SAMPLES;
}

FB_NOINST int fbtrace_init(void *mem, uint32_t mem_bytes, const struct fbtrace_port *port) {
  struct fbtrace_ring *r = (struct fbtrace_ring *)mem;
  uint32_t size = 1, st, gen, i;
  uint64_t cost;

  if (!mem || ((uintptr_t)mem & 3u) || !port || !port->timestamp ||
      mem_bytes < RING_HEADER + MIN_DATA)
    return -1;
  while (size <= (mem_bytes - RING_HEADER) / 2 && size < 0x80000000u) size <<= 1;
  if (size < MIN_DATA) return -1;

  /*
   * Hold busy with no ring set: producers return at once, and a hook that
   * re-enters the library is counted in S.probe. Instrumented lock/unlock
   * would recurse forever once the ring is live, so they are refused.
   */
  if (XCHG(&S.busy, 1u)) return -1;
  S.ring = 0; /* records made while there is no ring are not counted */
  S.mask = FBTRACE_ALL;
  CLEAR(&S.probe);
  if (port->lock) {
    st = port->lock();
    if (port->unlock) port->unlock(st);
  }
  if (LOAD(&S.probe)) {
    CLEAR(&S.busy);
    return -2;
  }

  /* A valid ring gets a new generation so a running reader notices the restart. */
  gen = __atomic_load_n(&r->magic, __ATOMIC_ACQUIRE) == RING_MAGIC ? r->generation + 1u : 1u;
  __atomic_store_n(&r->magic, 0u, __ATOMIC_RELEASE);
  __atomic_store_n(&r->generation, gen, __ATOMIC_RELEASE);
  /* A reader must see the new generation before any data byte changes. */
  __atomic_thread_fence(__ATOMIC_SEQ_CST);
  cost = measure_cost(port, r, size);

  st = port->lock ? port->lock() : 0;
  S.port = port;
  S.pending = 0;
  S.cost_ticks = cost;
  S.nctx = S.last = 0;
  for (i = 0; i < CTX_SLOTS; i++) S.ctx[i] = 0;
  r->version = FORMAT_VERSION;
  r->size = size;
  r->head = 0;
  r->tail = 0;
  r->dropped = 0;
  r->reserved = 0;
  __atomic_store_n(&r->magic, RING_MAGIC, __ATOMIC_RELEASE);
  CLEAR(&S.skipped);
  S.ring = r;
  write_header(); /* still holding lock and busy, so the header is the first record */
  fold_skips();
  CLEAR(&S.busy);
  if (port->unlock) port->unlock(st);
  return 0;
}

FB_NOINST void fbtrace_enable(uint32_t mask) { S.mask = mask & FBTRACE_ALL; }

/* Writes the header record. Caller holds the lock and busy. */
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
  const struct fbtrace_port *pt;
  uint32_t st;
  if (!(pt = lib_enter(&st))) return;
  write_header();
  lib_leave(pt, st);
}

FB_NOINST void fbtrace_event_(const struct fbtrace_desc *d, unsigned n, uint32_t a0, uint32_t a1,
                              uint32_t a2, uint32_t a3) {
  const struct fbtrace_port *pt;
  struct buf p;
  uint32_t st, args[4];
  uint64_t t;
  unsigned i;
  if (!(S.mask & FBTRACE_EVENTS) || !(pt = lib_enter(&st))) return;
  if (n > 4) n = 4;
  args[0] = a0;
  args[1] = a1;
  args[2] = a2;
  args[3] = a3;
  t = begin_record(&p, (uint8_t)(K_EVENT | (n << 4)));
  put_varint(&p, (uintptr_t)d);
  for (i = 0; i < n; i++) put_varint(&p, args[i]);
  ring_put(&p, t);
  lib_leave(pt, st);
}

FB_NOINST void fbtrace_mark_(const struct fbtrace_desc *d) {
  const struct fbtrace_port *pt;
  struct buf p;
  uint32_t st;
  uint64_t t;
  if (!(S.mask & FBTRACE_MARKS) || !(pt = lib_enter(&st))) return;
  t = begin_record(&p, K_MARK);
  put_varint(&p, (uintptr_t)d);
  ring_put(&p, t);
  lib_leave(pt, st);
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
