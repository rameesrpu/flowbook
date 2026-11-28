import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INDEX_SCHEMA_VERSION, TraceIndex } from './db.js';
import type { DecodeSummary, TraceEvent } from './decode.js';
import type { RunManifest } from './store.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fb-db-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const manifest = (run: string, over: Partial<RunManifest> = {}): RunManifest => ({
  format: 1,
  run,
  test: 't1',
  verdict: 'pass',
  started: '2026-01-01T00:00:00Z',
  commits: { '.': 'abc123' },
  dirty: false,
  capture: 'capture.bin',
  elf: 'app.elf',
  files: {},
  ...over,
});

const summary: DecodeSummary = {
  buildId: 'bid',
  clockHz: 1000,
  costTicks: 2,
  durationUs: 99.5,
  records: { enter: 2 },
  contexts: [{ name: 'main', records: 3 }],
  drops: 0,
  corrupt: 0,
  unmatchedExits: 0,
  openAtEnd: 0,
  unresolved: ['x'],
  ambiguous: [],
};

const events: TraceEvent[] = [
  { kind: 'enter', us: 1, ctx: 'main', depth: 0, fn: 'f', anchor: { file: 'a.c', symbol: 'f' } },
  { kind: 'enter', us: 2, ctx: 'main', depth: 1, fn: 'g' },
  { kind: 'exit', us: 3, ctx: 'main', depth: 1, fn: 'g' },
  { kind: 'event', us: 4, ctx: 'isr', event: 'rx', args: { len: 5, n: -1 }, instance: 7 },
  { kind: 'mark', us: 5, ctx: 'main', event: 'm' },
  { kind: 'drop', us: 6, count: 3 },
  { kind: 'hostmark', hostNs: '123456789012345678', text: 'hello' },
  { kind: 'exit', us: 7, ctx: 'main', depth: 0, fn: 'f', anchor: { file: 'a.c', symbol: 'f' } },
];

describe('TraceIndex', () => {
  it('creates the db and a gitignore', () => {
    TraceIndex.open(root).close();
    expect(existsSync(join(root, '.flowbook/cache/index.sqlite'))).toBe(true);
    expect(readFileSync(join(root, '.flowbook/cache/.gitignore'), 'utf8')).toBe('*\n');
  });

  it('round-trips events and run rows', () => {
    const ix = TraceIndex.open(root);
    ix.importRun(manifest('r1'), 'h1', '/d/r1', summary, events);
    expect(ix.events('r1')).toEqual(events);
    const it = ix.eventsIter('r1');
    expect(it.next().value).toEqual(events[0]);
    expect([...it]).toEqual(events.slice(1));
    expect([...ix.eventsIter('nope')]).toEqual([]);
    expect(ix.anchoredFiles('r1')).toEqual(
      [...new Set(events.flatMap((e) => (e.anchor ? [e.anchor.file] : [])))].sort(),
    );
    expect(ix.manifestHash('r1')).toBe('h1');
    expect(ix.manifestHash('nope')).toBeUndefined();
    const row = ix.run('r1')!;
    expect(row).toMatchObject({
      run: 'r1',
      test: 't1',
      verdict: 'pass',
      commits: { '.': 'abc123' },
      dirty: false,
      buildId: 'bid',
      manifestHash: 'h1',
      dir: '/d/r1',
      events: events.length,
      summary,
    });
    expect(typeof row.importedAt).toBe('string');
    expect(ix.run('nope')).toBeUndefined();
    ix.close();
  });

  it('replaces a re-imported run', () => {
    const ix = TraceIndex.open(root);
    ix.importRun(manifest('r1'), 'h1', '/d', summary, events);
    ix.importRun(manifest('r1'), 'h2', '/d', summary, events.slice(0, 2));
    expect(ix.events('r1')).toEqual(events.slice(0, 2));
    expect(ix.runs()).toHaveLength(1);
    expect(ix.manifestHash('r1')).toBe('h2');
    ix.close();
  });

  it('filters by test and orders by started then run', () => {
    const ix = TraceIndex.open(root);
    ix.importRun(manifest('b', { started: '2026-01-02T00:00:00Z' }), 'h', '/d', summary, []);
    ix.importRun(manifest('z', { started: '2026-01-01T00:00:00Z' }), 'h', '/d', summary, []);
    ix.importRun(manifest('a', { started: '2026-01-02T00:00:00Z' }), 'h', '/d', summary, []);
    ix.importRun(manifest('o', { test: 'other' }), 'h', '/d', summary, []);
    expect(ix.runs({ test: 't1' }).map((r) => r.run)).toEqual(['z', 'a', 'b']);
    expect(ix.runs({ test: 'other' }).map((r) => r.run)).toEqual(['o']);
    ix.close();
  });

  it('recreates on schema version mismatch and on rebuild', () => {
    let ix = TraceIndex.open(root);
    ix.importRun(manifest('r1'), 'h', '/d', summary, events);
    ix.close();
    // simulate an old version
    const { DatabaseSync } = process.getBuiltinModule(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const raw = new DatabaseSync(join(root, '.flowbook/cache/index.sqlite'));
    raw.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
    raw.close();
    ix = TraceIndex.open(root);
    expect(ix.runs()).toEqual([]);
    ix.importRun(manifest('r2'), 'h', '/d', summary, events);
    ix.close();
    ix = TraceIndex.open(root);
    expect(ix.runs()).toHaveLength(1);
    ix.close();
    ix = TraceIndex.open(root, { rebuild: true });
    expect(ix.runs()).toEqual([]);
    ix.close();
    expect(INDEX_SCHEMA_VERSION).toBe(1);
  });

  it('imports 10000 events quickly', () => {
    const ix = TraceIndex.open(root);
    const many: TraceEvent[] = Array.from({ length: 10000 }, (_, i) => ({
      kind: 'enter' as const,
      us: i,
      ctx: 'main',
      depth: 0,
      fn: `f${i % 50}`,
      anchor: { file: 'a.c', symbol: `f${i % 50}` },
    }));
    const t = Date.now();
    ix.importRun(manifest('big'), 'h', '/d', summary, many);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(ix.events('big')).toHaveLength(10000);
    ix.close();
  });
});
