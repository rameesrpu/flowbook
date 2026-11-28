import type { InstanceRecord } from '@flowbook/core';
import type { AnchorResult, FnAnchor } from './anchors.js';
import { parseCapture, type CaptureRecord } from './capture.js';
import { parseElf, type Elf, type ElfFunction } from './elf.js';

export interface TraceEvent {
  kind: 'enter' | 'exit' | 'event' | 'mark' | 'drop' | 'hostmark';
  /** Device µs since the first header's t0, 3 decimals. */
  us?: number;
  /** Name from the ctx record, "isr", "other", or "ctx<n>". */
  ctx?: string;
  /** enter/exit: call depth in that ctx after enter / before exit, ≥ 0. */
  depth?: number;
  fn?: string;
  /** Absent when unresolved. */
  anchor?: FnAnchor;
  /** event/mark name (first item of desc.list). */
  event?: string;
  /** event: arg expression → value. */
  args?: Record<string, number>;
  instance?: number;
  /** drop */
  count?: number;
  /** hostmark (bigint as decimal string). */
  hostNs?: string;
  text?: string;
}

export interface DecodeSummary {
  buildId: string;
  clockHz: number;
  costTicks: number;
  durationUs: number;
  records: Record<string, number>;
  contexts: { name: string; records: number }[];
  /** Largest of: drop record counts, a ring dump's dropped field, the drain's dropped totals. */
  drops: number;
  corrupt: number;
  unmatchedExits: number;
  openAtEnd: number;
  /** Function names, sorted, unique. */
  unresolved: string[];
  /** Function names, sorted, unique. */
  ambiguous: string[];
}

export interface DecodeInput {
  capture: Uint8Array;
  elf: Uint8Array;
  anchorOf: (fn: ElfFunction) => AnchorResult;
  instances: InstanceRecord[];
}

interface Descriptor {
  name: string;
  argNames: string[];
  file?: string;
  func?: string;
}

const CTX_ISR = 254;
const CTX_OTHER = 255;
/** fbtrace.c BUILD_ID_MAX: the header carries at most this many bytes of the id. */
const BUILD_ID_MAX = 40;

const hex = (n: number): string => `0x${n.toString(16)}`;
const baseName = (p: string): string =>
  p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** Split on commas outside (), [] and {}; items trimmed. */
export function splitList(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** `struct fbtrace_desc { const char *list, *file, *func; }` at addr, or undefined. */
function readDescriptor(elf: Elf, addr: number): Descriptor | undefined {
  const str = (i: number): string | undefined => {
    const p = elf.readPointer(addr + i * elf.addrBytes);
    return p === undefined ? undefined : elf.readCString(p);
  };
  const list = str(0);
  if (list === undefined) return undefined;
  const [name = '', ...argNames] = splitList(list);
  if (!name) return undefined;
  return { name, argNames, file: str(1), func: str(2) };
}

/** Decode a capture against its ELF into anchored trace events plus a summary. */
export function decode(input: DecodeInput): { events: TraceEvent[]; summary: DecodeSummary } {
  const elf = parseElf(input.elf);
  const idAddr = elf.symbolAddr('fbtrace_build_id');
  if (idAddr === undefined) throw new Error('ELF has no fbtrace_build_id symbol');
  const elfId = elf.readCString(idAddr) ?? '';
  // The device truncates the id byte-wise to BUILD_ID_MAX bytes; compare like-for-like.
  const elfIdOnDevice = new TextDecoder().decode(
    new TextEncoder().encode(elfId).subarray(0, BUILD_ID_MAX),
  );

  const parsed = parseCapture(input.capture);
  const headers = parsed.records.filter(
    (r): r is Extract<CaptureRecord, { kind: 'header' }> => r.kind === 'header',
  );
  const first = headers[0];
  if (!first) throw new Error('capture has no header');
  for (const h of headers) {
    if (h.buildId !== elfIdOnDevice)
      throw new Error(`build id mismatch: capture ${h.buildId}, ELF ${elfId}`);
  }

  const descCache = new Map<number, Descriptor | undefined>();
  const descriptor = (addr: number): Descriptor | undefined => {
    if (!descCache.has(addr)) descCache.set(addr, readDescriptor(elf, addr));
    return descCache.get(addr);
  };
  const unresolved = new Set<string>();
  const ambiguous = new Set<string>();
  const anchorCache = new Map<ElfFunction, AnchorResult>();
  const anchorFor = (fn: ElfFunction): FnAnchor | undefined => {
    let r = anchorCache.get(fn);
    if (!r) {
      r = input.anchorOf(fn);
      anchorCache.set(fn, r);
    }
    if (r.status === 'ok') return r.anchor;
    (r.status === 'ambiguous' ? ambiguous : unresolved).add(fn.name);
    return undefined;
  };
  // Descriptor functions carry only a name and __FILE__; the file's base narrows statics.
  const descFns = new Map<string, ElfFunction>();
  const descFn = (d: Descriptor): ElfFunction | undefined => {
    if (!d.func) return undefined;
    const key = `${d.file ?? ''}\0${d.func}`;
    let fn = descFns.get(key);
    if (!fn) {
      fn = { name: d.func, addr: 0, size: 0, isStatic: false };
      if (d.file) fn.fileBase = baseName(d.file);
      descFns.set(key, fn);
    }
    return fn;
  };

  const ctxNames = new Map<number, string>();
  const ctxName = (ctx: number): string =>
    ctxNames.get(ctx) ?? (ctx === CTX_ISR ? 'isr' : ctx === CTX_OTHER ? 'other' : `ctx${ctx}`);
  const stacks = new Map<number, number[]>();
  const stackOf = (ctx: number): number[] => {
    let s = stacks.get(ctx);
    if (!s) stacks.set(ctx, (s = []));
    return s;
  };

  const records: Record<string, number> = {};
  const contexts = new Map<string, number>();
  const events: TraceEvent[] = [];
  let clockHz = first.clockHz;
  let lastUs = 0;
  let dropSum = 0;
  let unmatchedExits = 0;
  // Drain hostmarks "dropped <n>" carry the ring's running total (fbtrace-drain).
  let dropTotal: number | undefined;
  let dropDelta = 0;

  const toUs = (t: bigint): number => {
    const us = clockHz > 0 ? (Number(t - first.t0) * 1e6) / clockHz : 0;
    lastUs = Math.round(us * 1000) / 1000;
    return lastUs;
  };
  const emit = (e: TraceEvent): void => {
    records[e.kind] = (records[e.kind] ?? 0) + 1;
    if (e.ctx !== undefined) contexts.set(e.ctx, (contexts.get(e.ctx) ?? 0) + 1);
    events.push(e);
  };
  const withFn = (e: TraceEvent, fn: ElfFunction | undefined, fallback?: string): TraceEvent => {
    if (fn) {
      e.fn = fn.name;
      const a = anchorFor(fn);
      if (a) e.anchor = a;
    } else if (fallback !== undefined) {
      e.fn = fallback;
      unresolved.add(fallback);
    }
    return e;
  };

  for (const r of parsed.records) {
    switch (r.kind) {
      case 'header':
        clockHz = r.clockHz;
        break;
      case 'ctx':
        ctxNames.set(r.ctx, r.name);
        break;
      case 'enter':
      case 'exit': {
        const fn = elf.functionAt(r.addr);
        const key = fn ? fn.addr : r.addr;
        const stack = stackOf(r.ctx);
        let depth: number;
        if (r.kind === 'enter') {
          stack.push(key);
          depth = stack.length;
        } else {
          const i = stack.lastIndexOf(key);
          if (i < 0) {
            unmatchedExits++;
            depth = stack.length;
          } else {
            depth = i + 1;
            stack.length = i;
          }
        }
        const e: TraceEvent = { kind: r.kind, us: toUs(r.t), ctx: ctxName(r.ctx), depth };
        emit(withFn(e, fn, hex(r.addr)));
        break;
      }
      case 'event':
      case 'mark': {
        const d = descriptor(r.desc);
        const e: TraceEvent = { kind: r.kind, us: toUs(r.t), ctx: ctxName(r.ctx) };
        e.event = d ? d.name : `desc@${hex(r.desc)}`;
        if (r.kind === 'event') {
          const args = new Map<string, number>();
          r.args.forEach((v, i) => args.set(d?.argNames[i] || `a${i}`, v));
          e.args = Object.fromEntries(args);
          const inst = input.instances.find((x) => x.event === e.event && args.has(x.arg));
          if (inst) e.instance = args.get(inst.arg);
        }
        emit(d ? withFn(e, descFn(d)) : e);
        break;
      }
      case 'drop':
        dropSum += r.count;
        emit({ kind: 'drop', us: toUs(r.t), count: r.count });
        break;
      case 'hostmark': {
        const m = /^dropped (\d+)$/.exec(r.text);
        if (m) {
          const n = Number(m[1]);
          // A total below the previous one is a re-initialised ring counting from 0 again.
          if (dropTotal !== undefined) dropDelta += n >= dropTotal ? n - dropTotal : n;
          dropTotal = n;
        }
        emit({ kind: 'hostmark', hostNs: r.hostNs.toString(), text: r.text });
        break;
      }
    }
  }

  let openAtEnd = 0;
  for (const s of stacks.values()) openAtEnd += s.length;

  return {
    events,
    summary: {
      buildId: elfId,
      clockHz: first.clockHz,
      costTicks: first.costTicks,
      durationUs: lastUs,
      records,
      contexts: [...contexts].map(([name, n]) => ({ name, records: n })),
      drops: Math.max(dropSum, parsed.ringDropped ?? 0, dropDelta),
      corrupt: parsed.corrupt,
      unmatchedExits,
      openAtEnd,
      unresolved: [...unresolved].sort(),
      ambiguous: [...ambiguous].sort(),
    },
  };
}
