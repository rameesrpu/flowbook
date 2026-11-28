import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const CLIB = fileURLToPath(new URL('../../../clib/fbtrace', import.meta.url));
const CFLAGS = ['-std=c99', '-Wall', '-Wextra', '-Werror', '-I', CLIB];

const TESTS = [
  'header_first',
  'init_args',
  'enter_exit',
  'event_args',
  'event_zero_args',
  'drop_then_recover',
  'wrap_buffer_end',
  'wrap_counter',
  'ctx_table_full',
  'enable_mask',
  'recursion_guard',
  'instrumented_lock',
  'isr_in_unlock',
  'generation',
  'skip_counted',
  'disabled_macros',
];

const tmp = mkdtempSync(join(tmpdir(), 'fbtrace-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function gcc(args: string[]): void {
  execFileSync('gcc', [...CFLAGS, ...args], { stdio: 'pipe' });
}

function requireGcc(): void {
  if (spawnSync('gcc', ['--version']).error) throw new Error('gcc not found');
}

describe('fbtrace C library', () => {
  it('rejects FB_EVENT with more than 4 arguments at compile time', () => {
    requireGcc();
    const src = join(tmp, 'too_many.c');
    writeFileSync(
      src,
      '#include "fbtrace.h"\nvoid f(void);\nvoid f(void) { FB_EVENT(ev, 1u, 2u, 3u, 4u, 5u); }\n',
    );
    const run = spawnSync('gcc', [...CFLAGS, '-c', src, '-o', join(tmp, 'too_many.o')], {
      encoding: 'utf8',
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('FB__TOO_MANY_ARGS_max_4');
  });

  /** Builds the C unit tests (fbtrace.c with `libFlags`) and checks every test passes. */
  function runCTests(tag: string, libFlags: string[]): void {
    requireGcc();
    const units: [string, string[]][] = [
      ['fbtrace.c', libFlags],
      ['test/test_fbtrace.c', []],
      ['test/instrumented_port.c', ['-finstrument-functions']],
      ['test/disabled_tu.c', ['-DFBTRACE_DISABLE']],
    ];
    const objects = units.map(([src, flags], i) => {
      const obj = join(tmp, `${tag}-${i}.o`);
      gcc([...flags, '-c', join(CLIB, src), '-o', obj]);
      return obj;
    });
    const bin = join(tmp, `test_fbtrace-${tag}`);
    gcc([...objects, '-o', bin]);

    const run = spawnSync(bin, [], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status, run.stdout).toBe(0);
    for (const name of TESTS) expect(run.stdout).toContain(`ok ${name}\n`);
  }

  it('compiles and passes its C unit tests', () => runCTests('atomic', []), 60_000);

  it('passes them with FBTRACE_NO_ATOMICS', () => {
    runCTests('plain', ['-DFBTRACE_NO_ATOMICS']);
  }, 60_000);
});
