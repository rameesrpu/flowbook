/*
 * fbtrace: a tiny trace recorder for Flowbook. Writes capture format v1
 * (see FORMAT.md) into a ring in memory. Any number of producers (tasks,
 * ISRs, threads) may record; the port lock serializes them.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#ifndef FBTRACE_H
#define FBTRACE_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FBTRACE_CALLS 1u
#define FBTRACE_EVENTS 2u
#define FBTRACE_MARKS 4u
#define FBTRACE_ALL 7u
#define FBTRACE_ISR ((uintptr_t)-1)
#define FBTRACE_MAX_FRAME 96

/*
 * Target-specific hooks. timestamp is required; the rest are optional.
 *
 * timestamp must be monotonic and 64 bits wide at clock_hz (extend a 32-bit
 * counter in the hook; it is called with the lock held).
 *
 * Every record takes lock, then a busy flag, writes, releases busy and
 * calls unlock. lock/unlock serialize producers: mask interrupts on a single
 * core, or use a mutex between threads. An interrupt that arrives while
 * masked is taken inside unlock() and recorded normally. Interrupts above the
 * mask (for example above configMAX_SYSCALL_INTERRUPT_PRIORITY, or an FIQ)
 * still preempt the library: keep them uninstrumented, or their records
 * show up as drops. Without lock/unlock, concurrent records are skipped and
 * counted as drops instead.
 *
 * Hooks must not be instrumented (build them without -finstrument-functions
 * or mark them __attribute__((no_instrument_function))). Re-entry from an
 * instrumented timestamp/context/context_name hook is caught by the busy
 * flag and counted as a drop (with a non-recursive mutex as lock it would
 * deadlock instead). Instrumented lock/unlock are detected by fbtrace_init,
 * which then returns -2.
 */
struct fbtrace_port {
  uint64_t (*timestamp)(void);
  uint32_t clock_hz;
  uintptr_t (*context)(void);             /* task handle, or FBTRACE_ISR */
  const char *(*context_name)(uintptr_t); /* optional, may be NULL */
  uint32_t (*lock)(void);                 /* optional: mask IRQs, return state */
  void (*unlock)(uint32_t);
};

/* One per FB_EVENT/FB_MARK site, placed in section .fbtrace_desc. */
struct fbtrace_desc {
  const char *list; /* "name, arg-expr, ..." */
  const char *file;
  const char *func;
};

/* Ring header (32 bytes), followed by `size` data bytes. See FORMAT.md. */
struct fbtrace_ring {
  uint32_t magic, version, size, head, tail, dropped;
  uint32_t generation; /* incremented by every fbtrace_init on this memory */
  uint32_t reserved;
  uint8_t data[];
};

extern const char fbtrace_build_id[]; /* defined by the user's build */

/*
 * mem: 4-byte aligned, at least 32 + 2 * FBTRACE_MAX_FRAME bytes, and the
 * data area (mem_bytes - 32 rounded down to a power of two) must hold two
 * maximum frames, so at least 32 + 256 bytes in practice. Call it before
 * other contexts trace. Returns 0; -1 on bad arguments, size or alignment, or
 * when the library is busy; -2 when the port's lock/unlock are instrumented.
 */
int fbtrace_init(void *mem, uint32_t mem_bytes, const struct fbtrace_port *port);
void fbtrace_enable(uint32_t mask); /* default after init: FBTRACE_ALL */
void fbtrace_header(void);          /* (re-)emit the header record */
void fbtrace_event_(const struct fbtrace_desc *d, unsigned n, uint32_t a0, uint32_t a1,
                    uint32_t a2, uint32_t a3);
void fbtrace_mark_(const struct fbtrace_desc *d);
uint32_t fbtrace_ring_read(struct fbtrace_ring *r, uint8_t *out, uint32_t max); /* reader side */

/* Called by code compiled with -finstrument-functions. */
void __cyg_profile_func_enter(void *fn, void *site) __attribute__((no_instrument_function));
void __cyg_profile_func_exit(void *fn, void *site) __attribute__((no_instrument_function));

#ifdef FBTRACE_DISABLE

#define FB_EVENT(...) ((void)0)
#define FB_MARK(name) ((void)0)

#else

/*
 * Number of arguments after the event name (0-4). 5 to 12 arguments expand
 * to the undeclared FB__TOO_MANY_ARGS_max_4, a compile-time error.
 */
#define FB__PICK(_0, _1, _2, _3, _4, _5, _6, _7, _8, _9, _10, _11, _12, n, ...) n
#define FB__NARGS(...)                                                                    \
  FB__PICK(__VA_ARGS__, FB__TOO_MANY_ARGS_max_4, FB__TOO_MANY_ARGS_max_4,                 \
           FB__TOO_MANY_ARGS_max_4, FB__TOO_MANY_ARGS_max_4, FB__TOO_MANY_ARGS_max_4,     \
           FB__TOO_MANY_ARGS_max_4, FB__TOO_MANY_ARGS_max_4, FB__TOO_MANY_ARGS_max_4, 4u, \
           3u, 2u, 1u, 0u, _)
/* The four argument slots after the name, padded with zeros. */
#define FB__ARGS4(name, a0, a1, a2, a3, ...) \
  (uint32_t)(a0), (uint32_t)(a1), (uint32_t)(a2), (uint32_t)(a3)
#define FB__ARGS(...) FB__ARGS4(__VA_ARGS__, 0, 0, 0, 0, 0)

#define FB__DESC(var, text)                                                         \
  static const struct fbtrace_desc var __attribute__((section(".fbtrace_desc"), used)) = { \
      text, __FILE__, __func__}

/* FB_EVENT(name, args...): record an event with 0-4 uint32_t arguments. */
#define FB_EVENT(...)                                                \
  do {                                                               \
    FB__DESC(fb__desc, #__VA_ARGS__);                                \
    fbtrace_event_(&fb__desc, FB__NARGS(__VA_ARGS__), FB__ARGS(__VA_ARGS__)); \
  } while (0)

/* FB_MARK(name): record a mark. */
#define FB_MARK(name)                     \
  do {                                    \
    FB__DESC(fb__desc, #name);            \
    fbtrace_mark_(&fb__desc);             \
  } while (0)

#endif /* FBTRACE_DISABLE */

#ifdef __cplusplus
}
#endif

#endif /* FBTRACE_H */
