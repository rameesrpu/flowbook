// Summarizer: decoded trace events → folded call trees per task → reference flow records.
// Pure (no Node imports), so it can move to core later.
import type {
  BlockRecord,
  FlowFileRecord,
  FlowRecord,
  InstanceRecord,
  NodeRecord,
  ReferenceRecord,
  StepRecord,
} from '@flowbook/core';
import type { FnAnchor } from './anchors.js';
import type { TraceEvent } from './decode.js';

export interface FnRef {
  name: string;
  anchor?: FnAnchor;
}

export type Item =
  | { type: 'call'; fn: FnRef; children: Item[]; openAtEnd?: true; cutCalls?: number }
  | {
      type: 'signal';
      kind: 'event' | 'mark';
      fn?: FnRef;
      name: string;
      argNames: string[];
      /** Per arg, every occurrence. */
      values: number[][];
    }
  | { type: 'loop'; count: number; body: Item[] }
  | {
      type: 'variants';
      /** The function (same-function variants) or the leader (a cycle). */
      fn: FnRef;
      count: number;
      /** Set for a leader-aligned cycle, whose variants are segments (item lists). */
      cycle?: true;
      /** One item each for same-function variants; a segment each for a cycle. */
      variants: Variant[];
      /** Counts were summed by a merge: totals over an enclosing loop, not per iteration. */
      total?: true;
    };

export interface Variant {
  count: number;
  items: Item[];
}

type CallItem = Extract<Item, { type: 'call' }>;
type SignalItem = Extract<Item, { type: 'signal' }>;

export interface TaskTree {
  ctx: string;
  firstUs: number;
  items: Item[];
  /** Calls cut by the budget with no kept caller (only at depth 0). */
  cutCalls?: number;
}

export interface RefMeta {
  test: string;
  reference: ReferenceRecord;
  cutDepth?: number;
}

/** Longest block a tandem repeat may span. */
const MAX_PERIOD = 8;
/** Separates a function name from its file base when two functions share the name. */
const DUP_SEP = '.';

const fnKey = (fn: FnRef): string => `${fn.name}\0${fn.anchor?.file ?? ''}`;

const baseName = (p: string): string =>
  p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

// ---------------------------------------------------------------------------------------------
// Trees

interface Frame {
  key: string;
  /** Absent for a call cut by maxDepth. */
  item?: CallItem;
  /** Folds the call's children as they complete. */
  folder?: Folder;
}

interface TaskState {
  ctx: string;
  firstUs: number;
  folder: Folder;
  stack: Frame[];
  /** Calls cut by maxDepth with no kept caller (only at maxDepth 0). */
  cutCalls: number;
}

function fnOf(e: TraceEvent): FnRef {
  const fn: FnRef = { name: e.fn ?? '?' };
  if (e.anchor) fn.anchor = { file: e.anchor.file, symbol: e.anchor.symbol };
  return fn;
}

/**
 * One pass over the events. A call is added to its caller's list when it is complete (at its
 * exit, or at the end of the capture), with its children already folded, so the open lists
 * (task level, calls open at the end) only ever hold finished items and fold as they grow.
 */
function buildTrees(
  events: Iterable<TraceEvent>,
  maxDepth: number | undefined,
): { tasks: TaskTree[]; deepest: number } {
  const tasks = new Map<string, TaskState>();
  let deepest = 0;
  /** The folder of the innermost kept frame below `top` (exclusive), or the task's. */
  const parentFolder = (t: TaskState, top: number): Folder => {
    for (let i = top - 1; i >= 0; i--) if (t.stack[i]!.folder) return t.stack[i]!.folder!;
    return t.folder;
  };
  /** Pops frames down to (and including) index `to`, innermost first. */
  const close = (t: TaskState, to: number, openAtEnd: boolean): void => {
    for (let i = t.stack.length - 1; i >= to; i--) {
      const f = t.stack[i]!;
      if (f.item && f.folder) {
        if (openAtEnd) f.item.openAtEnd = true;
        f.item.children = f.folder.finish();
        parentFolder(t, i).push(f.item);
      }
    }
    t.stack.length = to;
  };
  for (const e of events) {
    if (e.kind === 'drop' || e.kind === 'hostmark' || e.ctx === undefined) continue;
    let t = tasks.get(e.ctx);
    if (!t) {
      t = { ctx: e.ctx, firstUs: e.us ?? 0, folder: new Folder(), stack: [], cutCalls: 0 };
      tasks.set(e.ctx, t);
    }
    const kept = (): Frame | undefined => {
      for (let i = t.stack.length - 1; i >= 0; i--) if (t.stack[i]!.item) return t.stack[i];
      return undefined;
    };
    if (e.kind === 'enter') {
      const fn = fnOf(e);
      const depth = e.depth ?? t.stack.length + 1;
      deepest = Math.max(deepest, depth);
      if (maxDepth !== undefined && depth > maxDepth) {
        const anc = kept()?.item;
        if (anc) anc.cutCalls = (anc.cutCalls ?? 0) + 1;
        else t.cutCalls++;
        t.stack.push({ key: fnKey(fn) });
        continue;
      }
      const item: CallItem = { type: 'call', fn, children: [] };
      t.stack.push({ key: fnKey(fn), item, folder: new Folder() });
    } else if (e.kind === 'exit') {
      const key = fnKey(fnOf(e));
      for (let i = t.stack.length - 1; i >= 0; i--) {
        if (t.stack[i]!.key === key) {
          close(t, i, false);
          break;
        }
      }
    } else {
      const args = e.kind === 'event' ? (e.args ?? {}) : {};
      const argNames = Object.keys(args);
      const anc = kept();
      const sig: SignalItem = {
        type: 'signal',
        kind: e.kind,
        name: e.event ?? '?',
        argNames,
        values: argNames.map((a) => [args[a]!]),
      };
      if (anc) sig.fn = anc.item!.fn;
      (anc?.folder ?? t.folder).push(sig);
    }
  }
  const out: TaskTree[] = [];
  for (const t of tasks.values()) {
    close(t, 0, true);
    const tree: TaskTree = { ctx: t.ctx, firstUs: t.firstUs, items: t.folder.finish() };
    if (t.cutCalls > 0) tree.cutCalls = t.cutCalls;
    out.push(tree);
  }
  // By name, not first activity: start order varies run to run, so it would reorder reference flows.
  out.sort((a, b) => (a.ctx < b.ctx ? -1 : a.ctx > b.ctx ? 1 : 0));
  return { tasks: out, deepest };
}
// ---------------------------------------------------------------------------------------------
// Shapes and folding

/**
 * Shape key (built from child shape ids, so O(children)) → small integer id. Reset per
 * `summarizeRun`, so a long-lived process does not keep every shape it ever saw.
 */
let shapeIds = new Map<string, number>();
let shapes = new WeakMap<Item, number>();

function intern(key: string): number {
  let id = shapeIds.get(key);
  if (id === undefined) {
    id = shapeIds.size;
    shapeIds.set(key, id);
  }
  return id;
}

function shape(item: Item): number {
  const cached = shapes.get(item);
  if (cached !== undefined) return cached;
  let s: string;
  switch (item.type) {
    case 'call':
      s = `C(${fnKey(item.fn)},${item.openAtEnd ? 1 : ''},${item.cutCalls ?? ''})[${item.children.map(shape).join(',')}]`;
      break;
    case 'signal':
      s = `S(${item.kind},${JSON.stringify(item.name)},${JSON.stringify(item.argNames)})`;
      break;
    case 'loop':
      s = `L(${item.count})[${item.body.map(shape).join(',')}]`;
      break;
    case 'variants':
      s = item.cycle ? `V(${fnKey(item.fn)},cycle)` : `V(${fnKey(item.fn)})`;
      break;
  }
  const id = intern(s);
  shapes.set(item, id);
  return id;
}

/** Deep copy. */
function clone(item: Item): Item {
  let copy: Item;
  switch (item.type) {
    case 'call':
      copy = { ...item, fn: { ...item.fn }, children: item.children.map(clone) };
      break;
    case 'signal':
      copy = { ...item, argNames: [...item.argNames], values: item.values.map((v) => [...v]) };
      break;
    case 'loop':
      copy = { ...item, body: item.body.map(clone) };
      break;
    case 'variants':
      copy = {
        ...item,
        fn: { ...item.fn },
        variants: item.variants.map((v) => ({ count: v.count, items: v.items.map(clone) })),
      };
      break;
  }
  return copy;
}

/** Shape key of an item list (a segment). */
const listKey = (items: Item[]): string => items.map(shape).join(',');

/** Merges `src` into `dst` item by item; both have the same shapes. */
function mergeList(dst: Item[], src: Item[]): void {
  dst.forEach((d, i) => merge(d, src[i]!));
}

/** Merges `src` into `dst`; both have the same shape. Signal values are concatenated. */
function merge(dst: Item, src: Item): void {
  if (dst.type === 'call' && src.type === 'call') {
    dst.children.forEach((c, i) => merge(c, src.children[i]!));
  } else if (dst.type === 'signal' && src.type === 'signal') {
    dst.values.forEach((v, i) => v.push(...src.values[i]!));
  } else if (dst.type === 'loop' && src.type === 'loop') {
    dst.body.forEach((c, i) => merge(c, src.body[i]!));
  } else if (dst.type === 'variants' && src.type === 'variants') {
    dst.total = true;
    dst.count += src.count;
    for (const v of src.variants) {
      const key = listKey(v.items);
      const same = dst.variants.find((d) => listKey(d.items) === key);
      if (same) {
        same.count += v.count;
        mergeList(same.items, v.items);
      } else dst.variants.push({ count: v.count, items: v.items.map(clone) });
    }
  }
}

function tandem(list: Item[]): Item[] {
  const sh = list.map(shape);
  const out: Item[] = [];
  let i = 0;
  while (i < list.length) {
    let bestP = 0;
    let bestK = 0;
    for (let p = 1; p <= MAX_PERIOD && i + p <= list.length; p++) {
      let k = 1;
      for (;;) {
        const start = i + k * p;
        if (start + p > list.length) break;
        let same = true;
        for (let j = 0; j < p && same; j++) same = sh[start + j] === sh[i + j];
        if (!same) break;
        k++;
      }
      if (k >= 2 && p * k > bestP * bestK) {
        bestP = p;
        bestK = k;
      }
    }
    if (bestK >= 2) {
      const body = list.slice(i, i + bestP).map(clone);
      for (let r = 1; r < bestK; r++) {
        body.forEach((b, j) => merge(b, list[i + r * bestP + j]!));
      }
      out.push({ type: 'loop', count: bestK, body: foldLevel(body) });
      i += bestP * bestK;
    } else {
      out.push(list[i]!);
      i++;
    }
  }
  return out;
}

interface FnUnit {
  key: string;
  call: CallItem;
  count: number;
}

function unitOf(item: Item): FnUnit | undefined {
  if (item.type === 'call') return { key: fnKey(item.fn), call: item, count: 1 };
  const call = item.type === 'loop' && item.body.length === 1 ? item.body[0] : undefined;
  if (item.type === 'loop' && call?.type === 'call') {
    return { key: fnKey(call.fn), call, count: item.count };
  }
  return undefined;
}

function variants(list: Item[]): Item[] {
  const units = list.map(unitOf);
  const out: Item[] = [];
  let i = 0;
  while (i < list.length) {
    const u = units[i];
    let j = i + 1;
    if (u) while (j < list.length && units[j]?.key === u.key) j++;
    const run = units.slice(i, j) as FnUnit[];
    if (u && run.length >= 2 && new Set(run.map((r) => shape(r.call))).size >= 2) {
      const entries: Variant[] = [];
      const byShape = new Map<number, Variant>();
      for (const r of run) {
        const s = shape(r.call);
        const have = byShape.get(s);
        if (have) {
          have.count += r.count;
          merge(have.items[0]!, r.call);
        } else {
          const entry = { count: r.count, items: [clone(r.call)] };
          byShape.set(s, entry);
          entries.push(entry);
        }
      }
      out.push({
        type: 'variants',
        fn: u.call.fn,
        count: run.reduce((n, r) => n + r.count, 0),
        variants: entries,
      });
    } else {
      out.push(...list.slice(i, j));
    }
    i = j;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Cycles: leader-aligned segments after variants (an inline dispatch loop with no call per
// iteration: `recv hA recv hB recv hA …`).

type LoopItem = Extract<Item, { type: 'loop' }>;

/** A run of one segment shape: `count` occurrences of `items`. */
interface Seg {
  count: number;
  items: Item[];
}

/**
 * The function an item leads with: a call, a variants item (of the function, or a cycle's
 * leader), a loop whose body starts with such an item.
 */
function leadOf(item: Item): FnRef | undefined {
  switch (item.type) {
    case 'call':
    case 'variants':
      return item.fn;
    case 'loop':
      return leadOf(item.body[0]!);
    case 'signal':
      return undefined;
  }
}

function leadKey(item: Item): string | undefined {
  const fn = leadOf(item);
  return fn && fnKey(fn);
}

type GroupItem = LoopItem | Extract<Item, { type: 'variants'; cycle: true }>;

/**
 * An item that stands for whole segments of its leader: a cycle (tandem refolds loop bodies,
 * so one can sit inside a loop), or a loop that leads with a function and is not a loop over a
 * single call (that one is an ordinary leader, like the call itself). A loop's body cut at
 * that function's leaders gives segments, each occurring `count` times.
 */
function isGroup(item: Item): item is GroupItem {
  if (item.type === 'variants') return item.cycle === true;
  return (
    item.type === 'loop' &&
    !(item.body.length === 1 && item.body[0]!.type === 'call') &&
    leadOf(item) !== undefined
  );
}

/** The segments of `list[a..b)`, which starts at a leader for `key`, each `mult` times. */
function segmentsOf(
  list: Item[],
  a: number,
  b: number,
  key: string,
  mult: number,
  out: Seg[],
): void {
  const first = list[a]!;
  if (b - a === 1 && first.type === 'variants' && first.cycle) {
    for (const v of first.variants) out.push({ count: mult * v.count, items: v.items });
  } else if (b - a === 1 && first.type === 'loop' && isGroup(first)) {
    const body = first.body;
    let from = 0;
    for (let to = 1; to <= body.length; to++) {
      if (to < body.length && leadKey(body[to]!) !== key) continue;
      segmentsOf(body, from, to, key, mult * first.count, out);
      from = to;
    }
  } else out.push({ count: mult, items: list.slice(a, b) });
}

/**
 * Length of the last segment of a run (it has no next leader to end it): the longest prefix of
 * `list[cur..end)`, at most MAX_PERIOD items, whose shape is already in the run; a whole-segment
 * loop alone is complete by itself, and joins when all its segment shapes are already in the run
 * (a last segment never brings a new shape). 0 when nothing fits: the run ends before `cur`.
 */
function lastLength(
  list: Item[],
  cur: number,
  end: number,
  key: string,
  has: (k: string) => boolean,
): number {
  for (let len = Math.min(MAX_PERIOD, end - cur); len >= 1; len--) {
    if (len === 1 && isGroup(list[cur]!)) {
      const segs: Seg[] = [];
      segmentsOf(list, cur, cur + 1, key, 1, segs);
      return segs.every((g) => has(listKey(g.items))) ? 1 : 0;
    }
    if (has(listKey(list.slice(cur, cur + len)))) return len;
  }
  return 0;
}

/** Occurrences of one segment shape a run needs before it folds. */
const FOLD_REPEATS = 3;

/**
 * Segment shapes of a run being scanned, fed one list piece at a time (a literal segment or a
 * group). `repeated` once some shape occurs FOLD_REPEATS times: a literal piece counts once, a
 * single-segment group (`[recv hA]×3`) counts its loop count. A multi-segment group
 * (`[x a x b]×2`) counts each of its shapes once: tandem already kept that order, so its count is
 * no repeat across positions; its shapes need occurrences in other pieces.
 * Monotone: once set, more pieces cannot unset it.
 */
class SegCounts {
  /** Shape key → occurrences counted so far. */
  private readonly pieces = new Map<string, number>();
  readonly segs: Seg[] = [];
  repeated = false;

  add(segs: Seg[]): void {
    const counts = new Map<string, number>();
    if (segs.length === 1) counts.set(listKey(segs[0]!.items), segs[0]!.count);
    else for (const g of segs) counts.set(listKey(g.items), 1);
    for (const [k, c] of counts) {
      const n = (this.pieces.get(k) ?? 0) + c;
      this.pieces.set(k, n);
      if (n >= FOLD_REPEATS) this.repeated = true;
    }
    this.segs.push(...segs);
  }

  readonly has = (k: string): boolean => this.pieces.has(k);

  /**
   * Whether a run with a subset of these pieces could still fold through its last segment at
   * `list[cur..end)`: its shapes are fewer, so it may take a shorter literal prefix than this run
   * did, one that already occurs FOLD_REPEATS - 1 times here. (A loop as the last segment is
   * monotone: fewer shapes, it joins no more often.)
   */
  suffixMayFold(list: Item[], cur: number, end: number): boolean {
    for (let len = Math.min(MAX_PERIOD, end - cur); len >= 1; len--) {
      if (len === 1 && isGroup(list[cur]!)) return false;
      const n = this.pieces.get(listKey(list.slice(cur, cur + len))) ?? 0;
      if (n + 1 >= FOLD_REPEATS) return true;
    }
    return false;
  }
}

/** A run known to fold: segments merged per shape, in first-occurrence order. */
class CycleRun {
  private readonly entries: Variant[] = [];
  private readonly byKey = new Map<string, Variant>();
  private total = 0;
  /** List items the run covers. */
  private size = 0;

  constructor(
    readonly key: string,
    private readonly first: Item,
  ) {}

  readonly has = (k: string): boolean => this.byKey.has(k);

  add(segs: Seg[], size: number): void {
    this.size += size;
    for (const g of segs) {
      this.total += g.count;
      const k = listKey(g.items);
      const have = this.byKey.get(k);
      if (have) {
        have.count += g.count;
        mergeList(have.items, g.items);
      } else {
        const entry = { count: g.count, items: g.items.map(clone) };
        this.byKey.set(k, entry);
        this.entries.push(entry);
      }
    }
  }

  /** One shape: a plain loop. Several: a cycle variants item. A single list item: itself. */
  emit(): Item {
    if (this.size === 1) return this.first;
    if (this.entries.length === 1) {
      return { type: 'loop', count: this.total, body: this.entries[0]!.items };
    }
    return {
      type: 'variants',
      fn: leadOf(this.first)!,
      count: this.total,
      cycle: true,
      variants: this.entries,
    };
  }
}

/**
 * Folds runs of segments that start at a recurring leader (an item whose function recurs within
 * MAX_PERIOD positions), when some segment shape occurs at least FOLD_REPEATS times.
 */
function cycles(list: Item[]): Item[] {
  const keys = list.map(leadKey);
  const out: Item[] = [];
  let i = 0;
  while (i < list.length) {
    const key = keys[i];
    const nextLeader = (from: number): number => {
      for (let j = from + 1; j <= from + MAX_PERIOD && j < list.length; j++) {
        if (keys[j] === key) return j;
      }
      return -1;
    };
    if (key === undefined || nextLeader(i) < 0) {
      out.push(list[i]!);
      i++;
      continue;
    }
    const run = new SegCounts();
    const add = (a: number, b: number): void => {
      const segs: Seg[] = [];
      segmentsOf(list, a, b, key, 1, segs);
      run.add(segs);
    };
    let cur = i;
    for (let nb = nextLeader(cur); nb >= 0; nb = nextLeader(cur)) {
      add(cur, nb);
      cur = nb;
    }
    const len = lastLength(list, cur, list.length, key, run.has);
    if (len > 0) add(cur, cur + len);
    cur += len;
    if (!run.repeated) {
      out.push(list[i]!);
      i++;
      continue;
    }
    const fold = new CycleRun(key, list[i]!);
    fold.add(run.segs, cur - i);
    out.push(fold.emit());
    i = cur;
  }
  return out;
}

/** Undecided items the cycles stage holds before it scans again (it doubles as they grow). */
const MIN_PROBE = 4 * (MAX_PERIOD + 1);

/**
 * The cycles pass over a stream of variants output; `finish()` gives `cycles` on the whole
 * list. Raw items are held only until the run at the head is decided: no fold (the head item
 * goes out), or a repeated shape (then segments are merged as they complete, holding at most
 * MAX_PERIOD + 1 items of lookahead).
 */
class CyclesStage {
  private readonly out: Item[] = [];
  private buf: Item[] = [];
  private keys: (string | undefined)[] = [];
  /** Index of the head in `buf`. */
  private head = 0;
  /** Absolute position of the head in the stream. */
  private pos = 0;
  private run: CycleRun | undefined;
  /**
   * Per leader key, the end of a run already scanned without a repeat: a later leader inside it
   * starts a suffix of that run, which cannot repeat either (set only when its last segment
   * cannot make a suffix fold, see `SegCounts.suffixMayFold`).
   */
  private readonly skip = new Map<string, number>();
  private probeAt = MIN_PROBE;

  push(item: Item): void {
    this.buf.push(item);
    this.keys.push(leadKey(item));
    if (this.run || this.buf.length - this.head >= this.probeAt) {
      this.pump(false);
      this.probeAt = Math.max(MIN_PROBE, 2 * (this.buf.length - this.head));
    }
  }

  finish(): Item[] {
    this.pump(true);
    return this.out;
  }

  /** Leader for `key` within MAX_PERIOD after head + `from`, relative to head; -1 if none yet. */
  private nextLeader(from: number, key: string): number {
    const end = Math.min(this.head + from + MAX_PERIOD, this.buf.length - 1);
    for (let j = this.head + from + 1; j <= end; j++)
      if (this.keys[j] === key) return j - this.head;
    return -1;
  }

  private segs(a: number, b: number, key: string): Seg[] {
    const out: Seg[] = [];
    segmentsOf(this.buf, this.head + a, this.head + b, key, 1, out);
    return out;
  }

  private drop(n: number): void {
    this.head += n;
    this.pos += n;
    if (this.head > 1024 && this.head * 2 > this.buf.length) {
      this.buf = this.buf.slice(this.head);
      this.keys = this.keys.slice(this.head);
      this.head = 0;
    }
  }

  private pump(atEnd: boolean): void {
    for (;;) {
      const avail = this.buf.length - this.head;
      const run = this.run;
      if (run) {
        // The head starts the run's next segment.
        const nb = this.nextLeader(0, run.key);
        if (nb >= 0) {
          run.add(this.segs(0, nb, run.key), nb);
          this.drop(nb);
          continue;
        }
        if (!atEnd && avail < MAX_PERIOD + 1) return;
        const len = lastLength(this.buf, this.head, this.buf.length, run.key, run.has);
        if (len > 0) run.add(this.segs(0, len, run.key), len);
        this.drop(len);
        this.out.push(run.emit());
        this.run = undefined;
        continue;
      }
      if (avail === 0) return;
      const key = this.keys[this.head];
      if (key !== undefined && (this.skip.get(key) ?? -1) <= this.pos) {
        const r = this.probe(key, atEnd);
        if (r === 'wait') return;
        if (r === 'fold') continue;
      }
      this.out.push(this.buf[this.head]!);
      this.drop(1);
    }
  }

  /** Scans the run starting at the head, as `cycles` does, without merging until it repeats. */
  private probe(key: string, atEnd: boolean): 'wait' | 'none' | 'fold' {
    const avail = this.buf.length - this.head;
    const counts = new SegCounts();
    let cur = 0;
    for (;;) {
      const nb = this.nextLeader(cur, key);
      if (nb < 0) break;
      counts.add(this.segs(cur, nb, key));
      cur = nb;
      if (counts.repeated) {
        // Folds whatever follows: merge from here on.
        this.run = new CycleRun(key, this.buf[this.head]!);
        this.run.add(counts.segs, cur);
        this.drop(cur);
        return 'fold';
      }
    }
    if (!atEnd && avail < cur + MAX_PERIOD + 1) return 'wait';
    if (cur === 0) return 'none';
    const at = this.head + cur;
    const len = lastLength(this.buf, at, this.buf.length, key, counts.has);
    const suffixMayFold = counts.suffixMayFold(this.buf, at, this.buf.length);
    if (len > 0) counts.add(this.segs(cur, cur + len, key));
    if (counts.repeated) {
      const fold = new CycleRun(key, this.buf[this.head]!);
      fold.add(counts.segs, cur + len);
      this.drop(cur + len);
      this.out.push(fold.emit());
      return 'fold';
    }
    if (!suffixMayFold) this.skip.set(key, this.pos + cur + len);
    return 'none';
  }
}

/** Folds one list whose items are already folded inside. */
function foldLevel(list: Item[]): Item[] {
  return cycles(variants(tandem(list)));
}

/** Unfolded items an open list may hold before it is folded incrementally. */
let foldThreshold = 256;

/** @internal Tests only: lower the threshold to exercise the incremental path. */
export function setFoldThreshold(n: number): number {
  const before = foldThreshold;
  foldThreshold = n;
  return before;
}

/** The variants pass over a stream of tandem output; same result as `variants` on the list. */
class VariantsStage {
  constructor(private readonly out: CyclesStage) {}
  private key: string | undefined;
  private fn: FnRef | undefined;
  /** The run so far while it has one shape (kept as is unless a second shape turns up). */
  private items: Item[] = [];
  private units: FnUnit[] = [];
  /** Set once the run has two shapes: it becomes a variants item. */
  private acc:
    | {
        count: number;
        entries: Variant[];
        byShape: Map<number, Variant>;
      }
    | undefined;

  push(item: Item): void {
    const u = unitOf(item);
    if (u && this.key !== undefined && u.key === this.key) {
      this.add(u, item);
      return;
    }
    this.flush();
    if (u) {
      this.key = u.key;
      this.fn = u.call.fn;
      this.add(u, item);
    } else this.out.push(item);
  }

  private add(u: FnUnit, item: Item): void {
    if (this.acc) {
      this.accumulate(u);
      return;
    }
    this.units.push(u);
    this.items.push(item);
    if (shape(u.call) !== shape(this.units[0]!.call)) {
      this.acc = { count: 0, entries: [], byShape: new Map() };
      for (const r of this.units) this.accumulate(r);
      this.units = [];
      this.items = [];
    }
  }

  private accumulate(r: FnUnit): void {
    const acc = this.acc!;
    acc.count += r.count;
    const s = shape(r.call);
    const have = acc.byShape.get(s);
    if (have) {
      have.count += r.count;
      merge(have.items[0]!, r.call);
    } else {
      const entry = { count: r.count, items: [clone(r.call)] };
      acc.byShape.set(s, entry);
      acc.entries.push(entry);
    }
  }

  flush(): void {
    if (this.acc) {
      this.out.push({
        type: 'variants',
        fn: this.fn!,
        count: this.acc.count,
        variants: this.acc.entries,
      });
    } else for (const item of this.items) this.out.push(item);
    this.key = undefined;
    this.fn = undefined;
    this.items = [];
    this.units = [];
    this.acc = undefined;
  }
}

/** A repeat found at the start of `pending` whose extent is not known yet. */
interface OpenRepeat {
  shapes: number[];
  /** First repetition (cloned) with the values of every complete repetition merged in. */
  body: Item[];
  count: number;
}

/**
 * Folds a list as it grows; `finish()` returns exactly `foldLevel(<all pushed items>)`.
 * Tandem decisions are made only when no later item can change them: at a position where
 * every period's repeat has ended on a mismatch. A repeat that runs to the end of the data and
 * can no longer lose (the smallest such period, clearly ahead of every ended one) is kept as
 * an open repeat: its body absorbs further repetitions, so `×k[body]` + body → `×(k+1)`.
 */
class Folder {
  private pending: Item[] = [];
  private repeat: OpenRepeat | undefined;
  private readonly cycles = new CyclesStage();
  private readonly stage = new VariantsStage(this.cycles);
  private next = foldThreshold;
  /** Set once anything went to the stages; until then `finish` folds the list in one go. */
  private streamed = false;

  push(item: Item): void {
    this.pending.push(item);
    if (this.pending.length > this.next) {
      this.streamed = true;
      this.step();
      this.next = Math.max(foldThreshold, this.pending.length * 2);
    }
  }

  finish(): Item[] {
    if (!this.streamed) return foldLevel(this.pending);
    this.extendRepeat(true);
    for (const item of tandem(this.pending)) this.stage.push(item);
    this.pending = [];
    this.stage.flush();
    return this.cycles.finish();
  }

  private emitRepeat(): void {
    const r = this.repeat!;
    this.stage.push({ type: 'loop', count: r.count, body: foldLevel(r.body) });
    this.repeat = undefined;
  }

  /** Feeds `pending` to the open repeat; closes it on a mismatch (or at the end). */
  private extendRepeat(atEnd: boolean): void {
    const r = this.repeat;
    if (!r) return;
    const p = r.shapes.length;
    const list = this.pending;
    let i = 0;
    for (;;) {
      let matched = 0;
      while (
        matched < p &&
        i + matched < list.length &&
        shape(list[i + matched]!) === r.shapes[matched]
      ) {
        matched++;
      }
      if (matched === p) {
        r.body.forEach((b, j) => merge(b, list[i + j]!));
        r.count++;
        i += p;
        continue;
      }
      if (i + matched >= list.length && !atEnd) break; // a partial repetition: wait for more
      this.emitRepeat();
      break;
    }
    this.pending = list.slice(i);
  }

  private step(): void {
    this.extendRepeat(false);
    if (this.repeat) return;
    const list = this.pending;
    const sh = list.map(shape);
    const out: Item[] = [];
    let i = 0;
    while (i < list.length) {
      let bestP = 0;
      let bestK = 0;
      let open = false;
      const reach: { p: number; k: number }[] = [];
      for (let p = 1; p <= MAX_PERIOD; p++) {
        if (i + p > list.length) {
          open = true;
          continue;
        }
        let k = 1;
        let ended = false;
        for (;;) {
          const start = i + k * p;
          if (start + p > list.length) break;
          let same = true;
          for (let j = 0; j < p && same; j++) same = sh[start + j] === sh[i + j];
          if (!same) {
            ended = true;
            break;
          }
          k++;
        }
        if (!ended) {
          // A partial repetition at the end may still mismatch; if not, the repeat may grow.
          let partial = true;
          const start = i + k * p;
          for (let j = 0; start + j < list.length && partial; j++)
            partial = sh[start + j] === sh[i + j];
          if (partial) {
            open = true;
            reach.push({ p, k });
          } else ended = true;
        }
        if (k >= 2 && p * k > bestP * bestK) {
          bestP = p;
          bestK = k;
        }
      }
      if (open) {
        // Undecided. Keep a repeat that runs to the end and can no longer lose.
        const r0 = reach[0];
        if (
          r0 &&
          r0.k >= 2 &&
          list.length - i >= 4 * MAX_PERIOD &&
          reach.every((r) => r.p % r0.p === 0) &&
          bestP === r0.p
        ) {
          let lead = true;
          for (let p = 1; p <= MAX_PERIOD && lead; p++) {
            if (reach.some((r) => r.p === p)) continue;
            lead = this.endedProduct(sh, i, p) < r0.p * r0.k;
          }
          if (lead) {
            for (const item of out) this.stage.push(item);
            const body = list.slice(i, i + r0.p).map(clone);
            for (let r = 1; r < r0.k; r++)
              body.forEach((b, j) => merge(b, list[i + r * r0.p + j]!));
            this.repeat = { shapes: sh.slice(i, i + r0.p), body, count: r0.k };
            this.pending = list.slice(i + r0.p * r0.k);
            this.extendRepeat(false);
            return;
          }
        }
        break;
      }
      if (bestK >= 2) {
        const body = list.slice(i, i + bestP).map(clone);
        for (let r = 1; r < bestK; r++) body.forEach((b, j) => merge(b, list[i + r * bestP + j]!));
        out.push({ type: 'loop', count: bestK, body: foldLevel(body) });
        i += bestP * bestK;
      } else {
        out.push(list[i]!);
        i++;
      }
    }
    for (const item of out) this.stage.push(item);
    this.pending = list.slice(i);
  }

  /** p·k of the (ended) repeat of period `p` at `i`, or 0 when it has fewer than 2 repetitions. */
  private endedProduct(sh: number[], i: number, p: number): number {
    let k = 1;
    for (;;) {
      const start = i + k * p;
      if (start + p > sh.length) break;
      let same = true;
      for (let j = 0; j < p && same; j++) same = sh[start + j] === sh[i + j];
      if (!same) break;
      k++;
    }
    return k >= 2 ? p * k : 0;
  }
}

// ---------------------------------------------------------------------------------------------
// Public API

/**
 * Events of one run: an iterable (an array, or anything iterated once), or a factory giving a
 * fresh pass each time it is called. `summarizeWithBudget` may need several passes, so give it
 * an array or a factory when the events come from a one-shot iterator (a database cursor).
 */
export type EventSource = Iterable<TraceEvent> | (() => Iterable<TraceEvent>);

function passes(events: EventSource): () => Iterable<TraceEvent> {
  if (typeof events === 'function') return events;
  let used = false;
  return () => {
    const it = events[Symbol.iterator]();
    const oneShot = (it as unknown) === events;
    if (oneShot && used)
      throw new Error('a one-shot event iterator cannot be read twice; pass a factory');
    used = true;
    return { [Symbol.iterator]: () => it };
  };
}

export function summarizeRun(
  events: EventSource,
  opts: { instances: InstanceRecord[]; maxDepth?: number },
): TaskTree[] {
  return summarize(passes(events)(), opts.maxDepth).tasks;
}

function summarize(
  events: Iterable<TraceEvent>,
  maxDepth: number | undefined,
): { tasks: TaskTree[]; deepest: number } {
  shapeIds = new Map();
  shapes = new WeakMap();
  return buildTrees(events, maxDepth);
}

function itemSteps(item: Item): number {
  switch (item.type) {
    case 'call':
      return 1 + item.children.reduce((n, c) => n + itemSteps(c), 0);
    case 'signal':
      return 1;
    case 'loop':
      return item.body.reduce((n, c) => n + itemSteps(c), 0);
    case 'variants':
      return item.variants.reduce((n, v) => n + v.items.reduce((m, c) => m + itemSteps(c), 0), 0);
  }
}

export function countSteps(tasks: TaskTree[]): number {
  return tasks.reduce(
    (n, t) => n + (t.cutCalls ? 1 : 0) + t.items.reduce((m, i) => m + itemSteps(i), 0),
    0,
  );
}

export function summarizeWithBudget(
  events: EventSource,
  opts: { instances: InstanceRecord[]; maxSteps: number },
): { tasks: TaskTree[]; cutDepth?: number } {
  const pass = passes(events);
  const { tasks: full, deepest } = summarize(pass(), undefined);
  if (countSteps(full) <= opts.maxSteps) return { tasks: full };
  if (deepest === 0) return { tasks: full };
  // The deepest cut depth whose step count fits, or 0 when none does. Cutting deeper keeps
  // more calls, and items equal in shape at depth d+1 are equal at d too (the cut count is
  // implied by the children), so the count grows with the depth and a binary search picks
  // what a scan from the deepest level down would. Try deepest-1 first (the common case: one
  // more pass), then bisect [0, deepest-2]: O(log depth) passes over the events. No early
  // abort: folding can shrink a list late in a pass, so a running count is no lower bound.
  const at = (d: number): TaskTree[] => summarize(pass(), d).tasks;
  const fits = (tasks: TaskTree[]): boolean => countSteps(tasks) <= opts.maxSteps;
  const first = at(deepest - 1);
  if (fits(first) || deepest - 1 === 0) return { tasks: first, cutDepth: deepest - 1 };
  let best: { tasks: TaskTree[]; d: number } | undefined;
  let lo = 0;
  let hi = deepest - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const tasks = at(mid);
    if (fits(tasks)) {
      best = { tasks, d: mid };
      lo = mid + 1;
    } else {
      if (mid === 0) best ??= { tasks, d: 0 };
      hi = mid - 1;
    }
  }
  return { tasks: best!.tasks, cutDepth: best!.d };
}

function valuesLabel(arg: string, values: number[]): string {
  const distinct = [...new Set(values)].sort((a, b) => a - b);
  if (distinct.length === 1) return `${arg}=${distinct[0]}`;
  if (distinct.length <= 4) return `${arg}∈{${distinct.join(',')}}`;
  return `${arg} ${distinct[0]}–${distinct[distinct.length - 1]}`;
}

export function signalLabel(s: SignalItem, instances: InstanceRecord[]): string {
  if (s.kind === 'mark') return `mark ${s.name}`;
  if (s.argNames.length === 0) return s.name;
  const inst = instances.find((x) => x.event === s.name);
  const parts = s.argNames.map((arg, i) => {
    const values = s.values[i] ?? [];
    let label = valuesLabel(arg, values);
    if (inst && inst.arg === arg) label += ` (${new Set(values).size} instances)`;
    return label;
  });
  return `${s.name} ${parts.join(', ')}`;
}

function callLabel(c: CallItem): string {
  let label = c.fn.name;
  if (c.openAtEnd) label += ' (open at end)';
  if (c.cutCalls) label += ` (+${c.cutCalls} calls below)`;
  return label;
}

const loopLabel = (count: number): string => `×${count}`;
type VariantsItem = Extract<Item, { type: 'variants' }>;
/** `in total` when the counts were summed over the iterations of an enclosing loop. */
const inTotal = (v: VariantsItem): string => (v.total ? ' in total' : '');
const variantsLabel = (v: VariantsItem): string =>
  `${v.fn.name}${v.cycle ? ' …' : ''} ×${v.count}${inTotal(v)}, ${v.variants.length} variants, order not kept`;
const variantLabel = (v: VariantsItem, i: number): string =>
  `variant ${i + 1}: ×${v.variants[i]!.count}${inTotal(v)}`;
const parLabel = (ctx: string): string => `task ${ctx}`;
/** Self-step on a task node whose calls were all cut by the budget. */
const taskCutLabel = (ctx: string, n: number): string => `task ${ctx} (+${n} calls below)`;

export function renderText(
  tasks: TaskTree[],
  opts: { instances: InstanceRecord[]; ctx?: string },
): string[] {
  const lines: string[] = [];
  const pad = (n: number): string => '  '.repeat(n);
  const walk = (item: Item, level: number): void => {
    switch (item.type) {
      case 'call':
        lines.push(pad(level) + callLabel(item));
        for (const c of item.children) walk(c, level + 1);
        break;
      case 'signal':
        lines.push(pad(level) + signalLabel(item, opts.instances));
        break;
      case 'loop':
        lines.push(pad(level) + loopLabel(item.count));
        for (const c of item.body) walk(c, level + 1);
        break;
      case 'variants':
        lines.push(pad(level) + variantsLabel(item));
        item.variants.forEach((v, i) => {
          lines.push(pad(level + 1) + variantLabel(item, i));
          for (const c of v.items) walk(c, level + 2);
        });
        break;
    }
  };
  for (const t of tasks) {
    if (opts.ctx !== undefined && t.ctx !== opts.ctx) continue;
    lines.push(parLabel(t.ctx));
    const cut = t.cutCalls;
    if (cut) lines.push(pad(1) + taskCutLabel(t.ctx, cut));
    for (const item of t.items) walk(item, 1);
  }
  return lines;
}

/** Every character outside `[A-Za-z0-9._-]` becomes `-`. */
export function refSlug(test: string): string {
  return test.replace(/[^A-Za-z0-9._-]/g, '-');
}

/** Node id from a function name; ids must start with a letter or digit. */
function nameId(name: string): string {
  const slug = refSlug(name);
  return /^[A-Za-z0-9]/.test(slug) ? slug : `fn.${slug}`;
}

/** Function refs in first-use order (depth-first, tasks in order). */
function functionsInOrder(tasks: TaskTree[]): FnRef[] {
  const seen = new Map<string, FnRef>();
  const walk = (item: Item): void => {
    switch (item.type) {
      case 'call':
        if (!seen.has(fnKey(item.fn))) seen.set(fnKey(item.fn), item.fn);
        item.children.forEach(walk);
        break;
      case 'loop':
        item.body.forEach(walk);
        break;
      case 'variants':
        item.variants.forEach((v) => v.items.forEach(walk));
        break;
      case 'signal':
        break;
    }
  };
  for (const t of tasks) t.items.forEach(walk);
  return [...seen.values()];
}

/** Gives out ids once; a taken id gets `-2`, `-3`, … in first-use order. */
function idAllocator(): (id: string) => string {
  const used = new Set<string>();
  return (id) => {
    let out = id;
    for (let n = 2; used.has(out); n++) out = `${id}-${n}`;
    used.add(out);
    return out;
  };
}

function functionIds(fns: FnRef[], unique: (id: string) => string): Map<string, string> {
  const byName = new Map<string, number>();
  for (const f of fns) byName.set(f.name, (byName.get(f.name) ?? 0) + 1);
  const bases = new Map<string, number>();
  const ids = new Map<string, string>();
  const want = fns.map((f) => {
    if (byName.get(f.name)! < 2) return nameId(f.name);
    const file = f.anchor?.file;
    const id = `${nameId(f.name)}${DUP_SEP}${file ? refSlug(baseName(file)) : 'unresolved'}`;
    bases.set(id, (bases.get(id) ?? 0) + 1);
    return id;
  });
  fns.forEach((f, i) => {
    let id = want[i]!;
    // Same name and same file base in two directories: use the whole path.
    const file = f.anchor?.file;
    if (bases.get(id)! > 1 && file) id = `${nameId(f.name)}${DUP_SEP}${refSlug(file)}`;
    ids.set(fnKey(f), unique(id));
  });
  return ids;
}

export function toFlowRecords(
  tasks: TaskTree[],
  meta: RefMeta,
  instances: InstanceRecord[],
): FlowFileRecord[] {
  const unique = idAllocator();
  const taskIds = tasks.map((t) => unique(`task.${refSlug(t.ctx)}`));
  const fns = functionsInOrder(tasks);
  const fnIds = functionIds(fns, unique);
  const idOf = (fn: FnRef): string => fnIds.get(fnKey(fn))!;

  const steps: StepRecord[] = [];
  const blocks: BlockRecord[] = [];
  const open: BlockRecord[] = [];
  const openBlock = (type: BlockRecord['type'], label: string): BlockRecord => {
    const b: BlockRecord = { kind: 'block', id: `b${blocks.length + 1}`, type, label, steps: [] };
    blocks.push(b);
    open.push(b);
    return b;
  };
  const closeBlock = (): void => {
    open.pop();
  };
  const step = (from: string, to: string, label: string, type: StepRecord['type']): void => {
    const n = steps.length + 1;
    const id = `s${n}`;
    steps.push({ kind: 'step', id, seq: n, from, to, label, type });
    for (const b of open) b.steps.push(id);
  };
  const emit = (item: Item, parent: string): void => {
    switch (item.type) {
      case 'call': {
        const to = idOf(item.fn);
        step(parent, to, callLabel(item), 'call');
        for (const c of item.children) emit(c, to);
        break;
      }
      case 'signal':
        step(parent, parent, signalLabel(item, instances), 'signal');
        break;
      case 'loop':
        openBlock('loop', loopLabel(item.count));
        for (const c of item.body) emit(c, parent);
        closeBlock();
        break;
      case 'variants':
        openBlock('loop', variantsLabel(item));
        item.variants.forEach((v, i) => {
          openBlock('loop', variantLabel(item, i));
          for (const c of v.items) emit(c, parent);
          closeBlock();
        });
        closeBlock();
        break;
    }
  };

  const taskNodes: NodeRecord[] = [];
  tasks.forEach((t, i) => {
    const cut = t.cutCalls;
    if (t.items.length === 0 && !cut) return;
    const id = taskIds[i]!;
    taskNodes.push({ kind: 'node', id, title: parLabel(t.ctx) });
    openBlock('par', parLabel(t.ctx));
    if (cut) step(id, id, taskCutLabel(t.ctx, cut), 'signal');
    for (const item of t.items) emit(item, id);
    closeBlock();
  });

  const fnNodes: NodeRecord[] = fns.map((f) => {
    const node: NodeRecord = { kind: 'node', id: idOf(f), title: f.name };
    if (f.anchor) node.anchor = { file: f.anchor.file, symbol: f.anchor.symbol };
    return node;
  });

  let summary =
    `Reference flow for test \`${meta.test}\`, generated by \`flowbook trace promote\`; do not edit. ` +
    `Tasks: ${tasks.map((t) => t.ctx).join(', ')}. ` +
    'Sections are per task; the order between tasks is not implied.';
  if (meta.cutDepth !== undefined) {
    summary += ` Calls deeper than level ${meta.cutDepth} are folded into their callers.`;
  }
  const flow: FlowRecord = {
    kind: 'flow',
    id: `ref.${refSlug(meta.test)}`,
    title: `Reference: ${meta.test}`,
    summary,
    tags: ['reference'],
  };
  if (taskNodes[0]) flow.entry = taskNodes[0].id;

  return [flow, meta.reference, ...taskNodes, ...fnNodes, ...steps, ...blocks];
}

export interface ValueSummary {
  count: number;
  distinct: number;
  min: number;
  max: number;
  /** Sorted distinct values, only when there are at most 16. */
  values?: number[];
}

function summarizeValues(vals: number[]): ValueSummary {
  const set = [...new Set(vals)].sort((a, b) => a - b);
  const sum: ValueSummary = {
    count: vals.length,
    distinct: set.length,
    min: set.length ? set[0]! : 0,
    max: set.length ? set[set.length - 1]! : 0,
  };
  if (set.length <= 16) sum.values = set;
  return sum;
}

function itemToJson(item: Item): unknown {
  switch (item.type) {
    case 'call':
      return { ...item, children: item.children.map(itemToJson) };
    case 'loop':
      return { ...item, body: item.body.map(itemToJson) };
    case 'variants':
      return {
        ...item,
        variants: item.variants.map((v) => ({ ...v, items: v.items.map(itemToJson) })),
      };
    case 'signal':
      return { ...item, values: item.values.map(summarizeValues) };
  }
}

/** The task trees for `show --json`: signal values reduced to per-argument summaries. */
export function tasksToJson(tasks: TaskTree[]): unknown {
  return tasks.map((t) => ({ ...t, items: t.items.map(itemToJson) }));
}
