/*
 * trace-sample dispatcher: a task that fetches requests from its own mailbox
 * and dispatches them inline (no per-iteration wrapper function) to one of
 * four handlers chosen by a hash of the request id.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#ifndef DISP_H
#define DISP_H

#include <stdint.h>

void disp_init(void);
/* Queues a request for the disp task (called from other tasks). */
void disp_post(uint32_t id);
/* Task body: never returns; reports to the app after app_requests requests. */
void disp_task(void);

#endif /* DISP_H */
