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
      fn: FnRef;
      count: number;
      variants: { count: number; item: Item }[];
      /** Counts were summed by a merge: totals over an enclosing loop, not per iteration. */
      total?: true;
    };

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
}

interface TaskState {
  ctx: string;
  firstUs: number;
  items: Item[];
  stack: Frame[];
  /** Calls cut by maxDepth with no kept caller (only at maxDepth 0). */
  cutCalls: number;
}

function fnOf(e: TraceEvent): FnRef {
  const fn: FnRef = { name: e.fn ?? '?' };
  if (e.anchor) fn.anchor = { file: e.anchor.file, symbol: e.anchor.symbol };
  return fn;
}

function buildTrees(
  events: TraceEvent[],
  maxDepth: number | undefined,
): { tasks: TaskTree[]; deepest: number } {
  const tasks = new Map<string, TaskState>();
  let deepest = 0;
  for (const e of events) {
    if (e.kind === 'drop' || e.kind === 'hostmark' || e.ctx === undefined) continue;
    let t = tasks.get(e.ctx);
    if (!t) {
      t = { ctx: e.ctx, firstUs: e.us ?? 0, items: [], stack: [], cutCalls: 0 };
      tasks.set(e.ctx, t);
    }
    const kept = (): CallItem | undefined => {
      for (let i = t.stack.length - 1; i >= 0; i--) if (t.stack[i]!.item) return t.stack[i]!.item;
      return undefined;
    };
    if (e.kind === 'enter') {
      const fn = fnOf(e);
      const depth = e.depth ?? t.stack.length + 1;
      deepest = Math.max(deepest, depth);
      if (maxDepth !== undefined && depth > maxDepth) {
        const anc = kept();
        if (anc) anc.cutCalls = (anc.cutCalls ?? 0) + 1;
        else t.cutCalls++;
        t.stack.push({ key: fnKey(fn) });
        continue;
      }
      const item: CallItem = { type: 'call', fn, children: [] };
      (kept()?.children ?? t.items).push(item);
      t.stack.push({ key: fnKey(fn), item });
    } else if (e.kind === 'exit') {
      const key = fnKey(fnOf(e));
      for (let i = t.stack.length - 1; i >= 0; i--) {
        if (t.stack[i]!.key === key) {
          t.stack.length = i;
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
      if (anc) sig.fn = anc.fn;
      (anc?.children ?? t.items).push(sig);
    }
  }
  const out: TaskTree[] = [];
  for (const t of tasks.values()) {
    for (const f of t.stack) if (f.item) f.item.openAtEnd = true;
    const tree: TaskTree = { ctx: t.ctx, firstUs: t.firstUs, items: t.items };
    if (t.cutCalls > 0) tree.cutCalls = t.cutCalls;
    out.push(tree);
  }
  out.sort((a, b) =>
    a.firstUs !== b.firstUs ? a.firstUs - b.firstUs : a.ctx < b.ctx ? -1 : a.ctx > b.ctx ? 1 : 0,
  );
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
      s = `V(${fnKey(item.fn)})`;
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
        variants: item.variants.map((v) => ({ count: v.count, item: clone(v.item) })),
      };
      break;
  }
  return copy;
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
      const same = dst.variants.find((d) => shape(d.item) === shape(v.item));
      if (same) {
        same.count += v.count;
        merge(same.item, v.item);
      } else dst.variants.push({ count: v.count, item: clone(v.item) });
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
      const entries: { count: number; item: Item }[] = [];
      const byShape = new Map<number, { count: number; item: Item }>();
      for (const r of run) {
        const s = shape(r.call);
        const have = byShape.get(s);
        if (have) {
          have.count += r.count;
          merge(have.item, r.call);
        } else {
          const entry = { count: r.count, item: clone(r.call) };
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

/** Folds one list whose items are already folded inside. */
function foldLevel(list: Item[]): Item[] {
  return variants(tandem(list));
}

function foldList(list: Item[]): Item[] {
  return foldLevel(
    list.map((item) =>
      item.type === 'call' ? { ...item, children: foldList(item.children) } : item,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Public API

export function summarizeRun(
  events: TraceEvent[],
  opts: { instances: InstanceRecord[]; maxDepth?: number },
): TaskTree[] {
  return summarize(events, opts.maxDepth).tasks;
}

function summarize(
  events: TraceEvent[],
  maxDepth: number | undefined,
): { tasks: TaskTree[]; deepest: number } {
  shapeIds = new Map();
  shapes = new WeakMap();
  const { tasks, deepest } = buildTrees(events, maxDepth);
  return { tasks: tasks.map((t) => ({ ...t, items: foldList(t.items) })), deepest };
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
      return item.variants.reduce((n, v) => n + itemSteps(v.item), 0);
  }
}

export function countSteps(tasks: TaskTree[]): number {
  return tasks.reduce(
    (n, t) => n + (t.cutCalls ? 1 : 0) + t.items.reduce((m, i) => m + itemSteps(i), 0),
    0,
  );
}

export function summarizeWithBudget(
  events: TraceEvent[],
  opts: { instances: InstanceRecord[]; maxSteps: number },
): { tasks: TaskTree[]; cutDepth?: number } {
  const { tasks: full, deepest } = summarize(events, undefined);
  if (countSteps(full) <= opts.maxSteps) return { tasks: full };
  if (deepest === 0) return { tasks: full };
  for (let d = deepest - 1; ; d--) {
    const tasks = summarizeRun(events, { instances: opts.instances, maxDepth: d });
    if (d <= 0 || countSteps(tasks) <= opts.maxSteps) return { tasks, cutDepth: Math.max(d, 0) };
  }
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
  `${v.fn.name} ×${v.count}${inTotal(v)}, ${v.variants.length} variants, order not kept`;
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
          walk(v.item, level + 2);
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
        item.variants.forEach((v) => walk(v.item));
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
          emit(v.item, parent);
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
