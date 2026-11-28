/*
 * Compiled with -DFBTRACE_DISABLE: the macros must compile to nothing.
 * Used by the disabled_macros test.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "fbtrace.h"

int disabled_emit(void);

int disabled_emit(void) {
  FB_EVENT(x, 1u);
  FB_MARK(y);
  return 0;
}
