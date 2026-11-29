/*
 * trace-sample <ring-file> [ring-bytes=1048576] [wait-reader-ms=0] [requests=50]
 *
 * Maps <ring-file> as the fbtrace ring, starts the stack, app and disp tasks and
 * exits once both the stack's last callback and disp's last message are done.
 * With wait-reader-ms, waits that long
 * for a reader (fbtrace-drain) to attach before starting. The app posts
 * <requests> requests (at least 1).
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "app/app.h"
#include "disp/disp.h"
#include "fbtrace.h"
#include "port.h"
#include "stack/stack.h"

static void system_start(void) {
  stack_init();
  disp_init();
  os_task_create("stack", stack_task);
  os_task_create("app", app_task);
  os_task_create("disp", disp_task);
  FB_MARK(startup_done);
}

/* Not traced: it runs before the ring exists. */
__attribute__((no_instrument_function)) int main(int argc, char **argv) {
  uint32_t ring_bytes = argc > 2 ? (uint32_t)strtoul(argv[2], NULL, 0) : 1048576u;
  uint32_t wait_ms = argc > 3 ? (uint32_t)strtoul(argv[3], NULL, 0) : 0u;
  if (argc > 4) app_requests = (uint32_t)strtoul(argv[4], NULL, 0);
  if (argc < 2 || app_requests == 0) {
    fprintf(stderr, "usage: trace-sample <ring-file> [ring-bytes] [wait-reader-ms] [requests]\n");
    return 2;
  }
  if (port_trace_init(argv[1], ring_bytes) != 0) {
    fprintf(stderr, "error: cannot set up the ring in %s\n", argv[1]);
    return 1;
  }
  if (wait_ms) port_wait_reader(wait_ms);
  os_cpu_enter("main");
  system_start();
  os_wait_shutdown();
  return 0; /* the tasks are blocked, so nothing is mid-record */
}
