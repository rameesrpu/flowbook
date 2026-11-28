import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Resolver } from '@flowbook/resolver';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compiledFiles, functionAnchors, type AnchorResult } from './anchors.js';
import { decode } from './decode.js';
import type { ElfFunction } from './elf.js';
import { buildElf } from './testing/elf-builder.js';
import {
  encCtx,
  encDrop,
  encEnter,
  encEvent,
  encExit,
  encHeader,
  encHostmark,
  encMark,
  ring,
} from './testing/encode.js';

const A = 0x1000;
const B = 0x1100;
const DESC = 0x3000;
const MARK = 0x3010;
const STR = 0x4000;

/** Builder ELF32: functions a/b, descriptors at DESC (event) and MARK, build id "B1". */
function testElf(buildId = 'B1', file = 'src/x.c', func = 'a'): Uint8Array {
  const strings: string[] = ['ar_open, handle, st', file, func, buildId, 'phase'];
  const offs: number[] = [];
  const bytes: number[] = [];
  for (const s of strings) {
    offs.push(STR + bytes.length);
    bytes.push(...new TextEncoder().encode(s), 0);
  }
  const desc = new Uint8Array(0x20);
  const dv = new DataView(desc.buffer);
  dv.setUint32(0, offs[0]!, true);
  dv.setUint32(4, offs[1]!, true);
  dv.setUint32(8, offs[2]!, true);
  dv.setUint32(0x10, offs[4]!, true);
  dv.setUint32(0x14, offs[1]!, true);
  dv.setUint32(0x18, offs[2]!, true);
  return buildElf({
    class: 32,
    machine: 40,
    symbols: [
      { name: 'x.c', value: 0, size: 0, type: 'FILE', bind: 'LOCAL' },
      { name: 'a', value: A, size: 0x100, type: 'FUNC', bind: 'GLOBAL' },
      { name: 'b', value: B, size: 0x100, type: 'FUNC', bind: 'GLOBAL' },
      { name: 'fbtrace_build_id', value: offs[3]!, size: 3, type: 'OBJECT', bind: 'GLOBAL' },
    ],
    sections: [
      { name: '.text', addr: A, data: new Uint8Array(0x200), exec: true },
      { name: '.rodata', addr: DESC, data: desc },
      { name: '.strs', addr: STR, data: Uint8Array.from(bytes) },
    ],
  });
}

const anchorOf = (fn: ElfFunction): AnchorResult =>
  fn.name === 'a'
    ? { status: 'ok', anchor: { file: 'src/x.c', symbol: 'a' } }
    : { status: 'missing' };

const cap = (...frames: number[][]) => Uint8Array.from(frames.flat());
const header = (id = 'B1', clock = 1_000_000, t0 = 1000n) => encHeader(1, 4, clock, 12, t0, id);

describe('decode', () => {
  it('decodes calls, events and contexts', () => {
    const { events, summary } = decode({
      capture: cap(
        header(),
        encCtx(0, 0x2000n, 'main'),
        encEnter(0, 1100n, A),
        encEvent(0, 1110n, DESC, [5, 0]),
        encEnter(0, 1120n, B),
        encExit(0, 1130n, B),
        encExit(0, 1140n, A),
      ),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(events.map((e) => e.kind)).toEqual(['enter', 'event', 'enter', 'exit', 'exit']);
    expect(events.filter((e) => e.depth !== undefined).map((e) => e.depth)).toEqual([1, 2, 2, 1]);
    expect(events[0]).toEqual({
      kind: 'enter',
      us: 100,
      ctx: 'main',
      depth: 1,
      fn: 'a',
      anchor: { file: 'src/x.c', symbol: 'a' },
    });
    expect(events[1]).toMatchObject({
      kind: 'event',
      ctx: 'main',
      event: 'ar_open',
      args: { handle: 5, st: 0 },
    });
    expect(events[2]).toMatchObject({ fn: 'b' });
    expect(events[2]!.anchor).toBeUndefined();
    expect(summary).toEqual({
      buildId: 'B1',
      clockHz: 1_000_000,
      costTicks: 12,
      durationUs: 140,
      records: { enter: 2, event: 1, exit: 2 },
      contexts: [{ name: 'main', records: 5 }],
      drops: 0,
      corrupt: 0,
      unmatchedExits: 0,
      openAtEnd: 0,
      unresolved: ['b'],
      ambiguous: [],
    });
  });

  it('adds instance from config', () => {
    const { events } = decode({
      capture: cap(header(), encEvent(0, 1110n, DESC, [5, 0])),
      elf: testElf(),
      anchorOf,
      instances: [{ kind: 'instance', event: 'ar_open', arg: 'handle' }],
    });
    expect(events[0]).toMatchObject({ event: 'ar_open', instance: 5, ctx: 'ctx0' });
  });

  it('rejects a mismatched ELF', () => {
    expect(() =>
      decode({ capture: cap(header('B2')), elf: testElf(), anchorOf, instances: [] }),
    ).toThrow('build id mismatch: capture B2, ELF B1');
    expect(() =>
      decode({
        capture: cap(header('B1'), header('B2')),
        elf: testElf(),
        anchorOf,
        instances: [],
      }),
    ).toThrow('build id mismatch: capture B2, ELF B1');
  });

  it('matches a build id the device truncated to 40 bytes', () => {
    const long = 'é'.repeat(15) + 'x'.repeat(20); // 50 UTF-8 bytes; the first 40 end in 'x'
    const cut = new TextDecoder().decode(new TextEncoder().encode(long).subarray(0, 40));
    const elf = testElf(long);
    const ok = decode({ capture: cap(header(cut)), elf, anchorOf, instances: [] });
    expect(ok.summary.buildId).toBe(long);
    expect(() =>
      decode({ capture: cap(header(cut.slice(0, -1) + 'y')), elf, anchorOf, instances: [] }),
    ).toThrow(`build id mismatch: capture ${cut.slice(0, -1)}y, ELF ${long}`);
    // The device cuts byte-wise, possibly inside a multi-byte character.
    const split = 'x' + '😀'.repeat(10); // 41 bytes; byte 40 splits the last emoji
    const splitCut = new TextDecoder().decode(new TextEncoder().encode(split).subarray(0, 40));
    expect(
      decode({ capture: cap(header(splitCut)), elf: testElf(split), anchorOf, instances: [] })
        .summary.buildId,
    ).toBe(split);
  });

  it('ignores inherited keys when matching instance args', () => {
    const { events } = decode({
      capture: cap(header(), encEvent(0, 1110n, DESC, [5, 0])),
      elf: testElf(),
      anchorOf,
      instances: [
        { kind: 'instance', event: 'ar_open', arg: 'toString' },
        { kind: 'instance', event: 'ar_open', arg: '__proto__' },
      ],
    });
    expect(events[0]!.instance).toBeUndefined();
    expect(Object.getPrototypeOf(events[0]!.args)).toBe(Object.prototype);
  });

  it('rejects a capture without header and an ELF without build id', () => {
    expect(() =>
      decode({ capture: cap(encEnter(0, 1n, A)), elf: testElf(), anchorOf, instances: [] }),
    ).toThrow('capture has no header');
    const noId = buildElf({
      class: 32,
      machine: 40,
      symbols: [{ name: 'a', value: A, size: 4, type: 'FUNC', bind: 'GLOBAL' }],
      sections: [{ name: '.text', addr: A, data: new Uint8Array(4), exec: true }],
    });
    expect(() => decode({ capture: cap(header()), elf: noId, anchorOf, instances: [] })).toThrow(
      'ELF has no fbtrace_build_id symbol',
    );
  });

  it('survives drops', () => {
    const { events, summary } = decode({
      capture: cap(
        header(),
        encEnter(0, 1100n, A),
        encDrop(1110n, 3),
        encExit(0, 1120n, B),
        encExit(0, 1130n, A),
      ),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(summary.unmatchedExits).toBe(1);
    expect(summary.drops).toBe(3);
    expect(summary.openAtEnd).toBe(0);
    expect(events.every((e) => (e.depth ?? 0) >= 0)).toBe(true);
    expect(events[1]).toEqual({ kind: 'drop', us: 110, count: 3 });
    expect(events.map((e) => e.depth)).toEqual([1, undefined, 1, 1]);
  });

  it("takes drops from the drain's dropped hostmarks", () => {
    const run = (...parts: number[][]) =>
      decode({ capture: cap(...parts), elf: testElf(), anchorOf, instances: [] });
    // A drop nobody reported in a drop record: only the totals show it.
    const tail = run(
      header(),
      encHostmark(1n, 'dropped 3'),
      encDrop(1100n, 1),
      encEnter(0, 1110n, A),
      encExit(0, 1120n, A),
      encHostmark(2n, 'dropped 10'),
    );
    expect(tail.summary.drops).toBe(7);
    expect(tail.events.filter((e) => e.kind === 'hostmark').map((e) => e.text)).toEqual([
      'dropped 3',
      'dropped 10',
    ]);
    // Drop records beyond the totals still win.
    expect(run(header(), encHostmark(1n, 'dropped 0'), encDrop(1100n, 4)).summary.drops).toBe(4);
    // A total that goes down is a restarted ring: it counts from 0 again.
    const restart = run(
      header(),
      encHostmark(1n, 'dropped 5'),
      encHostmark(2n, 'dropped 9'),
      header(),
      encHostmark(3n, 'dropped 0'),
      encHostmark(4n, 'dropped 2'),
    );
    expect(restart.summary.drops).toBe(6);
    // Other hostmarks and a single total change nothing.
    expect(
      run(header(), encHostmark(1n, 'dropped 8'), encHostmark(2n, 'dropped x')).summary.drops,
    ).toBe(0);
  });

  it('pops down to a matching frame and counts open frames', () => {
    const { events, summary } = decode({
      capture: cap(
        header(),
        encEnter(0, 1100n, A),
        encEnter(0, 1110n, B), // exit of b lost
        encExit(0, 1120n, A),
        encExit(0, 1125n, A), // unmatched, depth stays 0
        encEnter(1, 1130n, A),
        encEnter(254, 1140n, B),
      ),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(events.map((e) => e.depth)).toEqual([1, 2, 1, 0, 1, 1]);
    expect(events.map((e) => e.ctx)).toEqual(['ctx0', 'ctx0', 'ctx0', 'ctx0', 'ctx1', 'isr']);
    expect(summary.unmatchedExits).toBe(1);
    expect(summary.openAtEnd).toBe(2);
  });

  it('converts time', () => {
    const { events, summary } = decode({
      capture: cap(header('B1', 1_000_000, 1000n), encEnter(0, 1500n, A)),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(events[0]!.us).toBe(500);
    expect(summary.durationUs).toBe(500);
    const fast = decode({
      capture: cap(header('B1', 3_000_000, 0n), encEnter(0, 1n, A)),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(fast.events[0]!.us).toBe(0.333);
  });

  it('decodes marks, hostmarks, unknown addresses and bad descriptors', () => {
    const { events, summary } = decode({
      capture: cap(
        header(),
        encMark(255, 1100n, MARK),
        encHostmark(123456789012345678n, 'step 1'),
        encEnter(0, 1110n, 0x9000),
        encEvent(0, 1120n, 0x7777, [1, 2]),
        encEvent(0, 1130n, DESC, [1, 2, 3]),
      ),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(events[0]).toEqual({
      kind: 'mark',
      us: 100,
      ctx: 'other',
      event: 'phase',
      fn: 'a',
      anchor: { file: 'src/x.c', symbol: 'a' },
    });
    expect(events[1]).toEqual({ kind: 'hostmark', hostNs: '123456789012345678', text: 'step 1' });
    expect(events[2]).toMatchObject({ kind: 'enter', fn: '0x9000' });
    expect(events[3]).toMatchObject({ event: 'desc@0x7777', args: { a0: 1, a1: 2 } });
    expect(events[4]).toMatchObject({ event: 'ar_open', args: { handle: 1, st: 2, a2: 3 } });
    expect(summary.unresolved).toEqual(['0x9000']);
    expect(summary.records).toEqual({ mark: 1, hostmark: 1, enter: 1, event: 2 });
    expect(summary.contexts).toEqual([
      { name: 'other', records: 1 },
      { name: 'ctx0', records: 3 },
    ]);
  });

  it('adds ring-dump drops beyond the drop records', () => {
    const stream = [...header(), ...encDrop(1100n, 2), ...encEnter(0, 1110n, A)];
    const { summary } = decode({
      capture: ring(stream, { size: 256, tail: 0, dropped: 5 }),
      elf: testElf(),
      anchorOf,
      instances: [],
    });
    expect(summary.drops).toBe(5);
  });
});

describe('functionAnchors', () => {
  let resolver: Resolver;
  let root: string;
  beforeAll(async () => {
    resolver = await Resolver.create();
    root = mkdtempSync(join(tmpdir(), 'fbtrace-anchors-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(
      join(root, 'src/one.c'),
      'static int helper(void) { return 1; }\nint g(void) { return helper(); }\n',
    );
    writeFileSync(join(root, 'src/two.c'), 'static int helper(void) { return 2; }\n#define M 1\n');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const fn = (name: string, isStatic: boolean, fileBase?: string): ElfFunction => ({
    name,
    addr: 0,
    size: 0,
    isStatic,
    ...(fileBase ? { fileBase } : {}),
  });

  it('resolves globals, statics by file base, and reports ambiguity', () => {
    const anchorOf = functionAnchors(resolver, root, ['src/one.c', 'src/two.c', 'src/gone.c']);
    expect(anchorOf(fn('g', false))).toEqual({
      status: 'ok',
      anchor: { file: 'src/one.c', symbol: 'g' },
    });
    expect(anchorOf(fn('helper', true, 'one.c'))).toEqual({
      status: 'ok',
      anchor: { file: 'src/one.c', symbol: 'helper' },
    });
    expect(anchorOf(fn('helper', true))).toEqual({
      status: 'ambiguous',
      files: ['src/one.c', 'src/two.c'],
    });
    expect(anchorOf(fn('M', false))).toEqual({ status: 'missing' });
    // A real ELF global (no fileBase) never anchors to a same-named static by guess.
    expect(anchorOf(fn('helper', false))).toEqual({ status: 'missing' });
    // With a file base (descriptor __FILE__), a static definition in that file is accepted.
    expect(anchorOf(fn('helper', false, 'two.c'))).toEqual({
      status: 'ok',
      anchor: { file: 'src/two.c', symbol: 'helper' },
    });
    expect(anchorOf(fn('nope', false))).toEqual({ status: 'missing' });
  });
});

describe('decode with functionAnchors', () => {
  it('anchors events and marks through the descriptor file base', async () => {
    const resolver = await Resolver.create();
    const root = mkdtempSync(join(tmpdir(), 'fbtrace-desc-'));
    try {
      mkdirSync(join(root, 'src'));
      writeFileSync(join(root, 'src/one.c'), 'static int helper(void) { return 1; }\n');
      writeFileSync(join(root, 'src/two.c'), 'static int helper(void) { return 2; }\n');
      const { events, summary } = decode({
        capture: cap(header(), encEvent(0, 1100n, DESC, [1, 2]), encMark(0, 1110n, MARK)),
        elf: testElf('B1', '/build/abs/src/two.c', 'helper'),
        anchorOf: functionAnchors(resolver, root, ['src/one.c', 'src/two.c']),
        instances: [],
      });
      for (const e of events) {
        expect(e).toMatchObject({ fn: 'helper', anchor: { file: 'src/two.c', symbol: 'helper' } });
      }
      expect(summary.unresolved).toEqual([]);
      expect(summary.ambiguous).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('compiledFiles', () => {
  it('keeps entries inside root, root-relative', () => {
    const root = mkdtempSync(join(tmpdir(), 'fbtrace-cc-'));
    try {
      writeFileSync(
        join(root, 'compile_commands.json'),
        JSON.stringify([
          { directory: root, file: 'src/x.c', command: 'cc -c src/x.c' },
          { directory: '/elsewhere', file: '/elsewhere/y.c', command: 'cc -c y.c' },
          { directory: root, file: join(root, 'src/x.c'), command: 'cc -c src/x.c' },
        ]),
      );
      expect(compiledFiles(root)).toEqual(['src/x.c']);
      expect(compiledFiles(root, join(root, 'compile_commands.json'))).toEqual(['src/x.c']);
      expect(compiledFiles(join(root, 'missing'))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
