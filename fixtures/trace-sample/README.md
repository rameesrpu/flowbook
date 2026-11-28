# trace-sample

A synthetic, buildable C program in the shape of a small RTOS protocol stack, instrumented with
[fbtrace](../../clib/fbtrace). It is the fixture for the end-to-end trace tests
(`packages/trace/src/e2e.test.ts`).

- `src/app` — task `app`: registers `app_on_done` with the stack and posts 50 requests
  (`FB_EVENT(req_post, id, kind)`).
- `src/stack` — task `stack`: fetches requests from a mailbox (`mbox.c`), steps the connection
  state machine IDLE → CONNECTING → CONNECTED → IDLE per request (`sm.c`,
  `FB_EVENT(sm_set, from, to)`) and calls the app back.
- `src/main.c` — starts both tasks, then `FB_MARK(startup_done)`; exits after the 50th callback.
- `src/port.c` — not instrumented: the fbtrace port hooks and a tiny "RTOS" on POSIX threads. The
  port's `lock`/`unlock` are a mutex, which is all fbtrace needs to record from several threads.
  The tasks also share one CPU (a mutex they give up only when they block), so the schedule and the
  function call counts are the same every run (`expected-summary.json`).

```sh
./build.sh build                  # build/trace-sample, build/fbtrace-drain, ./compile_commands.json
build/trace-sample build/ring     # [ring-bytes=1048576] [wait-reader-ms=0]
pnpm flowbook trace decode build/ring --elf build/trace-sample --root fixtures/trace-sample
```

The binary is linked without PIE so ELF addresses match the traced ones. `.flowbook/config.jsonl`
holds only the config and an `instance` record (`req_post` keyed by `id`).
