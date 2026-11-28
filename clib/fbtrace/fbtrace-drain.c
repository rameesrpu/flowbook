/*
 * fbtrace-drain: maps an fbtrace ring (see FORMAT.md) from shared memory and
 * drains it continuously into a capture file. Accepts harness commands on a
 * FIFO. Build: cc -std=c99 -D_POSIX_C_SOURCE=200809L -DFBTRACE_READER_ONLY \
 *                 fbtrace-drain.c fbtrace.c -o fbtrace-drain
 *
 *   fbtrace-drain --mem <path> [--offset <hex>] --size <bytes> --out <capture>
 *                 [--control <fifo>] [--sync-ms <n>=1000] [--poll-us <n>=200]
 *
 * <path> is /dev/mem on a SoC (opened O_SYNC) or any file. --offset (hex)
 * must be 4-byte aligned; --size is the whole ring including its 32-byte
 * header. The ring is read with aligned 32-bit loads only. Control lines:
 * "mark <text>", "cut <path>", "stop". SIGTERM/SIGINT behave like "stop".
 * Every output file gets a "dropped <n>" hostmark (the ring's dropped total)
 * after its header and another one at its end. When the target re-initialises
 * the ring (a new generation at offset 24, or head moving backwards) the
 * drain resyncs and keeps writing to the current file. Exit 0 on a clean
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
#define MIN_DATA (2u * FBTRACE_MAX_FRAME)
#define K_HEADER 1
#define K_HOSTMARK 8
#define MARK_TEXT_MAX 64
#define CHUNK 4096

static struct fbtrace_ring *ring;
static uint32_t map_data; /* data bytes mapped after the header */
static uint32_t size, tail, gen, last_dropped;
static int out_fd = -1;
static int start_mark; /* write the "dropped" hostmark after the next frame */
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

/* ---- ring access: aligned 32-bit loads only (safe on /dev/mem) -------- */

static uint32_t ld(const uint32_t *p) { return __atomic_load_n(p, __ATOMIC_ACQUIRE); }

/* Copies n stream bytes from position pos. size is a multiple of 4, so no word wraps. */
static void copy_words(uint32_t pos, uint8_t *out, uint32_t n) {
  const volatile uint32_t *w = (const volatile uint32_t *)(void *)ring->data;
  while (n) {
    uint32_t off = pos & (size - 1), b = off & 3u;
    uint32_t v = w[off >> 2];
    uint8_t bytes[4];
    memcpy(bytes, &v, 4); /* memory order: the ring's bytes as stored */
    for (; b < 4 && n; b++, n--, pos++) *out++ = bytes[b];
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

/* Writes a hostmark frame at the current position (caller is at a frame boundary). */
static void write_hostmark(const char *text, size_t len) {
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
  write_all(out_fd, frame, cobs_frame(payload, n, frame));
}

static void write_dropped(uint32_t n) {
  char text[32];
  int len = snprintf(text, sizeof text, "dropped %u", n);
  write_hostmark(text, (size_t)len);
}

/* ---- ring draining ---------------------------------------------------- */

/* Tracks one byte; returns 1 when it ends a frame. Caches the last header frame. */
static int track(uint8_t c) {
  if (c == 0) {
    /* COBS code > 1 means payload byte 0 (the kind) follows the code. */
    if (!fover && flen >= 2 && fbuf[0] > 1 && (fbuf[1] & 0x0F) == K_HEADER) {
      memcpy(header, fbuf, flen);
      header[flen] = 0;
      hlen = flen + 1;
    }
    flen = 0;
    fover = 0;
    return 1;
  }
  if (flen < sizeof fbuf)
    fbuf[flen++] = c;
  else
    fover = 1;
  return 0;
}

/* Writes drained bytes, putting a pending "dropped" hostmark after the first frame. */
static void emit(const uint8_t *p, uint32_t n) {
  uint32_t i, from = 0;
  for (i = 0; i < n; i++) {
    if (track(p[i]) && start_mark) {
      write_all(out_fd, p + from, i + 1 - from);
      from = i + 1;
      start_mark = 0;
      write_dropped(ld(&ring->dropped));
    }
  }
  write_all(out_fd, p + from, n - from);
}

/* Validates the ring's size against the mapping; 0 if unusable. */
static int size_ok(uint32_t sz) {
  return sz >= MIN_DATA && (sz & (sz - 1)) == 0 && sz <= map_data;
}

/*
 * Starts reading the ring's current generation from its tail. Returns 0 if
 * the target was re-initialising meanwhile (try again later).
 */
static int attach(void) {
  uint32_t g = ld(&ring->generation), sz = ld(&ring->size), t = ld(&ring->tail);
  uint32_t h = ld(&ring->head);
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
  if (ld(&ring->magic) != RING_MAGIC || ld(&ring->generation) != g) return 0;
  if (!size_ok(sz)) {
    fprintf(stderr, "error: ring size %u does not fit the mapping (%u data bytes)\n", sz,
            map_data);
    exit(2);
  }
  gen = g;
  size = sz;
  tail = t;
  if (h - t > sz) { /* a stale tail: this generation's stream starts at 0 */
    tail = 0;
    __atomic_store_n(&ring->tail, tail, __ATOMIC_RELEASE);
  }
  last_dropped = ld(&ring->dropped);
  return 1;
}

static int need_attach = 1;

/* The target re-initialised the ring: close the old run, follow the new one. */
static void resync(void) {
  static const uint8_t zero = 0;
  if (flen || fover) { /* end the old generation's partial frame (decodes as corrupt) */
    write_all(out_fd, &zero, 1);
    flen = 0;
    fover = 0;
  }
  write_dropped(last_dropped); /* the old generation's final total */
  start_mark = 1;              /* and the new one's, after its header */
  need_attach = 1;
}

static uint32_t drain_once(void) {
  uint8_t chunk[CHUNK];
  uint32_t head, n;
  if (ld(&ring->magic) != RING_MAGIC) { /* (re-)initialisation in progress */
    /* Re-attach afterwards even if the generation restarts at the same value (a reboot). */
    if (!need_attach) resync();
    return 0;
  }
  if (need_attach) {
    if (!attach()) return 0;
    need_attach = 0;
  }
  if (ld(&ring->generation) != gen) {
    resync();
    return 0;
  }
  head = ld(&ring->head);
  n = head - tail;
  if (n > size) { /* head moved backwards: a restart that kept the generation */
    resync();
    return 0;
  }
  if (n > CHUNK) n = CHUNK;
  if (!n) return 0;
  copy_words(tail, chunk, n);
  __atomic_thread_fence(__ATOMIC_ACQUIRE);
  /* Re-initialised while copying: these bytes may be torn; the next call resyncs. */
  if (ld(&ring->magic) != RING_MAGIC || ld(&ring->generation) != gen) return 0;
  tail += n;
  __atomic_store_n(&ring->tail, tail, __ATOMIC_RELEASE);
  last_dropped = ld(&ring->dropped);
  emit(chunk, n);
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
  finish_frame();
  write_hostmark(text, len);
}

/* Ends the current file: its last record is the ring's dropped total. */
static uint32_t close_file(void) {
  uint32_t n;
  finish_frame();
  start_mark = 0;
  n = ld(&ring->dropped);
  write_dropped(n);
  return n;
}

static void cut(const char *path) {
  uint32_t n;
  int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) {
    fprintf(stderr, "error: cannot open %s: %s\n", path, strerror(errno));
    return; /* keep writing to the current file */
  }
  n = close_file();
  close(out_fd);
  out_fd = fd;
  if (hlen) {
    write_all(out_fd, header, hlen);
    write_dropped(n);
  } else {
    start_mark = 1;
  }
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
  const char *mem_path = NULL, *out_path = NULL, *ctl_path = NULL, *argv_offset = "";
  unsigned long long offset = 0, bytes = 0, sync_ms = 1000, poll_us = 200;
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
    else if (strcmp(a, "--offset") == 0) offset = strtoull(argv_offset = v, NULL, 16);
    else if (strcmp(a, "--size") == 0) bytes = strtoull(v, NULL, 0);
    else if (strcmp(a, "--out") == 0) out_path = v;
    else if (strcmp(a, "--control") == 0) ctl_path = v;
    else if (strcmp(a, "--sync-ms") == 0) sync_ms = strtoull(v, NULL, 10);
    else if (strcmp(a, "--poll-us") == 0) poll_us = strtoull(v, NULL, 10);
    else die(2, "unknown option", a);
    i++;
  }
  if (!mem_path || !out_path || bytes < RING_HEADER + MIN_DATA)
    die(2, "usage: fbtrace-drain --mem <path> [--offset <hex>] --size <bytes> --out <capture> "
           "[--control <fifo>] [--sync-ms <n>] [--poll-us <n>]",
        NULL);
  if (offset & 3u) die(2, "--offset must be 4-byte aligned:", argv_offset);
  if (bytes > 0xFFFFFFFFull) die(2, "--size too large", NULL);

  mem_fd = open(mem_path, O_RDWR | O_SYNC);
  if (mem_fd < 0) die(1, "cannot open", mem_path);
  if (fstat(mem_fd, &st) == 0 && S_ISREG(st.st_mode) &&
      (unsigned long long)st.st_size < offset + bytes) {
    fprintf(stderr, "error: no fbtrace ring at %s+0x%llx (file too small)\n", mem_path, offset);
    return 2;
  }
  map_off = offset & ~((unsigned long long)page - 1);
  delta = offset - map_off;
  map = mmap(NULL, delta + bytes, PROT_READ | PROT_WRITE, MAP_SHARED, mem_fd, (off_t)map_off);
  if (map == MAP_FAILED) die(1, "mmap failed:", strerror(errno));
  ring = (struct fbtrace_ring *)(map + delta);

  map_data = (uint32_t)(bytes - RING_HEADER);

  if (ld(&ring->magic) != RING_MAGIC) {
    fprintf(stderr, "error: no fbtrace ring at %s+0x%llx\n", mem_path, offset);
    return 2;
  }
  if (!size_ok(ld(&ring->size))) {
    fprintf(stderr, "error: ring size %u does not fit --size %llu\n", ld(&ring->size), bytes);
    return 2;
  }
  if (ld(&ring->size) != map_data)
    fprintf(stderr, "warning: using the ring's own size %u (--size implies %u)\n",
            ld(&ring->size), map_data);

  out_fd = open(out_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  if (out_fd < 0) die(1, "cannot open", out_path);
  start_mark = 1; /* after the first frame (normally the header) */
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
  close_file();
  close(out_fd);
  return 0;
}
