/*
 * A port hook compiled with -finstrument-functions, so it calls
 * __cyg_profile_func_enter/exit itself. Used by the recursion_guard and
 * instrumented_lock tests.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <stdint.h>

uint64_t inst_timestamp(void);
int inst_work(int x);
uint32_t inst_lock(void);
void inst_unlock(uint32_t state);

int inst_lock_depth, inst_lock_calls, inst_unlock_calls;

static uint64_t inst_clock = 5000;

/* Instrumented timestamp hook: its own enter/exit must not recurse. */
uint64_t inst_timestamp(void) { return inst_clock++; }

/* An ordinary instrumented function: produces one enter and one exit. */
int inst_work(int x) { return 2 * x + 1; }

/* Instrumented lock/unlock pair: must not recurse through the library. */
uint32_t inst_lock(void) {
  inst_lock_calls++;
  return (uint32_t)inst_lock_depth++;
}

void inst_unlock(uint32_t state) {
  inst_unlock_calls++;
  inst_lock_depth = (int)state;
}
