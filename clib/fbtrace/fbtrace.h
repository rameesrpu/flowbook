/*
 * fbtrace: a tiny trace recorder for Flowbook. Writes capture format v1
 * (see FORMAT.md) into a lock-free single-producer ring in memory.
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
 * Hooks must not be instrumented (build them without -finstrument-functions
 * or mark them __attribute__((no_instrument_function))). The library holds a
 * single busy flag while it runs: a record made while it is held (by a hook
 * that is instrumented anyway, an ISR that preempts the library, or another
 * core) is skipped and counted as a drop, so it never recurses or corrupts
 * the ring. lock/unlock should mask interrupts so ISR records are not lost.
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

/* Ring header (32 bytes), followed by `size` data bytes. */
struct fbtrace_ring {
  uint32_t magic, version, size, head, tail, dropped, reserved[2];
  uint8_t data[];
};

extern const char fbtrace_build_id[]; /* defined by the user's build */

/* mem: 4-byte aligned, at least 32 + FBTRACE_MAX_FRAME bytes. Returns 0 or -1. */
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
