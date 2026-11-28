/*
 * trace-sample: a tiny "RTOS" on POSIX threads. Not instrumented.
 *
 * The tasks share one CPU, modelled as a mutex: a task runs only while it
 * holds the CPU and gives it up only when it blocks (os_wait). So, as on a
 * single-core target, only one task executes traced code at a time.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Ramees Puzakkal
 */
#ifndef PORT_H
#define PORT_H

#include <stdint.h>

typedef struct os_event os_event;

/* Maps <path> (created, ring_bytes long) and starts tracing into it. 0 or -1. */
int port_trace_init(const char *path, uint32_t ring_bytes);
/* Waits up to ms milliseconds for a reader to consume from the ring. */
void port_wait_reader(uint32_t ms);

/* The calling thread becomes task <name> and takes the CPU. */
void os_cpu_enter(const char *name);
/* Starts task <name> running fn (it waits for the CPU before calling fn). */
void os_task_create(const char *name, void (*fn)(void));

os_event *os_event_create(void);
/* Gives up the CPU until ev is signalled, then takes it back. */
void os_wait(os_event *ev);
void os_signal(os_event *ev);

/* Gives up the CPU until os_shutdown is called. */
void os_wait_shutdown(void);
void os_shutdown(void);

#endif /* PORT_H */
