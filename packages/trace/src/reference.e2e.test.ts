import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// End to end: run-test.sh writes runs into a temp store, the CLI imports and promotes one, and
// the result matches the checked-in reference flow (the fixture's schedule is deterministic).
// Needs `pnpm build` and gcc.
const REPO = fileURLToPath(new URL('../../..', import.meta.url));
const FIXTURE = join(REPO, 'fixtures/trace-sample');
const CLI = join(REPO, 'packages/cli/dist/flowbook.js');
const CHECKED_IN = join(FIXTURE, '.flowbook/flows/ref.requests-50.jsonl');

const tmp = mkdtempSync(join(tmpdir(), 'fbref-'));
const store = join(tmp, 'store');
let run50 = '';
let run3 = '';

function runTest(test: string): string {
  const r = spawnSync('sh', [join(FIXTURE, 'run-test.sh'), store, test], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, BUILD: join(tmp, 'build') },
  });
  expect(r.status, r.stderr).toBe(0);
  return basename(r.stdout.trim());
}

function cli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const records = (text: string): Record<string, unknown>[] =>
  text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** Drops what differs from run to run: the reference's run fields and nodes' `verified`. */
function stable(r: Record<string, unknown>): Record<string, unknown> {
  const out = { ...r };
  if (r.kind === 'reference')
    for (const k of ['run', 'started', 'commits', 'build', 'forced']) delete out[k];
  if (r.kind === 'node') delete out.verified;
  return out;
}

beforeAll(() => {
  if (!existsSync(CLI)) throw new Error(`${CLI} is missing: run pnpm build first`);
  run50 = runTest('requests-50');
  run3 = runTest('requests-3');
}, 120000);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('reference flow end to end', () => {
  it('run-test.sh rejects a bad test name', () => {
    const r = spawnSync('sh', [join(FIXTURE, 'run-test.sh'), store, 'requests-0'], {
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
  });

  it('imports, promotes and matches the checked-in reference', () => {
    const imported = cli('trace', 'import', '--store', store, '--root', FIXTURE);
    expect(imported.status, imported.stderr).toBe(0);
    expect(imported.stdout.trim().split('\n')).toHaveLength(2);

    const out = join(tmp, 'ref.jsonl');
    const promoted = cli('trace', 'promote', run50, '--force', '--out', out, '--store', store,
      '--root', FIXTURE); // prettier-ignore
    expect(promoted.status, promoted.stderr).toBe(0);

    const got = records(readFileSync(out, 'utf8'));
    const want = records(readFileSync(CHECKED_IN, 'utf8'));
    expect(got.map(stable)).toEqual(want.map(stable));
    expect(got.filter((r) => r.kind === 'step').length).toBeLessThan(40);
  }, 60000);

  it('shows the folded repeats of a short run', () => {
    const shown = cli('trace', 'show', run3, '--store', store, '--root', FIXTURE);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('×3');
    expect(shown.stdout).toContain('(3 instances)');
  }, 60000);

  it('check warns that the reference run is not in the store', () => {
    const checked = cli('check', '--strict', '--root', FIXTURE, '--store', store);
    expect(checked.status, checked.stdout + checked.stderr).toBe(0);
    expect(checked.stdout + checked.stderr).toContain('evidence unavailable');
  }, 60000);
});
