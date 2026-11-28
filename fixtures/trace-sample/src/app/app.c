/*
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include "app.h"

#include "../stack/stack.h"
#include "fbtrace.h"

static uint32_t done_count;

static uint32_t app_kind(uint32_t id) { return id % 3u; }

void app_on_done(uint32_t id, uint32_t status) {
  (void)id;
  (void)status;
  if (++done_count == APP_REQUESTS) os_shutdown();
}

void app_task(void) {
  uint32_t id;
  stack_register(app_on_done);
  for (id = 1; id <= APP_REQUESTS; id++) {
    uint32_t kind = app_kind(id);
    FB_EVENT(req_post, id, kind);
    stack_post(id, kind);
  }
}
