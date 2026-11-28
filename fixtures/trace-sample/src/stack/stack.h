/*
 * trace-sample stack: a mailbox, a connection state machine and the stack
 * task that drives them. Compiled with -finstrument-functions.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#ifndef STACK_H
#define STACK_H

#include <stdint.h>

#include "../port.h"

/* ---- mailbox (mbox.c) ------------------------------------------------- */

#define MBOX_SLOTS 8

struct req {
  uint32_t id;
  uint32_t kind;
};

struct mbox {
  struct req slot[MBOX_SLOTS];
  uint32_t head, count;
  os_event *not_empty, *not_full;
};

void mbox_init(struct mbox *mb);
/* Blocks while the mailbox is full. */
void mbox_post(struct mbox *mb, const struct req *r);
/* Blocks while the mailbox is empty. */
void mbox_fetch(struct mbox *mb, struct req *r);

/* ---- state machine (sm.c) --------------------------------------------- */

enum sm_state { SM_IDLE, SM_CONNECTING, SM_CONNECTED };

struct sm {
  enum sm_state state;
};

void sm_reset(struct sm *m);
/* One transition: IDLE -> CONNECTING -> CONNECTED -> IDLE. Returns 1 back at IDLE. */
int sm_step(struct sm *m);

/* ---- stack (stack.c) -------------------------------------------------- */

typedef void (*stack_done_fn)(uint32_t id, uint32_t status);

void stack_init(void);
void stack_register(stack_done_fn cb);
/* Queues a request for the stack task (called from other tasks). */
void stack_post(uint32_t id, uint32_t kind);
/* Task body: never returns. */
void stack_task(void);

#endif /* STACK_H */
