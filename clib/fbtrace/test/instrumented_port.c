/*
 * A port hook compiled with -finstrument-functions, so it calls
 * __cyg_profile_func_enter/exit itself. Used by the recursion_guard test.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <stdint.h>

uint64_t inst_timestamp(void);
int inst_work(int x);

static uint64_t inst_clock = 5000;

/* Instrumented timestamp hook: its own enter/exit must not recurse. */
uint64_t inst_timestamp(void) { return inst_clock++; }

/* An ordinary instrumented function: produces one enter and one exit. */
int inst_work(int x) { return 2 * x + 1; }
