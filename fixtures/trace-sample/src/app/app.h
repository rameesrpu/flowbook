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
/* Stack callback, once per request; shuts the system down after the last. */
void app_on_done(uint32_t id, uint32_t status);

#endif /* APP_H */
