/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#ifndef APP_H
#define APP_H

#include <stdint.h>

/* Requests the app posts; main sets it from argv before the tasks start (default 50). */
extern uint32_t app_requests;

/* Task body: posts app_requests requests, then returns. */
void app_task(void);
/* Stack callback, once per request; after the last, shuts the system down once disp is done too. */
void app_on_done(uint32_t id, uint32_t status);
/* Called by the disp task after its last message; shuts down once the stack is done too. */
void app_disp_done(void);

#endif /* APP_H */
