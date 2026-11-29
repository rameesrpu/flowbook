/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "disp.h"

#include "../app/app.h"
#include "../stack/stack.h"

static struct mbox inbox;
static uint32_t counters[4];
static uint32_t replies;

static uint32_t disp_op(uint32_t id) { return (id * 2654435761u) >> 30; } /* 0..3, irregular */

void disp_init(void) { mbox_init(&inbox); }

void disp_post(uint32_t id) {
  struct req r;
  r.id = id;
  r.kind = disp_op(id);
  mbox_post(&inbox, &r);
}

static void disp_reply(uint32_t id) { replies += id; }

static void disp_on_read(uint32_t id) { counters[0] += id; }

static void disp_on_write(uint32_t id) {
  counters[1] += id;
  disp_reply(id);
}

static void disp_on_status(uint32_t id) { counters[2] += id; }

static void disp_on_reset(uint32_t id) { counters[3] += id; }

void disp_task(void) {
  struct req m;
  uint32_t n = 0;
  for (;;) {
    mbox_fetch(&inbox, &m);
    switch (m.kind) {
      case 0: disp_on_read(m.id); break;
      case 1: disp_on_write(m.id); break;
      case 2: disp_on_status(m.id); break;
      default: disp_on_reset(m.id); break;
    }
    if (++n == app_requests) app_disp_done();
  }
}
