/*
 * trace-sample port: fbtrace hooks and the POSIX-thread "RTOS" (port.h).
 * Built without -finstrument-functions: fbtrace hooks must not be traced.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#define _POSIX_C_SOURCE 200809L

#include "port.h"

#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include "fbtrace.h"

#define MAX_TASKS 8
#define MAX_EVENTS 8

struct os_event {
  pthread_cond_t cond;
};

static pthread_mutex_t cpu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t trace_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t names_lock = PTHREAD_MUTEX_INITIALIZER;
static struct {
  pthread_t thread;
  const char *name;
} names[MAX_TASKS];
static unsigned nnames;
static os_event events[MAX_EVENTS];
static unsigned nevents;
static os_event shutdown_ev = {PTHREAD_COND_INITIALIZER};
static int shutdown_flag;
static struct fbtrace_ring *ring;

/* ---- fbtrace hooks ---------------------------------------------------- */

static uint64_t port_time(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000000u + (uint64_t)ts.tv_nsec;
}

static uintptr_t port_context(void) { return (uintptr_t)pthread_self(); }

static const char *port_context_name(uintptr_t h) {
  const char *name = 0;
  unsigned i;
  pthread_mutex_lock(&names_lock);
  for (i = 0; i < nnames; i++)
    if ((uintptr_t)names[i].thread == h) name = names[i].name;
  pthread_mutex_unlock(&names_lock);
  return name;
}

/*
 * A real mutex: it alone serializes records between threads (fbtrace takes
 * it before its busy flag). The CPU mutex only keeps the schedule, and so the
 * call counts in expected-summary.json, the same every run.
 */
static uint32_t port_lock(void) {
  pthread_mutex_lock(&trace_lock);
  return 0;
}

static void port_unlock(uint32_t state) {
  (void)state;
  pthread_mutex_unlock(&trace_lock);
}

static const struct fbtrace_port port = {port_time,         1000000000u, port_context,
                                         port_context_name, port_lock,   port_unlock};

int port_trace_init(const char *path, uint32_t ring_bytes) {
  void *mem;
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
  if (fd < 0) return -1;
  if (ftruncate(fd, (off_t)ring_bytes) != 0) {
    close(fd);
    return -1;
  }
  mem = mmap(NULL, ring_bytes, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  close(fd);
  if (mem == MAP_FAILED) return -1;
  ring = (struct fbtrace_ring *)mem;
  return fbtrace_init(mem, ring_bytes, &port);
}

void port_wait_reader(uint32_t ms) {
  struct timespec nap = {0, 1000000L};
  uint32_t i;
  for (i = 0; i < ms && __atomic_load_n(&ring->tail, __ATOMIC_ACQUIRE) == 0; i++)
    nanosleep(&nap, NULL);
}

/* ---- tasks ------------------------------------------------------------ */

struct task {
  const char *name;
  void (*fn)(void);
};
static struct task tasks[MAX_TASKS];
static unsigned ntasks;

static void register_name(const char *name) {
  pthread_mutex_lock(&names_lock);
  if (nnames < MAX_TASKS) {
    names[nnames].thread = pthread_self();
    names[nnames].name = name;
    nnames++;
  }
  pthread_mutex_unlock(&names_lock);
}

void os_cpu_enter(const char *name) {
  register_name(name);
  pthread_mutex_lock(&cpu);
}

static void *task_main(void *arg) {
  struct task *t = (struct task *)arg;
  os_cpu_enter(t->name); /* named before its first traced call */
  t->fn();
  pthread_mutex_unlock(&cpu);
  return NULL;
}

void os_task_create(const char *name, void (*fn)(void)) {
  pthread_t th;
  struct task *t;
  if (ntasks == MAX_TASKS) return;
  t = &tasks[ntasks++];
  t->name = name;
  t->fn = fn;
  if (pthread_create(&th, NULL, task_main, t) == 0) pthread_detach(th);
}

os_event *os_event_create(void) {
  os_event *ev;
  if (nevents == MAX_EVENTS) return 0;
  ev = &events[nevents++];
  pthread_cond_init(&ev->cond, NULL);
  return ev;
}

void os_wait(os_event *ev) { pthread_cond_wait(&ev->cond, &cpu); }

void os_signal(os_event *ev) { pthread_cond_signal(&ev->cond); }

void os_wait_shutdown(void) {
  while (!shutdown_flag) os_wait(&shutdown_ev);
}

void os_shutdown(void) {
  shutdown_flag = 1;
  os_signal(&shutdown_ev);
}
