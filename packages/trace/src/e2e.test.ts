import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DecodeSummary, TraceEvent } from './decode.js';

// End to end: build fixtures/trace-sample, run it, capture two ways, decode with the CLI.
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const FIXTURE = join(REPO, 'fixtures/trace-sample');
const CLI = join(REPO, 'packages/cli/dist/flowbook.js');
const expected = JSON.parse(readFileSync(join(FIXTURE, 'expected-summary.json'), 'utf8')) as {
  calls: Record<string, number>;
};

const tmp = mkdtempSync(join(tmpdir(), 'fbe2e-'));
const bin = join(tmp, 'trace-sample');
const drainBin = join(tmp, 'fbtrace-drain');
const children: ChildProcess[] = [];

beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run pnpm build first`);
  execFileSync('sh', [join(FIXTURE, 'build.sh'), tmp], { stdio: 'pipe' });
}, 60000);
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function runSample(ring: string, ...args: string[]): void {
  const run = spawnSync(bin, [ring, ...args], { encoding: 'utf8', timeout: 30000 });
  expect(run.status, run.stderr).toBe(0);
}

function decode(capture: string, ...flags: string[]): { status: number | null; stdout: string } {
  const run = spawnSync(
    process.execPath,
    [CLI, 'trace', 'decode', capture, '--elf', bin, '--root', FIXTURE, ...flags],
    { encoding: 'utf8', timeout: 30000 },
  );
  return { status: run.status, stdout: run.stdout + run.stderr };
}

/** Decodes with --json --strict --out and checks everything a clean capture must satisfy. */
function expectClean(capture: string): void {
  const out = join(tmp, 'events.jsonl');
  const run = decode(capture, '--json', '--strict', '--out', out);
  expect(run.status, run.stdout).toBe(0);
  const summary = JSON.parse(run.stdout) as DecodeSummary;
  expect(summary.drops).toBe(0);
  expect(summary.corrupt).toBe(0);
  expect(summary.unresolved).toEqual([]);
  expect(summary.ambiguous).toEqual([]);
  const names = summary.contexts.map((c) => c.name);
  expect(names).toContain('app');
  expect(names).toContain('stack');
  expect(names).toContain('disp');

  const events = readFileSync(out, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as TraceEvent);
  const calls: Record<string, number> = {};
  for (const e of events) if (e.kind === 'enter') calls[e.fn!] = (calls[e.fn!] ?? 0) + 1;
  expect(calls).toEqual(expected.calls);
  const posts = events.filter((e) => e.kind === 'event' && e.event === 'req_post');
  expect(posts).toHaveLength(50);
  for (const e of posts) expect(e.instance).toBe(e.args?.id);
}

async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function hasMagic(path: string): boolean {
  try {
    return readFileSync(path)
      .subarray(0, 4)
      .equals(Buffer.from([0x46, 0x42, 0x54, 0x52]));
  } catch {
    return false;
  }
}

function exited(c: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (c.exitCode !== null) resolve(c.exitCode);
    else c.on('close', (code) => resolve(code));
  });
}

describe('trace-sample end to end', () => {
  it('memory-dump path', () => {
    const ring = join(tmp, 'dump.ring');
    runSample(ring);
    expectClean(ring);
  }, 30000);

  it('shared-memory path', async () => {
    const ring = join(tmp, 'live.ring');
    const cap = join(tmp, 'live.cap');
    const fifo = join(tmp, 'ctl');
    execFileSync('mkfifo', [fifo]);

    // The program waits (up to 10 s) for the drain to attach before it starts its tasks.
    const sample = spawn(bin, [ring, '1048576', '10000']);
    children.push(sample);
    await waitFor(() => hasMagic(ring));
    const drain = spawn(drainBin, [
      '--mem', ring, '--size', '1048576', '--out', cap,
      '--control', fifo, '--sync-ms', '50', '--poll-us', '200',
    ]); // prettier-ignore
    children.push(drain);
    let stderr = '';
    drain.stderr.on('data', (d: Buffer) => (stderr += d.toString()));

    expect(await exited(sample)).toBe(0);
    const fd = openSync(fifo, 'w');
    writeSync(fd, 'stop\n');
    closeSync(fd);
    expect(await exited(drain), stderr).toBe(0);
    expectClean(cap);
  }, 30000);

  it('small ring drops are reported', () => {
    const ring = join(tmp, 'small.ring');
    runSample(ring, '4096');
    const json = decode(ring, '--json');
    expect(json.status, json.stdout).toBe(0);
    const summary = JSON.parse(json.stdout) as DecodeSummary;
    expect(summary.drops).toBeGreaterThan(0);
    expect(summary.unmatchedExits).toBeGreaterThanOrEqual(0);
    expect(decode(ring).status).toBe(0);
    expect(decode(ring, '--strict').status).toBe(1);
  }, 30000);
});
