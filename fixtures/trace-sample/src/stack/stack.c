/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "stack.h"

static struct mbox inbox;
static struct sm conn;
static stack_done_fn done_cb;

void stack_init(void) {
  mbox_init(&inbox);
  sm_reset(&conn);
}

void stack_register(stack_done_fn cb) { done_cb = cb; }

void stack_post(uint32_t id, uint32_t kind) {
  struct req r;
  r.id = id;
  r.kind = kind;
  mbox_post(&inbox, &r);
}

/* Runs the connection through one full cycle, then reports to the app. */
static void stack_handle(const struct req *r) {
  while (!sm_step(&conn)) {
  }
  if (done_cb) done_cb(r->id, 0);
}

void stack_task(void) {
  struct req r;
  for (;;) {
    mbox_fetch(&inbox, &r);
    stack_handle(&r);
  }
}
