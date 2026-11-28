/*
 * fbtrace unit tests.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "fbtrace.h"

/* Provided by the other test translation units. */
uint64_t inst_timestamp(void);
int inst_work(int x);
uint32_t inst_lock(void);
void inst_unlock(uint32_t state);
extern int inst_lock_depth, inst_lock_calls, inst_unlock_calls;
int disabled_emit(void);

const char fbtrace_build_id[] = "test-build-1";

static int failures;
static int test_failed;

#define CHECK(cond)                                                        \
  do {                                                                     \
    if (!(cond)) {                                                         \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);               \
      test_failed = 1;                                                     \
      return;                                                              \
    }                                                                      \
  } while (0)

/* ---- port ------------------------------------------------------------ */

static uint64_t clock_now;
static uint64_t fake_timestamp(void) { return clock_now++; }

static uintptr_t cur_ctx;
static uintptr_t fake_context(void) { return cur_ctx; }
static const char *fake_context_name(uintptr_t h) {
  (void)h;
  return "task";
}

static const struct fbtrace_port port = {
    fake_timestamp, 1000000u, fake_context, fake_context_name, 0, 0};

static const struct fbtrace_port inst_port = {
    inst_timestamp, 1000000u, fake_context, fake_context_name, 0, 0};

static const struct fbtrace_port inst_lock_port = {
    fake_timestamp, 1000000u, fake_context, fake_context_name, inst_lock, inst_unlock};

/* A context hook that records an event re-entrantly once when armed. */
static int reenter_armed;
static uintptr_t reentrant_context(void) {
  if (reenter_armed) {
    reenter_armed = 0;
    FB_EVENT(ev_inner, 1u);
  }
  return cur_ctx;
}

static const struct fbtrace_port reentrant_port = {
    fake_timestamp, 1000000u, reentrant_context, fake_context_name, 0, 0};

/*
 * A port whose lock masks a fake interrupt. An interrupt raised while masked
 * stays pending and is taken inside unlock(), as on a real core when the mask
 * is restored. The timestamp hook raises one when irq_arm is set.
 */
static int irq_masked, irq_pending, irq_arm, isr_runs;
static void fake_isr(void) {
  uintptr_t saved = cur_ctx;
  cur_ctx = FBTRACE_ISR;
  FB_EVENT(ev_isr, (uint32_t)isr_runs);
  __cyg_profile_func_enter((void *)0x5000, 0); /* the ISR's call tree */
  __cyg_profile_func_exit((void *)0x5000, 0);
  isr_runs++;
  cur_ctx = saved;
}
static uint64_t irq_timestamp(void) {
  if (irq_arm) {
    irq_arm = 0;
    if (irq_masked)
      irq_pending = 1;
    else
      fake_isr();
  }
  return clock_now++;
}
static uint32_t irq_lock(void) {
  uint32_t s = (uint32_t)irq_masked;
  irq_masked = 1;
  return s;
}
static void irq_unlock(uint32_t s) {
  irq_masked = (int)s;
  if (!irq_masked && irq_pending) {
    irq_pending = 0;
    fake_isr();
  }
}

static const struct fbtrace_port irq_port = {
    irq_timestamp, 1000000u, fake_context, fake_context_name, irq_lock, irq_unlock};

/* 32-byte ring header + up to 8 KiB of data, 8-byte aligned. */
static uint64_t mem_words[(32 + 8192) / 8];
static struct fbtrace_ring *const ring_ptr = (struct fbtrace_ring *)(void *)mem_words;
#define RING ring_ptr

static void setup(uint32_t data_bytes, const struct fbtrace_port *p) {
  clock_now = 1000;
  cur_ctx = 0x1000;
  memset(mem_words, 0xAA, sizeof mem_words);
  if (fbtrace_init(mem_words, 32u + data_bytes, p) != 0) {
    printf("FAIL fbtrace_init\n");
    test_failed = 1;
  }
}

/* ---- reader ---------------------------------------------------------- */

struct frame {
  unsigned kind, nargs;
  unsigned nf;      /* number of varint fields */
  uint64_t f[10];   /* varint fields in order */
  char str[256];    /* trailing string (header/ctx/hostmark) */
  unsigned slen;
  int bad;
};

static uint8_t stream[65536];
static uint32_t stream_len, stream_pos;

static void pull(void) {
  uint32_t n;
  while ((n = fbtrace_ring_read(RING, stream + stream_len,
                                (uint32_t)sizeof stream - stream_len)) > 0)
    stream_len += n;
}

static void drain(void) {
  pull();
  stream_len = stream_pos = 0;
}

static int read_varint(const uint8_t *p, uint32_t n, uint32_t *i, uint64_t *v) {
  unsigned shift = 0;
  *v = 0;
  while (*i < n && shift < 64) {
    uint8_t b = p[(*i)++];
    *v |= (uint64_t)(b & 0x7F) << shift;
    if (!(b & 0x80)) return 1;
    shift += 7;
  }
  return 0;
}

/* COBS-decode one frame body (without the 0x00 terminator). */
static uint32_t cobs_decode(const uint8_t *in, uint32_t n, uint8_t *out) {
  uint32_t i = 0, o = 0;
  while (i < n) {
    uint8_t code = in[i++];
    uint32_t k;
    for (k = 1; k < code && i < n; k++) out[o++] = in[i++];
    if (code != 0xFF && i < n) out[o++] = 0;
  }
  return o;
}

/* Returns 1 and fills *fr with the next frame, 0 if none is complete. */
static int next_frame(struct frame *fr) {
  uint8_t payload[512];
  uint32_t start = stream_pos, end = start, plen, i = 1, nfields = 0, k;
  int has_str = 0;
  pull();
  while (end < stream_len && stream[end] != 0) end++;
  if (end >= stream_len) return 0;
  stream_pos = end + 1;
  memset(fr, 0, sizeof *fr);
  if (end - start > FBTRACE_MAX_FRAME - 1) fr->bad = 1;
  plen = cobs_decode(stream + start, end - start, payload);
  if (plen == 0) {
    fr->bad = 1;
    return 1;
  }
  fr->kind = payload[0] & 0x0F;
  fr->nargs = (payload[0] >> 4) & 0x07;
  switch (fr->kind) {
  case 1: nfields = 5; has_str = 1; break;
  case 2: case 3: nfields = 3; break;
  case 4: nfields = 3 + fr->nargs; break;
  case 5: nfields = 3; break;
  case 6: nfields = 2; has_str = 1; break;
  case 7: nfields = 2; break;
  case 8: nfields = 1; has_str = 1; break;
  default: fr->bad = 1; return 1;
  }
  for (k = 0; k < nfields; k++)
    if (!read_varint(payload, plen, &i, &fr->f[k])) fr->bad = 1;
  fr->nf = nfields;
  if (has_str) {
    uint64_t len;
    if (!read_varint(payload, plen, &i, &len) || len > 255 || i + len > plen) {
      fr->bad = 1;
    } else {
      memcpy(fr->str, payload + i, (size_t)len);
      fr->slen = (unsigned)len;
      i += (uint32_t)len;
    }
  }
  if (i != plen) fr->bad = 1;
  return 1;
}

/* ---- tests ----------------------------------------------------------- */

static void test_header_first(void) {
  struct frame fr;
  setup(1024, &port);
  stream_len = stream_pos = 0;
  CHECK(RING->magic == 0x52544246u);
  CHECK(RING->version == 1);
  CHECK(RING->size == 1024);
  CHECK(next_frame(&fr));
  CHECK(!fr.bad);
  CHECK(fr.kind == 1);
  CHECK(fr.f[0] == 1);
  CHECK(fr.f[1] == sizeof(void *));
  CHECK(fr.f[2] == 1000000u);
  /* Each of the 32 timed writes reads the clock once: 1000, 1001..1032, 1033. */
  CHECK(fr.f[3] == 1); /* cost_ticks = (1033 - 1000) / 32 */
  CHECK(fr.f[4] == 1034);
  CHECK(RING->generation == 1); /* generation: fresh memory starts at 1 */
  CHECK(fr.slen == strlen(fbtrace_build_id));
  CHECK(memcmp(fr.str, fbtrace_build_id, fr.slen) == 0);
  CHECK(!next_frame(&fr));
}

static void test_enter_exit(void) {
  struct frame fr;
  uint64_t t1;
  setup(1024, &port);
  drain();
  __cyg_profile_func_enter((void *)0x1234, 0);
  __cyg_profile_func_exit((void *)0x1234, 0);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 6 && fr.f[0] == 0 && fr.f[1] == 0x1000);
  CHECK(fr.slen == 4 && memcmp(fr.str, "task", 4) == 0);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 2 && fr.f[0] == 0 && fr.f[2] == 0x1234);
  t1 = fr.f[1];
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 3 && fr.f[0] == 0 && fr.f[2] == 0x1234);
  CHECK(fr.f[1] > t1);
  CHECK(!next_frame(&fr));
}

static void test_event_args(void) {
  struct frame fr;
  const struct fbtrace_desc *d;
  setup(1024, &port);
  drain();
  FB_EVENT(ev_test, 7u, 0xFFFFFFFFu);
  CHECK(next_frame(&fr) && fr.kind == 6);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 4 && fr.nargs == 2 && fr.f[0] == 0);
  CHECK(fr.f[3] == 7 && fr.f[4] == 4294967295u);
  d = (const struct fbtrace_desc *)(uintptr_t)fr.f[2];
  CHECK(strcmp(d->list, "ev_test, 7u, 0xFFFFFFFFu") == 0);
  CHECK(strcmp(d->func, "test_event_args") == 0);
  CHECK(strstr(d->file, "test_fbtrace.c") != 0);
  CHECK(!next_frame(&fr));
}

static void test_event_zero_args(void) {
  struct frame fr;
  const struct fbtrace_desc *d;
  setup(1024, &port);
  drain();
  FB_EVENT(ev_none);
  FB_MARK(mk_here);
  CHECK(next_frame(&fr) && fr.kind == 6);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 4 && fr.nargs == 0 && fr.nf == 3);
  d = (const struct fbtrace_desc *)(uintptr_t)fr.f[2];
  CHECK(strcmp(d->list, "ev_none") == 0);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 5 && fr.nf == 3);
  d = (const struct fbtrace_desc *)(uintptr_t)fr.f[2];
  CHECK(strcmp(d->list, "mk_here") == 0);
  CHECK(strcmp(d->func, "test_event_zero_args") == 0);
  CHECK(!next_frame(&fr));
}

static void test_init_args(void) {
  static uint64_t small[(32 + 256) / 8 + 1];
  struct fbtrace_ring *const small_ring = (struct fbtrace_ring *)(void *)small;
  CHECK(fbtrace_init(0, 1024, &port) == -1);
  CHECK(fbtrace_init(small, 32 + 256, 0) == -1);
  CHECK(fbtrace_init(small, 32 + 2 * FBTRACE_MAX_FRAME - 1, &port) == -1);
  /* 2 frames fit, but the power-of-two data area (128) does not hold them. */
  CHECK(fbtrace_init(small, 32 + 2 * FBTRACE_MAX_FRAME, &port) == -1);
  CHECK(fbtrace_init(small, 32 + 255, &port) == -1);
  CHECK(fbtrace_init((uint8_t *)small + 1, 32 + 256, &port) == -1);
  CHECK(fbtrace_init(small, 32 + 256, &port) == 0);
  CHECK(small_ring->size == 256);
}

static void test_generation(void) {
  setup(1024, &port);
  CHECK(RING->generation == 1);
  CHECK(fbtrace_init(mem_words, 32u + 1024, &port) == 0); /* re-init: magic was valid */
  CHECK(RING->generation == 2);
  CHECK(RING->head != 0 && RING->tail == 0); /* fresh stream, header first */
  RING->magic = 0;                           /* not a ring any more */
  CHECK(fbtrace_init(mem_words, 32u + 1024, &port) == 0);
  CHECK(RING->generation == 1);
}

static void test_drop_then_recover(void) {
  struct frame fr;
  int i;
  uint32_t dropped;
  setup(256, &port); /* smallest ring */
  CHECK(RING->size == 256);
  for (i = 0; i < 100 && RING->dropped == 0; i++) FB_EVENT(ev_fill, (uint32_t)i);
  dropped = RING->dropped;
  CHECK(dropped > 0);
  FB_EVENT(ev_fill, 1000u); /* also dropped: ring still full */
  CHECK(RING->dropped == dropped + 1);
  dropped = RING->dropped;
  drain();
  FB_EVENT(ev_after, 42u);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 7 && fr.f[1] == dropped);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 4 && fr.nargs == 1 && fr.f[3] == 42);
  CHECK(!next_frame(&fr));
  CHECK(RING->dropped == dropped);
}

static void test_wrap_buffer_end(void) {
  struct frame fr;
  uint32_t i;
  setup(256, &port);
  drain();
  for (i = 0; i < 200; i++) {
    FB_EVENT(ev_wrap, i, i * 7u, 0xFFFFFFFFu - i, 0x80808080u);
    do {
      CHECK(next_frame(&fr) && !fr.bad);
    } while (fr.kind == 6);
    CHECK(fr.kind == 4 && fr.nargs == 4);
    CHECK(fr.f[3] == i && fr.f[4] == i * 7u);
    CHECK(fr.f[5] == 0xFFFFFFFFu - i && fr.f[6] == 0x80808080u);
  }
  CHECK(RING->dropped == 0);
  CHECK(RING->head > 3 * 256); /* wrapped the buffer several times */
}

static void test_wrap_counter(void) {
  struct frame fr;
  uint32_t i;
  setup(1024, &port);
  drain();
  RING->head = RING->tail = 0xFFFFFF00u;
  for (i = 0; i < 20; i++) FB_EVENT(ev_ctr, i, 0xDEADBEEFu);
  CHECK(RING->head < 0x1000u); /* the counter wrapped past 2^32 */
  CHECK(next_frame(&fr) && fr.kind == 6);
  for (i = 0; i < 20; i++) {
    CHECK(next_frame(&fr) && !fr.bad);
    CHECK(fr.kind == 4 && fr.f[3] == i && fr.f[4] == 0xDEADBEEFu);
  }
  CHECK(!next_frame(&fr));
}

static void test_ctx_table_full(void) {
  struct frame fr;
  unsigned i;
  setup(8192, &port);
  drain();
  for (i = 0; i < 33; i++) {
    cur_ctx = 0x100 + i;
    FB_EVENT(ev_ctx, i);
    if (i < 32) {
      CHECK(next_frame(&fr) && !fr.bad);
      CHECK(fr.kind == 6 && fr.f[0] == i && fr.f[1] == 0x100 + i);
    }
    CHECK(next_frame(&fr) && !fr.bad);
    CHECK(fr.kind == 4 && fr.f[0] == (i < 32 ? i : 255u) && fr.f[3] == i);
  }
  /* Known handles still map to their ids (and hit the cache). */
  cur_ctx = 0x105;
  FB_EVENT(ev_ctx, 5u);
  CHECK(next_frame(&fr) && fr.kind == 4 && fr.f[0] == 5);
  cur_ctx = FBTRACE_ISR;
  FB_EVENT(ev_isr);
  CHECK(next_frame(&fr) && !fr.bad);
  CHECK(fr.kind == 4 && fr.f[0] == 254);
  CHECK(!next_frame(&fr));
}

static void test_enable_mask(void) {
  struct frame fr;
  setup(1024, &port);
  drain();
  fbtrace_enable(FBTRACE_EVENTS);
  __cyg_profile_func_enter((void *)0x1234, 0);
  __cyg_profile_func_exit((void *)0x1234, 0);
  FB_MARK(mk_off);
  FB_EVENT(ev_on, 3u);
  CHECK(next_frame(&fr) && fr.kind == 6);
  CHECK(next_frame(&fr) && fr.kind == 4 && fr.f[3] == 3);
  CHECK(!next_frame(&fr));
  fbtrace_enable(FBTRACE_ALL);
  __cyg_profile_func_enter((void *)0x1234, 0);
  CHECK(next_frame(&fr) && fr.kind == 2);
}

static void test_recursion_guard(void) {
  struct frame fr;
  int enters = 0, exits = 0;
  uint64_t drops = 0;
  setup(1024, &inst_port);
  drain();
  CHECK(inst_work(20) == 41);
  while (next_frame(&fr)) {
    CHECK(!fr.bad);
    if (fr.kind == 2) {
      CHECK(fr.f[2] == (uintptr_t)&inst_work);
      enters++;
    }
    if (fr.kind == 3) exits++;
    if (fr.kind == 7) drops += fr.f[1];
  }
  CHECK(enters == 1 && exits == 1);
  /*
   * The hook's own enter/exit calls were skipped and reported as drops. The
   * ring's total also counts the skips no later record has reported yet.
   */
  CHECK(drops > 0 && drops <= RING->dropped);
}

static void test_instrumented_lock(void) {
  inst_lock_calls = inst_unlock_calls = 0;
  memset(mem_words, 0xAA, sizeof mem_words);
  CHECK(fbtrace_init(mem_words, 32u + 1024, &inst_lock_port) == -2);
  CHECK(inst_lock_depth == 0 && inst_lock_calls == 1 && inst_unlock_calls == 1);
  CHECK(RING->magic != 0x52544246u); /* the ring was not touched */
  FB_EVENT(ev_locked, 9u);           /* the library stays off: no lock, no record */
  __cyg_profile_func_enter((void *)0x1234, 0);
  CHECK(inst_lock_calls == 1 && inst_unlock_calls == 1);
}

/* An interrupt taken inside unlock() is recorded, not skipped. */
static void test_isr_in_unlock(void) {
  struct frame fr;
  unsigned i;
  int task_events = 0, isr_events = 0, isr_calls = 0;
  irq_masked = irq_pending = irq_arm = isr_runs = 0;
  setup(8192, &irq_port);
  drain();
  for (i = 0; i < 10; i++) {
    irq_arm = 1;
    FB_EVENT(ev_task, i);
  }
  CHECK(isr_runs == 10 && !irq_masked && !irq_pending);
  while (next_frame(&fr)) {
    CHECK(!fr.bad);
    CHECK(fr.kind != 7);
    if (fr.kind == 4 && fr.f[0] == 254) isr_events++;
    else if (fr.kind == 4) task_events++;
    if (fr.kind == 2 && fr.f[0] == 254 && fr.f[2] == 0x5000) isr_calls++;
  }
  CHECK(task_events == 10 && isr_events == 10 && isr_calls == 10);
  CHECK(RING->dropped == 0);
}

static void test_skip_counted(void) {
  struct frame fr;
  setup(1024, &reentrant_port);
  drain();
  reenter_armed = 1;
  FB_EVENT(ev_outer, 2u);
  CHECK(reenter_armed == 0);
  CHECK(next_frame(&fr) && fr.kind == 6);
  CHECK(next_frame(&fr) && fr.kind == 4 && fr.f[3] == 2);
  CHECK(!next_frame(&fr));
  /* The skip is in the ring's total once the holder has left; the next writer reports it. */
  CHECK(RING->dropped == 1);
  FB_EVENT(ev_next, 3u);
  CHECK(RING->dropped == 1);
  CHECK(next_frame(&fr) && !fr.bad && fr.kind == 7 && fr.f[1] == 1);
  CHECK(next_frame(&fr) && fr.kind == 4 && fr.f[3] == 3);
  CHECK(!next_frame(&fr));
}

static void test_disabled_macros(void) {
  struct frame fr;
  setup(1024, &port);
  drain();
  CHECK(disabled_emit() == 0);
  CHECK(!next_frame(&fr));
  CHECK(RING->head == RING->tail);
}

#define RUN(name)                                                          \
  do {                                                                     \
    test_failed = 0;                                                       \
    test_##name();                                                         \
    if (test_failed)                                                       \
      failures++;                                                          \
    else                                                                   \
      printf("ok %s\n", #name);                                            \
  } while (0)

int main(void) {
  RUN(header_first);
  RUN(init_args);
  RUN(enter_exit);
  RUN(event_args);
  RUN(event_zero_args);
  RUN(drop_then_recover);
  RUN(wrap_buffer_end);
  RUN(wrap_counter);
  RUN(ctx_table_full);
  RUN(enable_mask);
  RUN(recursion_guard);
  RUN(instrumented_lock);
  RUN(isr_in_unlock);
  RUN(generation);
  RUN(skip_counted);
  RUN(disabled_macros);
  return failures ? 1 : 0;
}
