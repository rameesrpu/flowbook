/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "stack.h"

#include "fbtrace.h"

static void sm_set(struct sm *m, enum sm_state to) {
  enum sm_state from = m->state;
  FB_EVENT(sm_set, from, to);
  m->state = to;
}

void sm_reset(struct sm *m) { m->state = SM_IDLE; }

int sm_step(struct sm *m) {
  switch (m->state) {
  case SM_IDLE:
    sm_set(m, SM_CONNECTING);
    return 0;
  case SM_CONNECTING:
    sm_set(m, SM_CONNECTED);
    return 0;
  default:
    sm_set(m, SM_IDLE);
    return 1;
  }
}
