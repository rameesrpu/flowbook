import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listRunDirs, readManifest, readRun, readRunFiles, resolveStore } from './store.js';

const sha = (b: Uint8Array | string): string =>
  `sha256:${createHash('sha256').update(b).digest('hex')}`;

const tmp = (): string => mkdtempSync(join(tmpdir(), 'fb-store-'));

interface Opts {
  name?: string;
  run?: string;
  extra?: Record<string, unknown>;
  elf?: string;
  elfPath?: string;
  listCapture?: boolean;
}

/** Writes `<store>/runs/<name>` with capture.bin and an elf; returns the run dir. */
function makeRun(store: string, o: Opts = {}): string {
  const name = o.name ?? 'run-1';
  const dir = join(store, 'runs', name);
  mkdirSync(dir, { recursive: true });
  const capture = Buffer.from([1, 2, 3, 4]);
  const elf = Buffer.from([9, 8, 7]);
  writeFileSync(join(dir, 'capture.bin'), capture);
  const elfRel = o.elfPath ?? 'app.elf';
  const elfAbs = join(dir, elfRel);
  mkdirSync(join(elfAbs, '..'), { recursive: true });
  writeFileSync(elfAbs, elf);
  const files: Record<string, string> = { [elfRel]: sha(elf) };
  if (o.listCapture !== false) files['capture.bin'] = sha(capture);
  const manifest = {
    format: 1,
    run: o.run ?? name,
    test: 't',
    verdict: 'pass',
    started: '2026-11-28T10:00:00Z',
    commits: { '.': 'abc1234' },
    dirty: false,
    capture: 'capture.bin',
    elf: elfRel,
    files,
    ...o.extra,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(manifest));
  return dir;
}

describe('readRun', () => {
  it('reads a valid run', () => {
    const dir = makeRun(tmp());
    const run = readRun(dir);
    expect([...run.capture]).toEqual([1, 2, 3, 4]);
    expect([...run.elf]).toEqual([9, 8, 7]);
    expect(run.manifest.run).toBe('run-1');
    expect(run.manifestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('yields the same manifestHash for an unchanged run', () => {
    const dir = makeRun(tmp());
    expect(readRun(dir).manifestHash).toBe(readRun(dir).manifestHash);
  });

  it('rejects extra manifest fields', () => {
    const dir = makeRun(tmp(), { extra: { bogus: 1 } });
    expect(() => readRun(dir)).toThrow(/run\.json: /);
  });

  it('rejects a run that does not match its directory', () => {
    const dir = makeRun(tmp(), { name: 'a', run: 'b' });
    expect(() => readRun(dir)).toThrow('run "b" does not match its directory "a"');
  });

  it('detects a changed byte', () => {
    const dir = makeRun(tmp());
    writeFileSync(join(dir, 'capture.bin'), Buffer.from([1, 2, 3, 5]));
    expect(() => readRun(dir)).toThrow(/capture\.bin: hash mismatch/);
  });

  it('requires capture in files', () => {
    const dir = makeRun(tmp(), { listCapture: false });
    expect(() => readRun(dir)).toThrow(/capture\.bin: not listed in files/);
  });

  it('reports an unreadable listed file', () => {
    const dir = makeRun(tmp());
    rmSync(join(dir, 'app.elf'));
    expect(() => readRun(dir)).toThrow('app.elf: cannot read');
  });

  it('rejects a commit that is not a hex SHA', () => {
    for (const c of ['HEAD', 'main', 'abc123', 'ABCDEF1']) {
      const dir = makeRun(tmp(), { extra: { commits: { '.': c } } });
      expect(() => readRun(dir), c).toThrow(/run\.json: commits\.\.: use a hex commit SHA/);
    }
  });

  it('reads the manifest without reading the other files', () => {
    const dir = makeRun(tmp());
    rmSync(join(dir, 'capture.bin'));
    const head = readManifest(dir);
    expect(head.manifest.run).toBe('run-1');
    expect(head.manifestHash).toBe(readManifest(dir).manifestHash);
    expect(() => readRunFiles(head)).toThrow('capture.bin: cannot read');
  });

  it('resolves elf relative to the run dir', () => {
    const store = tmp();
    mkdirSync(join(store, 'elf'), { recursive: true });
    const dir = makeRun(store, { elfPath: '../../elf/x.elf' });
    expect([...readRun(dir).elf]).toEqual([9, 8, 7]);
    expect(readFileSync(join(store, 'elf', 'x.elf')).length).toBe(3);
  });
});

describe('listRunDirs', () => {
  it('skips dirs without run.json and sorts', () => {
    const store = tmp();
    makeRun(store, { name: 'b' });
    makeRun(store, { name: 'a' });
    mkdirSync(join(store, 'runs', 'c'), { recursive: true });
    expect(listRunDirs(store)).toEqual([join(store, 'runs', 'a'), join(store, 'runs', 'b')]);
  });

  it('returns [] without runs/', () => {
    expect(listRunDirs(tmp())).toEqual([]);
  });
});

describe('resolveStore', () => {
  it('prefers flag over env over config', () => {
    expect(resolveStore('/r', { flag: '/f', env: '/e', config: '/c' })).toBe('/f');
    expect(resolveStore('/r', { env: '/e', config: '/c' })).toBe('/e');
    expect(resolveStore('/r', { config: '/c' })).toBe('/c');
    expect(resolveStore('/r', {})).toBeUndefined();
  });

  it('resolves relative paths against root', () => {
    expect(resolveStore('/r', { config: 'x/y' })).toBe(resolve('/r', 'x/y'));
  });
});
