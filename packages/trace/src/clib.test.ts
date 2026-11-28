import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const CLIB = fileURLToPath(new URL('../../../clib/fbtrace', import.meta.url));
const CFLAGS = ['-std=c99', '-Wall', '-Wextra', '-Werror', '-I', CLIB];

const TESTS = [
  'header_first',
  'enter_exit',
  'event_args',
  'event_zero_args',
  'drop_then_recover',
  'wrap_buffer_end',
  'wrap_counter',
  'ctx_table_full',
  'enable_mask',
  'recursion_guard',
  'disabled_macros',
];

const tmp = mkdtempSync(join(tmpdir(), 'fbtrace-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function gcc(args: string[]): void {
  execFileSync('gcc', [...CFLAGS, ...args], { stdio: 'pipe' });
}

describe('fbtrace C library', () => {
  it('compiles and passes its C unit tests', () => {
    if (spawnSync('gcc', ['--version']).error) throw new Error('gcc not found');

    const units: [string, string[]][] = [
      ['fbtrace.c', []],
      ['test/test_fbtrace.c', []],
      ['test/instrumented_port.c', ['-finstrument-functions']],
      ['test/disabled_tu.c', ['-DFBTRACE_DISABLE']],
    ];
    const objects = units.map(([src, flags], i) => {
      const obj = join(tmp, `${i}.o`);
      gcc([...flags, '-c', join(CLIB, src), '-o', obj]);
      return obj;
    });
    const bin = join(tmp, 'test_fbtrace');
    gcc([...objects, '-o', bin]);

    const run = spawnSync(bin, [], { encoding: 'utf8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    for (const name of TESTS) expect(run.stdout).toContain(`ok ${name}\n`);
  }, 60_000);
});
