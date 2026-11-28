import { describe, expect, it } from 'vitest';
import { parseCapture } from './capture.js';
import {
  encCtx,
  encDrop,
  encEnter,
  encEvent,
  encExit,
  encHeader,
  encHostmark,
  encMark,
  frame,
  ring,
  varint,
} from './testing/encode.js';

describe('parseCapture', () => {
  it('round-trips every kind', () => {
    const bytes = Uint8Array.from([
      ...encHeader(1, 4, 100_000_000, 120, 2n ** 40n, 'abcd1234'),
      ...encCtx(3, 0x20001000n, 'worker'),
      ...encEnter(3, 1000n, 0x8001),
      ...encEvent(3, 1010n, 0x9000, [1, 2, 3, 0xffffffff]),
      ...encEvent(3, 1011n, 0x9001, []),
      ...encMark(254, 1020n, 0x9002),
      ...encExit(3, 1030n, 0x8001),
      ...encDrop(1040n, 7),
      ...encHostmark(123456789n, 'hello'),
    ]);
    const r = parseCapture(bytes);
    expect(r.corrupt).toBe(0);
    expect(r.ringDropped).toBeUndefined();
    expect(r.records).toEqual([
      {
        kind: 'header',
        version: 1,
        addrBytes: 4,
        clockHz: 100_000_000,
        costTicks: 120,
        t0: 2n ** 40n,
        buildId: 'abcd1234',
      },
      { kind: 'ctx', ctx: 3, handle: 0x20001000n, name: 'worker' },
      { kind: 'enter', ctx: 3, t: 1000n, addr: 0x8001 },
      { kind: 'event', ctx: 3, t: 1010n, desc: 0x9000, args: [1, 2, 3, 0xffffffff] },
      { kind: 'event', ctx: 3, t: 1011n, desc: 0x9001, args: [] },
      { kind: 'mark', ctx: 254, t: 1020n, desc: 0x9002 },
      { kind: 'exit', ctx: 3, t: 1030n, addr: 0x8001 },
      { kind: 'drop', t: 1040n, count: 7 },
      { kind: 'hostmark', hostNs: 123456789n, text: 'hello' },
    ]);
  });

  it('skips corrupt frames and resyncs', () => {
    const r = parseCapture(
      Uint8Array.from([...encEnter(1, 1n, 2), 0x05, 0x01, 0x00, ...encExit(1, 2n, 2)]),
    );
    expect(r.records).toHaveLength(2);
    expect(r.corrupt).toBe(1);
  });

  it('counts unknown kinds, bad nargs, leftover bytes, overlong strings and empty frames', () => {
    // prettier-ignore
    const bytes = Uint8Array.from([
      0x00, // empty frame: skipped silently
      0x02, 0x0f, 0x00, // unknown kind
      0x05, 0x44, 0x01, 0x02, 0x03, 0x00, // event nargs=4 but args missing
      0x02, 0x74, 0x00, // event nargs=7
      0x06, 0x02, 0x01, 0x02, 0x03, 0x04, 0x00, // enter with a leftover byte
      0x05, 0x08, 0x01, 0x09, 0x61, 0x00, // hostmark, string length past the frame
      ...encEnter(1, 1n, 2),
    ]);
    const r = parseCapture(bytes);
    expect(r.records).toHaveLength(1);
    expect(r.corrupt).toBe(5);
  });

  it('treats a value above 2^53 in a number field as corrupt', () => {
    const ok = encEnter(1, 1n, Number.MAX_SAFE_INTEGER);
    expect(parseCapture(Uint8Array.from(ok)).corrupt).toBe(0);
    const big = frame([2, ...varint(1), ...varint(1n), ...varint(2n ** 60n)]);
    expect(parseCapture(Uint8Array.from(big))).toEqual({ records: [], corrupt: 1 });
  });

  it('counts a truncated tail', () => {
    const second = encExit(1, 2n, 2);
    const r = parseCapture(Uint8Array.from([...encEnter(1, 1n, 2), ...second.slice(0, 3)]));
    expect(r.records).toHaveLength(1);
    expect(r.corrupt).toBe(1);
  });

  it('decodes payloads longer than one COBS block', () => {
    const name = 'x'.repeat(300);
    const r = parseCapture(Uint8Array.from(encHostmark(5n, name)));
    expect(r.corrupt).toBe(0);
    expect(r.records).toEqual([{ kind: 'hostmark', hostNs: 5n, text: name }]);
  });

  it('unwraps a ring dump', () => {
    const stream = [
      ...encEnter(1, 100n, 0x8001),
      ...encEvent(1, 101n, 0x9000, [7]),
      ...encExit(1, 102n, 0x8001),
    ];
    // tail wraps mod 2^32 (head = 0x10), and data wraps at the end of the 64-byte area
    const dump = ring(stream, { size: 64, tail: 0xfffffff0, dropped: 9 });
    const r = parseCapture(dump);
    expect(r.ringDropped).toBe(9);
    expect(r.corrupt).toBe(0);
    expect(r.records.map((x) => x.kind)).toEqual(['enter', 'event', 'exit']);
    expect(r.records[1]).toEqual({ kind: 'event', ctx: 1, t: 101n, desc: 0x9000, args: [7] });
  });

  it('resyncs a ring dump that overran its reader', () => {
    const a = encEnter(1, 1n, 2);
    const b = encExit(1, 2n, 2);
    const stream = [...a, ...b, ...a, ...b, ...a, ...b];
    expect(stream.length).toBeGreaterThan(32);
    const dump = ring(stream, { size: 32, tail: 0 });
    new DataView(dump.buffer).setUint32(16, 0, true); // tail far behind
    const r = parseCapture(dump);
    expect(r.corrupt).toBe(1);
    expect(r.records.length).toBeGreaterThan(0);
  });

  it('rejects a ring dump with a bad header', () => {
    const dump = ring([...encEnter(1, 1n, 2)], { size: 64, tail: 0, version: 2 });
    expect(parseCapture(dump)).toEqual({ records: [], corrupt: 1 });
    const bad = ring([], { size: 64, tail: 0 });
    new DataView(bad.buffer).setUint32(8, 48, true);
    expect(parseCapture(bad)).toEqual({ records: [], corrupt: 1 });
  });
});
