/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "stack.h"

void mbox_init(struct mbox *mb) {
  mb->head = 0;
  mb->count = 0;
  mb->not_empty = os_event_create();
  mb->not_full = os_event_create();
}

void mbox_post(struct mbox *mb, const struct req *r) {
  while (mb->count == MBOX_SLOTS) os_wait(mb->not_full);
  mb->slot[(mb->head + mb->count) % MBOX_SLOTS] = *r;
  mb->count++;
  os_signal(mb->not_empty);
}

void mbox_fetch(struct mbox *mb, struct req *r) {
  while (mb->count == 0) os_wait(mb->not_empty);
  *r = mb->slot[mb->head];
  mb->head = (mb->head + 1) % MBOX_SLOTS;
  mb->count--;
  os_signal(mb->not_full);
}
