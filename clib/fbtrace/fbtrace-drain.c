/*
 * fbtrace-drain: maps an fbtrace ring (see FORMAT.md) from shared memory and
 * drains it continuously into a capture file. Accepts harness commands on a
 * FIFO. Build: cc -std=c99 -D_POSIX_C_SOURCE=200809L -DFBTRACE_READER_ONLY \
 *                 fbtrace-drain.c fbtrace.c -o fbtrace-drain
 *
 *   fbtrace-drain --mem <path> [--offset <hex>] --size <bytes> --out <capture>
 *                 [--control <fifo>] [--sync-ms <n>=1000] [--poll-us <n>=200]
 *
 * <path> is /dev/mem on a SoC (opened O_SYNC) or any file. --size is the
 * whole ring including its 32-byte header. Control lines: "mark <text>",
 * "cut <path>", "stop". SIGTERM/SIGINT behave like "stop". Exit 0 on a clean
 * stop, 2 if there is no usable ring, 1 on other errors.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include "fbtrace.h"

#define RING_MAGIC 0x52544246u
#define RING_HEADER 32u
#define K_HEADER 1
#define K_HOSTMARK 8
#define MARK_TEXT_MAX 64
#define CHUNK 4096

static struct fbtrace_ring *ring;
static int out_fd = -1;
static volatile sig_atomic_t stop_flag;

/* Frame tracking over the bytes read so far (a read may end mid-frame). */
static uint8_t fbuf[FBTRACE_MAX_FRAME + 32];
static size_t flen;
static int fover;
static uint8_t header[sizeof fbuf];
static size_t hlen;

static void on_signal(int sig) {
  (void)sig;
  stop_flag = 1;
}

static void die(int code, const char *msg, const char *arg) {
  fprintf(stderr, "error: %s%s%s\n", msg, arg ? " " : "", arg ? arg : "");
  exit(code);
}

static void write_all(int fd, const uint8_t *p, size_t n) {
  while (n) {
    ssize_t w = write(fd, p, n);
    if (w < 0) {
      if (errno == EINTR) continue;
      die(1, "write failed:", strerror(errno));
    }
    p += w;
    n -= (size_t)w;
  }
}

/* ---- host marks ------------------------------------------------------- */

static size_t put_varint(uint8_t *p, uint64_t v) {
  size_t n = 0;
  while (v >= 0x80) {
    p[n++] = (uint8_t)(v | 0x80);
    v >>= 7;
  }
  p[n++] = (uint8_t)v;
  return n;
}

/* Standard COBS plus the 0x00 terminator (same as the library's encoder). */
static size_t cobs_frame(const uint8_t *in, size_t n, uint8_t *out) {
  size_t code_at = 0, o = 1, i;
  uint8_t code = 1;
  for (i = 0; i < n; i++) {
    if (in[i] == 0) {
      out[code_at] = code;
      code_at = o++;
      code = 1;
    } else {
      out[o++] = in[i];
      if (++code == 0xFF) {
        out[code_at] = code;
        code_at = o++;
        code = 1;
      }
    }
  }
  out[code_at] = code;
  out[o++] = 0;
  return o;
}

/* ---- ring draining ---------------------------------------------------- */

static void track(const uint8_t *p, size_t n) {
  size_t i;
  for (i = 0; i < n; i++) {
    if (p[i] == 0) {
      /* COBS code > 1 means payload byte 0 (the kind) follows the code. */
      if (!fover && flen >= 2 && fbuf[0] > 1 && (fbuf[1] & 0x0F) == K_HEADER) {
        memcpy(header, fbuf, flen);
        header[flen] = 0;
        hlen = flen + 1;
      }
      flen = 0;
      fover = 0;
    } else if (flen < sizeof fbuf) {
      fbuf[flen++] = p[i];
    } else {
      fover = 1;
    }
  }
}

static uint32_t drain_once(void) {
  uint8_t chunk[CHUNK];
  uint32_t n = fbtrace_ring_read(ring, chunk, sizeof chunk);
  if (n) {
    write_all(out_fd, chunk, n);
    track(chunk, n);
  }
  return n;
}

static void drain_all(void) {
  while (drain_once()) {
  }
}

/* The producer publishes whole frames, so more bytes complete a partial one. */
static void finish_frame(void) {
  while (flen || fover) {
    if (!drain_once()) break;
  }
}

static void hostmark(const char *text, size_t len) {
  uint8_t payload[2 + 10 + MARK_TEXT_MAX], frame[sizeof payload + 4];
  struct timespec ts;
  size_t n = 0;
  if (len > MARK_TEXT_MAX) len = MARK_TEXT_MAX;
  clock_gettime(CLOCK_REALTIME, &ts);
  payload[n++] = K_HOSTMARK;
  n += put_varint(payload + n, (uint64_t)ts.tv_sec * 1000000000u + (uint64_t)ts.tv_nsec);
  n += put_varint(payload + n, len);
  memcpy(payload + n, text, len);
  n += len;
  finish_frame();
  write_all(out_fd, frame, cobs_frame(payload, n, frame));
}

static void cut(const char *path) {
  int fd;
  finish_frame();
  fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) {
    fprintf(stderr, "error: cannot open %s: %s\n", path, strerror(errno));
    return; /* keep writing to the current file */
  }
  close(out_fd);
  out_fd = fd;
  if (hlen) write_all(out_fd, header, hlen);
}

/* ---- control FIFO ------------------------------------------------------ */

static void command(char *line) {
  size_t n = strlen(line);
  while (n && (line[n - 1] == '\r' || line[n - 1] == ' ')) line[--n] = 0;
  if (strcmp(line, "stop") == 0) {
    stop_flag = 1;
  } else if (strncmp(line, "mark ", 5) == 0) {
    hostmark(line + 5, n - 5);
  } else if (strncmp(line, "cut ", 4) == 0 && n > 4) {
    cut(line + 4);
  } else if (n) {
    fprintf(stderr, "warning: unknown control line: %s\n", line);
  }
}

static void poll_control(int fd) {
  static char buf[1024];
  static size_t len;
  static int skipping;
  ssize_t r;
  char *nl;
  if (fd < 0) return;
  while ((r = read(fd, buf + len, sizeof buf - len - 1)) > 0) {
    len += (size_t)r;
    buf[len] = 0;
    while ((nl = memchr(buf, '\n', len)) != NULL) {
      *nl = 0;
      if (skipping) skipping = 0;
      else command(buf);
      len -= (size_t)(nl - buf) + 1;
      memmove(buf, nl + 1, len);
      buf[len] = 0;
    }
    if (len >= sizeof buf - 1) { /* overlong line: drop it */
      len = 0;
      skipping = 1;
    }
  }
}

/* ---- main --------------------------------------------------------------- */

static uint64_t mono_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
}

int main(int argc, char **argv) {
  const char *mem_path = NULL, *out_path = NULL, *ctl_path = NULL;
  unsigned long long offset = 0, size = 0, sync_ms = 1000, poll_us = 200;
  long page = sysconf(_SC_PAGESIZE);
  unsigned long long map_off, delta;
  struct sigaction sa;
  struct stat st;
  uint8_t *map;
  int mem_fd, ctl_fd = -1, i;
  uint64_t next_sync;

  for (i = 1; i < argc; i++) {
    const char *a = argv[i], *v = i + 1 < argc ? argv[i + 1] : NULL;
    if (!v) die(2, "missing value for", a);
    if (strcmp(a, "--mem") == 0) mem_path = v;
    else if (strcmp(a, "--offset") == 0) offset = strtoull(v, NULL, 16);
    else if (strcmp(a, "--size") == 0) size = strtoull(v, NULL, 0);
    else if (strcmp(a, "--out") == 0) out_path = v;
    else if (strcmp(a, "--control") == 0) ctl_path = v;
    else if (strcmp(a, "--sync-ms") == 0) sync_ms = strtoull(v, NULL, 10);
    else if (strcmp(a, "--poll-us") == 0) poll_us = strtoull(v, NULL, 10);
    else die(2, "unknown option", a);
    i++;
  }
  if (!mem_path || !out_path || size < RING_HEADER + FBTRACE_MAX_FRAME)
    die(2, "usage: fbtrace-drain --mem <path> [--offset <hex>] --size <bytes> --out <capture> "
           "[--control <fifo>] [--sync-ms <n>] [--poll-us <n>]",
        NULL);

  mem_fd = open(mem_path, O_RDWR | O_SYNC);
  if (mem_fd < 0) die(1, "cannot open", mem_path);
  if (fstat(mem_fd, &st) == 0 && S_ISREG(st.st_mode) &&
      (unsigned long long)st.st_size < offset + size) {
    fprintf(stderr, "error: no fbtrace ring at %s+0x%llx (file too small)\n", mem_path, offset);
    return 2;
  }
  map_off = offset & ~((unsigned long long)page - 1);
  delta = offset - map_off;
  map = mmap(NULL, delta + size, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, (off_t)map_off);
  if (map == MAP_FAILED) die(1, "mmap failed:", strerror(errno));
  ring = (struct fbtrace_ring *)(map + delta);

  if (__atomic_load_n(&ring->magic, __ATOMIC_ACQUIRE) != RING_MAGIC) {
    fprintf(stderr, "error: no fbtrace ring at %s+0x%llx\n", mem_path, offset);
    return 2;
  }
  if (ring->size != size - RING_HEADER) {
    if (ring->size == 0 || (ring->size & (ring->size - 1)) != 0 ||
        (unsigned long long)ring->size > size - RING_HEADER) {
      fprintf(stderr, "error: ring size %u does not fit --size %llu\n", ring->size, size);
      return 2;
    }
    fprintf(stderr, "warning: using the ring's own size %u (--size implies %llu)\n", ring->size,
            size - RING_HEADER);
  }

  out_fd = open(out_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (out_fd < 0) die(1, "cannot open", out_path);
  if (ctl_path) {
    ctl_fd = open(ctl_path, O_RDWR | O_NONBLOCK); /* RDWR: no EOF when writers leave */
    if (ctl_fd < 0) die(1, "cannot open", ctl_path);
  }

  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_signal;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);

  next_sync = mono_ms() + sync_ms;
  while (!stop_flag) {
    struct timespec nap;
    drain_all();
    poll_control(ctl_fd);
    if (sync_ms && mono_ms() >= next_sync) {
      hostmark("sync", 4);
      next_sync = mono_ms() + sync_ms;
    }
    nap.tv_sec = (time_t)(poll_us / 1000000u);
    nap.tv_nsec = (long)(poll_us % 1000000u) * 1000L;
    nanosleep(&nap, NULL);
  }
  drain_all();
  finish_frame();
  close(out_fd);
  return 0;
}
