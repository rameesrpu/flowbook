# trace-sample

A synthetic, buildable C program in the shape of a small RTOS protocol stack, instrumented with
[fbtrace](../../clib/fbtrace). It is the fixture for the end-to-end trace tests
(`packages/trace/src/e2e.test.ts`, `reference.e2e.test.ts`).

- `src/app` — task `app`: registers `app_on_done` with the stack and posts the requests (50 by
  default, `FB_EVENT(req_post, id, kind)`).
- `src/stack` — task `stack`: fetches requests from a mailbox (`mbox.c`), steps the connection
  state machine IDLE → CONNECTING → CONNECTED → IDLE per request (`sm.c`,
  `FB_EVENT(sm_set, from, to)`) and calls the app back.
- `src/disp` — task `disp`: fetches the same requests from its own mailbox and dispatches them
  inline (a `for (;;)` with `mbox_fetch` then a `switch`, no per-iteration wrapper function) to one of four handlers
  chosen by a hash of the id. It tells the app when it is done; shutdown waits for both it and the
  stack.
- `src/main.c` — starts the tasks, then `FB_MARK(startup_done)`; exits after the last callback.
- `src/port.c` — not instrumented: the fbtrace port hooks and a tiny "RTOS" on POSIX threads. The
  port's `lock`/`unlock` are a mutex, which is all fbtrace needs to record from several threads.
  The tasks also share one CPU (a mutex they give up only when they block), so the schedule and the
  function call counts are the same every run (`expected-summary.json`).

```sh
./build.sh build                  # build/trace-sample, build/fbtrace-drain, ./compile_commands.json
build/trace-sample build/ring     # [ring-bytes=1048576] [wait-reader-ms=0] [requests=50]
pnpm flowbook trace decode build/ring --elf build/trace-sample --root fixtures/trace-sample
```

The binary is linked without PIE so ELF addresses match the traced ones. `.flowbook/config.jsonl`
holds the config, an `instance` record (`req_post` keyed by `id`) and a `store` record pointing at
`build/store` (gitignored).

## Test harness and reference flow

`run-test.sh <store> requests-<n>` is the worked example of a harness writing runs for
`flowbook trace import` (format: `clib/fbtrace/README.md`, "Writing runs for import"). It builds
into `${BUILD:-build}` when needed, runs the sample with `n` requests and a ring file, and writes
`<store>/runs/<UTC time>-requests-<n>/` (`run.json`, `capture.fbt`) plus the ELF in
`<store>/elf/`. It prints the run directory and exits 1 if the test failed.

```sh
fixtures/trace-sample/run-test.sh fixtures/trace-sample/build/store requests-3
pnpm flowbook trace import --root fixtures/trace-sample
pnpm flowbook trace runs --root fixtures/trace-sample
pnpm flowbook trace show <run> --root fixtures/trace-sample
```

`.flowbook/flows/ref.requests-50.jsonl` is generated; `packages/trace/src/reference.e2e.test.ts`
compares a fresh promote with it. After changing the sources, commit them, then regenerate it from
the repo root (a run with uncommitted build inputs is dirty and promote refuses it):

```sh
run=$(basename "$(fixtures/trace-sample/run-test.sh fixtures/trace-sample/build/store requests-50)") &&
  pnpm flowbook trace import --root fixtures/trace-sample &&
  pnpm flowbook trace promote "$run" --root fixtures/trace-sample
```
