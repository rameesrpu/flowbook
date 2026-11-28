/*
 * Test producer for fbtrace-drain: maps a file as the ring (argv[1], 64 KiB),
 * waits until a reader has consumed something, then emits argv[2] events
 * FB_EVENT(p_ev, i). Prints "1000" once it has emitted 1000 events. With
 * argv[3] = "reinit" it then waits for the reader to catch up, calls
 * fbtrace_init on the same ring again (a target restart) and continues.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include "fbtrace.h"

#define RING_BYTES 65536u

const char fbtrace_build_id[] = "producer-test";

static uint64_t port_time(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000000u + (uint64_t)ts.tv_nsec;
}

static uintptr_t port_ctx(void) { return 1; }

static void sleep_ms(long ms) {
  struct timespec ts;
  ts.tv_sec = 0;
  ts.tv_nsec = ms * 1000000L;
  nanosleep(&ts, NULL);
}

int main(int argc, char **argv) {
  static const struct fbtrace_port port = {port_time, 1000000000u, port_ctx, 0, 0, 0};
  struct fbtrace_ring *ring;
  long n, i, i2;
  int fd;

  if (argc < 3) {
    fprintf(stderr, "usage: producer <ring-file> <events> [reinit]\n");
    return 2;
  }
  n = atol(argv[2]);
  fd = open(argv[1], O_RDWR | O_CREAT, 0600);
  if (fd < 0 || ftruncate(fd, RING_BYTES) != 0) return 1;
  ring = mmap(NULL, RING_BYTES, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (ring == MAP_FAILED) return 1;
  if (fbtrace_init(ring, RING_BYTES, &port) != 0) return 1;

  /* Wait for a reader to attach (it consumes the header), at most 10 s. */
  for (i = 0; i < 10000 && __atomic_load_n(&ring->tail, __ATOMIC_ACQUIRE) == 0; i++) sleep_ms(1);

  for (i = 0; i < n; i++) {
    FB_EVENT(p_ev, (uint32_t)i);
    if (i + 1 == 1000) {
      printf("1000\n");
      fflush(stdout);
      sleep_ms(100); /* leave the harness time to send commands mid-run */
      if (argc > 3 && strcmp(argv[3], "reinit") == 0) {
        for (i2 = 0; i2 < 10000 && __atomic_load_n(&ring->tail, __ATOMIC_ACQUIRE) !=
                                       __atomic_load_n(&ring->head, __ATOMIC_ACQUIRE);
             i2++)
          sleep_ms(1);
        if (fbtrace_init(ring, RING_BYTES, &port) != 0) return 1;
      }
    }
    if ((i + 1) % 100 == 0) sleep_ms(1);
  }
  return 0;
}
