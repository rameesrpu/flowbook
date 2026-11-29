import { parseFlow, validateFlow, type Diagnostic, type InstanceRecord } from '@flowbook/core';
import { describe, expect, it } from 'vitest';
import type { FnAnchor } from './anchors.js';
import type { TraceEvent } from './decode.js';
import {
  countSteps,
  refSlug,
  renderText,
  setFoldThreshold,
  signalLabel,
  summarizeRun,
  summarizeWithBudget,
  tasksToJson,
  toFlowRecords,
  type Item,
  type RefMeta,
  type TaskTree,
} from './summarize.js';

let clock = 0;
const tick = (): number => (clock += 1);

type Ev = Omit<TraceEvent, 'us' | 'ctx'>;

function fnRef(fn: string | { name: string; file: string }): { fn: string; anchor?: FnAnchor } {
  if (typeof fn === 'string') return { fn, anchor: { file: 'src/app.c', symbol: fn } };
  return { fn: fn.name, anchor: { file: fn.file, symbol: fn.name } };
}

/** Emits enter, the children, exit; `children` are partial events or nested call() results. */
function call(
  ctx: string,
  fn: string | { name: string; file: string },
  depth: number,
  children: (TraceEvent | TraceEvent[])[] = [],
): TraceEvent[] {
  const f = fnRef(fn);
  return [
    { kind: 'enter', us: tick(), ctx, depth, ...f },
    ...children.flat(),
    { kind: 'exit', us: tick(), ctx, depth, ...f },
  ];
}

function enter(ctx: string, fn: string, depth: number): TraceEvent {
  return { kind: 'enter', us: tick(), ctx, depth, ...fnRef(fn) };
}

function ev(ctx: string, e: Ev): TraceEvent {
  return { ...e, us: tick(), ctx };
}

const event = (ctx: string, name: string, args: Record<string, number>): TraceEvent =>
  ev(ctx, { kind: 'event', event: name, args });

const instances: InstanceRecord[] = [{ kind: 'instance', event: 'req_post', arg: 'id' }];

const reference = {
  kind: 'reference' as const,
  test: 'requests-50',
  run: 'r1',
  commits: { '.': 'abcdef1' },
  started: '2026-11-28T10:00:00Z',
  build: 'B1',
  events: 10,
  drops: 0,
  unresolved: 0,
  maxSteps: 300,
};

function appRun(n = 50): TraceEvent[] {
  const kids: TraceEvent[][] = [];
  for (let i = 1; i <= n; i++) {
    kids.push(call('app', 'app_kind', 2));
    kids.push([event('app', 'req_post', { id: i, kind: i % 3 })]);
    kids.push(call('app', 'stack_post', 2, [call('app', 'mbox_post', 3)]));
  }
  return call('app', 'app_task', 1, kids);
}

function validate(records: unknown[]): Diagnostic[] {
  const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const diags: Diagnostic[] = [];
  const flow = parseFlow(text, 'ref.jsonl', diags);
  expect(flow).toBeDefined();
  return [...diags, ...validateFlow(flow!)];
}

describe('summarizeRun', () => {
  it('folds 50 identical iterations into ×50', () => {
    const tasks = summarizeRun(appRun(), { instances });
    expect(renderText(tasks, { instances })).toEqual([
      'task app',
      '  app_task',
      '    ×50',
      '      app_kind',
      '      req_post id 1–50 (50 instances), kind∈{0,1,2}',
      '      stack_post',
      '        mbox_post',
    ]);
  });

  it('tandem repeat of period 3', () => {
    const kids: TraceEvent[][] = [];
    for (let i = 0; i < 4; i++) for (const f of ['a', 'b', 'c']) kids.push(call('t', f, 2));
    const tasks = summarizeRun(call('t', 'root', 1, kids), { instances: [] });
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    ×4',
      '      a',
      '      b',
      '      c',
    ]);

    const tasks2 = summarizeRun(
      call('t', 'root', 1, [call('t', 'a', 2), call('t', 'a', 2), call('t', 'b', 2)]),
      { instances: [] },
    );
    expect(renderText(tasks2, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    ×2',
      '      a',
      '    b',
    ]);
  });

  it('variants of one function', () => {
    const kids: TraceEvent[][] = [];
    for (let i = 0; i < 50; i++) {
      const y = i === 10 || i === 25 || i === 40;
      kids.push(call('t', 'step', 2, [call('t', y ? 'y' : 'x', 3)]));
    }
    const tasks = summarizeRun(call('t', 'root', 1, kids), { instances: [] });
    const root = tasks[0]!.items[0] as Extract<Item, { type: 'call' }>;
    expect(root.children).toHaveLength(1);
    const v = root.children[0]!;
    expect(v.type).toBe('variants');
    if (v.type !== 'variants') return;
    expect(v.count).toBe(50);
    expect(v.variants.map((x) => x.count)).toEqual([47, 3]);
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    step ×50, 2 variants, order not kept',
      '      variant 1: ×47',
      '        step',
      '          x',
      '      variant 2: ×3',
      '        step',
      '          y',
    ]);
  });

  it('open call at end of capture', () => {
    const events = [
      enter('stack', 'stack_task', 1),
      ...call('stack', 'init', 2),
      enter('stack', 'mbox_fetch', 2),
    ];
    const tasks = summarizeRun(events, { instances: [] });
    const top = tasks[0]!.items;
    expect(top).toHaveLength(1);
    const st = top[0] as Extract<Item, { type: 'call' }>;
    expect(st.fn.name).toBe('stack_task');
    expect(st.openAtEnd).toBe(true);
    expect(st.children.map((c) => (c.type === 'call' ? [c.fn.name, c.openAtEnd] : c.type))).toEqual(
      [
        ['init', undefined],
        ['mbox_fetch', true],
      ],
    );
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task stack',
      '  stack_task (open at end)',
      '    init',
      '    mbox_fetch (open at end)',
    ]);
  });

  it('unmatched exit is ignored', () => {
    const events = [
      { kind: 'exit', us: tick(), ctx: 't', depth: 0, ...fnRef('ghost') } as TraceEvent,
      ...call('t', 'a', 1, [
        { kind: 'exit', us: tick(), ctx: 't', depth: 1, ...fnRef('ghost') } as TraceEvent,
        call('t', 'b', 2),
      ]),
    ];
    const tasks = summarizeRun(events, { instances: [] });
    expect(renderText(tasks, { instances: [] })).toEqual(['task t', '  a', '    b']);
  });

  it('exit closes calls opened after the matching one', () => {
    const events = [
      enter('t', 'a', 1),
      enter('t', 'b', 2),
      { kind: 'exit', us: tick(), ctx: 't', depth: 1, ...fnRef('a') } as TraceEvent,
      ...call('t', 'c', 1),
    ];
    const tasks = summarizeRun(events, { instances: [] });
    expect(renderText(tasks, { instances: [] })).toEqual(['task t', '  a', '    b', '  c']);
  });

  it('tasks are sorted by ctx name', () => {
    const mk = (swap: boolean): TraceEvent[] => {
      const evs = [
        ...call('stack', 's', 1, [ev('stack', { kind: 'mark', event: 'go' })]),
        ...call('main', 'm', 1),
        ...call('app', 'a', 1),
      ];
      evs.forEach((e, i) => (e.us = swap ? 100 - i : i + 1));
      return evs;
    };
    const t1 = summarizeRun(mk(false), { instances: [] });
    const t2 = summarizeRun(mk(true), { instances: [] });
    expect(t1.map((t) => t.ctx)).toEqual(['app', 'main', 'stack']);
    expect(t2.map((t) => t.ctx)).toEqual(['app', 'main', 'stack']);
    expect(renderText(t1, { instances: [], ctx: 'stack' })).toEqual([
      'task stack',
      '  s',
      '    mark go',
    ]);
  });

  it('tasksToJson summarizes values', () => {
    const evs: TraceEvent[] = [];
    for (let i = 1; i <= 50; i++) evs.push(event('t', 'e', { id: i, kind: i % 3 }));
    const json = tasksToJson(summarizeRun(evs, { instances: [] })) as {
      items: unknown[];
    }[];
    const loop = json[0]!.items[0] as unknown as { body: { type: string; values: unknown }[] };
    const sig = loop.body[0];
    expect(sig?.values).toEqual([
      { count: 50, distinct: 50, min: 1, max: 50 },
      { count: 50, distinct: 3, min: 0, max: 2, values: [0, 1, 2] },
    ]);
    expect(Object.keys((sig!.values as object[])[0]!)).not.toContain('values');
  });

  it('same static name in two files', () => {
    const events = call('t', 'root', 1, [
      call('t', { name: 'helper', file: 'src/a.c' }, 2),
      call('t', { name: 'helper', file: 'src/b.c' }, 2),
    ]);
    const tasks = summarizeRun(events, { instances: [] });
    // Different functions: not folded into one loop.
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    helper',
      '    helper',
    ]);
    const recs = toFlowRecords(tasks, { test: 'x', reference }, []);
    const nodes = recs.filter((r) => r.kind === 'node');
    expect(nodes.map((n) => [n.id, n.anchor])).toEqual([
      ['task.t', undefined],
      ['root', { file: 'src/app.c', symbol: 'root' }],
      ['helper.a.c', { file: 'src/a.c', symbol: 'helper' }],
      ['helper.b.c', { file: 'src/b.c', symbol: 'helper' }],
    ]);
    expect(validate(recs)).toEqual([]);
  });

  it('budget cuts deepest level first and keeps signals', () => {
    const events = call('t', 'a', 1, [
      call('t', 'b', 2, [call('t', 'c', 3, [event('t', 'deep', { v: 7 })]), call('t', 'd', 3)]),
    ]);
    expect(countSteps(summarizeRun(events, { instances: [] }))).toBe(5);
    const { tasks, cutDepth } = summarizeWithBudget(events, { instances: [], maxSteps: 4 });
    expect(cutDepth).toBe(2);
    expect(countSteps(tasks)).toBe(3);
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  a',
      '    b (+2 calls below)',
      '      deep v=7',
    ]);

    // Without depth on the events, the deepest level comes from the call stack.
    const noDepth = events.map((e) => {
      const copy = { ...e };
      delete copy.depth;
      return copy;
    });
    const nd = summarizeWithBudget(noDepth, { instances: [], maxSteps: 4 });
    expect(nd.cutDepth).toBe(2);
    expect(renderText(nd.tasks, { instances: [] })).toEqual(renderText(tasks, { instances: [] }));

    const fits = summarizeWithBudget(events, { instances: [], maxSteps: 5 });
    expect(fits.cutDepth).toBeUndefined();

    const zero = summarizeWithBudget(events, { instances: [], maxSteps: 1 });
    expect(zero.cutDepth).toBe(0);
    expect(renderText(zero.tasks, { instances: [] })).toEqual([
      'task t',
      '  task t (+4 calls below)',
      '  deep v=7',
    ]);
    expect(countSteps(zero.tasks)).toBe(2);
  });

  it('a task whose calls are all cut keeps its node, par and a cut step', () => {
    const events = [
      ...call('t1', 'a', 1, [call('t1', 'b', 2)]),
      ...call('t2', 'c', 1, [call('t2', 'd', 2)]),
    ];
    const { tasks, cutDepth } = summarizeWithBudget(events, { instances: [], maxSteps: 1 });
    expect(cutDepth).toBe(0);
    expect(countSteps(tasks)).toBe(2);
    const recs = toFlowRecords(tasks, { test: 'cut', reference, cutDepth }, []);
    expect(validate(recs)).toEqual([]);
    expect(recs.filter((r) => r.kind === 'node').map((n) => n.id)).toEqual(['task.t1', 'task.t2']);
    expect(
      recs.filter((r) => r.kind === 'step').map((s) => [s.from, s.to, s.type, s.label]),
    ).toEqual([
      ['task.t1', 'task.t1', 'signal', 'task t1 (+2 calls below)'],
      ['task.t2', 'task.t2', 'signal', 'task t2 (+2 calls below)'],
    ]);
    expect(recs.filter((r) => r.kind === 'block').map((b) => [b.type, b.label, b.steps])).toEqual([
      ['par', 'task t1', ['s1']],
      ['par', 'task t2', ['s2']],
    ]);
    expect((recs[0] as { entry?: string }).entry).toBe('task.t1');
  });

  it('refolds a loop body', () => {
    const kids: TraceEvent[][] = [];
    for (let i = 0; i < 2; i++) for (const f of ['a', 'a', 'b']) kids.push(call('t', f, 2));
    const tasks = summarizeRun(call('t', 'root', 1, kids), { instances: [] });
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    ×2',
      '      ×2',
      '        a',
      '      b',
    ]);
  });

  it('variants merged over loop iterations are labelled as totals', () => {
    const step = (f: string): TraceEvent[] => call('t', 'step', 3, [call('t', f, 4)]);
    const events = call('t', 'root', 1, [
      call('t', 'handle', 2, [step('x'), step('y')]),
      call('t', 'handle', 2, [step('x'), step('x'), step('y')]),
    ]);
    const tasks = summarizeRun(events, { instances: [] });
    expect(renderText(tasks, { instances: [] })).toEqual([
      'task t',
      '  root',
      '    ×2',
      '      handle',
      '        step ×5 in total, 2 variants, order not kept',
      '          variant 1: ×3 in total',
      '            step',
      '              x',
      '          variant 2: ×2 in total',
      '            step',
      '              y',
    ]);
    const recs = toFlowRecords(tasks, { test: 'v', reference }, []);
    expect(validate(recs)).toEqual([]);
    expect(recs.filter((r) => r.kind === 'block').map((b) => b.label)).toEqual([
      'task t',
      '×2',
      'step ×5 in total, 2 variants, order not kept',
      'variant 1: ×3 in total',
      'variant 2: ×2 in total',
    ]);
  });

  it('countSteps counts loop and variant contents once', () => {
    const tasks = summarizeRun(appRun(), { instances });
    // app_task, app_kind, req_post, stack_post, mbox_post
    expect(countSteps(tasks)).toBe(5);
  });
});

/** Seeded generator of repetitive runs: patterns with rare changes, signals, open roots. */
function randomRun(seed: number): TraceEvent[] {
  let state = seed >>> 0;
  const r = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const pick = <T>(a: T[]): T => a[Math.floor(r() * a.length)]!;
  const out: TraceEvent[] = [];
  let us = 0;
  const signals = seed % 2 ? 0.2 : 0;
  const noise = seed % 3 ? 0.05 : 0.002;
  const anchorOf = (f: string, file = 'a.c'): FnAnchor => ({ file, symbol: f });
  const body = (ctx: string, depth: number, reps: number): void => {
    const pat = Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(['a', 'b', 'c', 'x']));
    for (let k = 0; k < reps; k++) {
      for (const f0 of pat) {
        if (r() < signals) {
          out.push({
            kind: 'event',
            us: us++,
            ctx,
            event: pick(['ev', 'req']),
            args: { id: k % 9 },
          });
          continue;
        }
        if (r() < 0.02) out.push({ kind: 'mark', us: us++, ctx, event: 'm' });
        const f = r() < noise ? pick(['a', 'b', 'y']) : f0;
        const anchor = anchorOf(f, r() < 0.05 ? 'b.c' : 'a.c');
        out.push({ kind: 'enter', us: us++, ctx, depth, fn: f, anchor });
        if (depth < 4 && r() < 0.3) body(ctx, depth + 1, 3);
        if (r() < 0.01) out.push({ kind: 'exit', us: us++, ctx, depth, fn: 'ghost' });
        out.push({ kind: 'exit', us: us++, ctx, depth, fn: f, anchor });
      }
    }
  };
  for (const ctx of ['t1', 't2', 'isr']) {
    if (r() < 0.6) {
      out.push({ kind: 'enter', us: us++, ctx, depth: 1, fn: 'root', anchor: anchorOf('root') });
      body(ctx, 2, 80 + Math.floor(r() * 80));
      if (r() < 0.3) {
        out.push({ kind: 'exit', us: us++, ctx, depth: 1, fn: 'root', anchor: anchorOf('root') });
      }
    } else body(ctx, 1, 60);
  }
  return out;
}

/**
 * Seeded inline-dispatch runs: `recv` then 1–4 random handlers per iteration (some with a
 * child), occasionally a repeated identical iteration, sometimes an unclosed final call.
 */
function randomDispatchRun(seed: number): TraceEvent[] {
  let state = (seed * 7919) >>> 0;
  const r = (): number => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const out: TraceEvent[] = [];
  let us = 0;
  const anchor = (f: string): FnAnchor => ({ file: 'd.c', symbol: f });
  const callEv = (ctx: string, f: string, depth: number, kids: () => void = () => {}): void => {
    out.push({ kind: 'enter', us: us++, ctx, depth, fn: f, anchor: anchor(f) });
    kids();
    out.push({ kind: 'exit', us: us++, ctx, depth, fn: f, anchor: anchor(f) });
  };
  const pool = ['hA', 'hB', 'hC', 'hD', 'hE'].slice(0, 1 + Math.floor(r() * 4));
  for (const ctx of ['d1', 'd2']) {
    const nested = r() < 0.5;
    const depth = nested ? 2 : 1;
    if (nested)
      out.push({ kind: 'enter', us: us++, ctx, depth: 1, fn: 'task', anchor: anchor('task') });
    const n = 100 + Math.floor(r() * 400);
    let last: string[] = [];
    for (let i = 0; i < n; i++) {
      const hs =
        last.length && r() < 0.3
          ? last
          : Array.from(
              { length: 1 + Math.floor(r() * 4) },
              () => pool[Math.floor(r() * pool.length)]!,
            );
      last = hs;
      callEv(ctx, 'recv', depth);
      if (r() < 0.05) out.push({ kind: 'event', us: us++, ctx, event: 'msg', args: { op: i % 5 } });
      for (const h of hs) {
        callEv(ctx, h, depth, () => {
          if (h === 'hA' || (h === 'hC' && r() < 0.5)) callEv(ctx, 'reply', depth + 1);
        });
      }
    }
    if (r() < 0.5)
      out.push({ kind: 'enter', us: us++, ctx, depth, fn: 'recv', anchor: anchor('recv') });
    else if (nested && r() < 0.5) {
      out.push({ kind: 'exit', us: us++, ctx, depth: 1, fn: 'task', anchor: anchor('task') });
    }
  }
  return out;
}

/** Folds with the given threshold (Infinity = fold each list once, at its end). */
function withThreshold<T>(n: number, f: () => T): T {
  const before = setFoldThreshold(n);
  try {
    return f();
  } finally {
    setFoldThreshold(before);
  }
}

describe('streaming', () => {
  it('folds a long open-ended task the same as before', () => {
    const events: TraceEvent[] = [enter('app', 'app_task', 1)];
    for (let i = 1; i <= 10000; i++) {
      events.push(...call('app', 'app_kind', 2));
      events.push(event('app', 'req_post', { id: i, kind: i % 3 }));
      events.push(...call('app', 'stack_post', 2, [call('app', 'mbox_post', 3)]));
    }
    const tasks = summarizeRun(events, { instances });
    expect(renderText(tasks, { instances })).toEqual([
      'task app',
      '  app_task (open at end)',
      '    ×10000',
      '      app_kind',
      '      req_post id 1–10000 (10000 instances), kind∈{0,1,2}',
      '      stack_post',
      '        mbox_post',
    ]);
    const atEnd = withThreshold(Infinity, () => summarizeRun(events, { instances }));
    expect(JSON.stringify(tasks)).toBe(JSON.stringify(atEnd));
  });

  it('incremental folding gives the same trees as folding at the end', () => {
    const runs: [string, (seed: number) => TraceEvent[]][] = [
      ['random', randomRun],
      ['dispatch', randomDispatchRun],
    ];
    for (const [kind, run] of runs)
      for (let seed = 1; seed <= 20; seed++) {
        const events = run(seed);
        for (const maxDepth of [undefined, 2, 0]) {
          const want = JSON.stringify(
            withThreshold(Infinity, () => summarizeRun(events, { instances: [], maxDepth })),
          );
          for (const th of [1, 5, 32]) {
            const got = withThreshold(th, () => summarizeRun(events, { instances: [], maxDepth }));
            expect(
              JSON.stringify(got),
              `${kind} seed ${seed} maxDepth ${maxDepth} threshold ${th}`,
            ).toBe(want);
          }
        }
      }
  });

  it('reads one-shot iterators once and factories once per pass', () => {
    const events = call('t', 'a', 1, [
      call('t', 'b', 2, [call('t', 'c', 3, [event('t', 'deep', { v: 7 })]), call('t', 'd', 3)]),
    ]);
    function* gen(): Generator<TraceEvent> {
      yield* events;
    }
    expect(renderText(summarizeRun(gen(), { instances: [] }), { instances: [] })).toEqual(
      renderText(summarizeRun(events, { instances: [] }), { instances: [] }),
    );
    let passes = 0;
    const factory = (): Iterable<TraceEvent> => {
      passes++;
      return gen();
    };
    const viaFactory = summarizeWithBudget(factory, { instances: [], maxSteps: 4 });
    expect(viaFactory.cutDepth).toBe(2);
    expect(passes).toBe(2);
    expect(() => summarizeWithBudget(gen(), { instances: [], maxSteps: 4 })).toThrow(/factory/);
    expect(summarizeWithBudget(gen(), { instances: [], maxSteps: 5 }).cutDepth).toBeUndefined();
  });
});

describe('JSON round-trip', () => {
  it('keeps totals and task cuts', () => {
    const step = (f: string): TraceEvent[] => call('v', 'step', 3, [call('v', f, 4)]);
    const events = [
      ...call('v', 'root', 1, [
        call('v', 'handle', 2, [step('x'), step('y')]),
        call('v', 'handle', 2, [step('x'), step('x'), step('y')]),
      ]),
      ...call('c', 'a', 1, [call('c', 'b', 2)]),
    ];
    const totalTasks = summarizeRun(events, { instances: [] });
    const cutTasks = summarizeRun(events, { instances: [], maxDepth: 0 });
    const tasks = [totalTasks.find((t) => t.ctx === 'v')!, cutTasks.find((t) => t.ctx === 'c')!];
    expect(tasks[1]!.cutCalls).toBe(2);
    const lines = renderText(tasks, { instances: [] });
    expect(lines).toContain('        step ×5 in total, 2 variants, order not kept');
    expect(lines).toContain('  task c (+2 calls below)');
    const copy = JSON.parse(JSON.stringify(tasks)) as TaskTree[];
    expect(renderText(copy, { instances: [] })).toEqual(lines);
    expect(countSteps(copy)).toBe(countSteps(tasks));
    expect(JSON.stringify(toFlowRecords(copy, { test: 'j', reference }, []))).toBe(
      JSON.stringify(toFlowRecords(tasks, { test: 'j', reference }, [])),
    );
  });
});

describe('signalLabel', () => {
  const sig = (
    kind: 'event' | 'mark',
    name: string,
    argNames: string[],
    values: number[][],
  ): Extract<Item, { type: 'signal' }> => ({ type: 'signal', kind, name, argNames, values });

  it('formats values', () => {
    expect(signalLabel(sig('event', 'send', ['to'], [[2, 2, 2]]), [])).toBe('send to=2');
    expect(signalLabel(sig('event', 'send', ['to'], [[2, 0, 1, 0]]), [])).toBe('send to∈{0,1,2}');
    expect(signalLabel(sig('event', 'send', ['to'], [[4, 3, 2, 1]]), [])).toBe('send to∈{1,2,3,4}');
    expect(signalLabel(sig('event', 'send', ['to'], [[5, 10, 1, 3, 4]]), [])).toBe('send to 1–10');
    expect(signalLabel(sig('event', 'tick', [], []), [])).toBe('tick');
    expect(signalLabel(sig('mark', 'startup_done', [], []), [])).toBe('mark startup_done');
    expect(
      signalLabel(
        sig(
          'event',
          'req_post',
          ['id', 'kind'],
          [
            [1, 2, 3],
            [0, 0, 0],
          ],
        ),
        instances,
      ),
    ).toBe('req_post id∈{1,2,3} (3 instances), kind=0');
  });
});

describe('toFlowRecords', () => {
  const meta: RefMeta = { test: 'requests 50', reference };

  it('output passes core validation', () => {
    const events = [
      ...appRun(),
      ...call('stack', 'stack_task', 1, [
        call('stack', 'mbox_fetch', 2),
        ev('stack', { kind: 'mark', event: 'ready' }),
      ]),
      ev('isr', { kind: 'mark', event: 'irq' }),
    ];
    const kids: TraceEvent[][] = [];
    for (let i = 0; i < 6; i++)
      kids.push(call('w', 'step', 2, [call('w', i === 1 ? 'y' : 'x', 3)]));
    events.push(...call('w', 'worker', 1, kids));

    const tasks = summarizeRun(events, { instances });
    const recs = toFlowRecords(tasks, meta, instances);
    expect(validate(recs)).toEqual([]);

    expect(recs[0]).toMatchObject({
      kind: 'flow',
      id: 'ref.requests-50',
      title: 'Reference: requests 50',
      tags: ['reference'],
      entry: 'task.app',
    });
    const flow = recs[0] as { summary: string };
    expect(flow.summary).toBe(
      'Reference flow for test `requests 50`, generated by `flowbook trace promote`; do not edit. ' +
        'Tasks: app, isr, stack, w. Sections are per task; the order between tasks is not implied.',
    );
    expect(recs[1]).toEqual(reference);

    const steps = recs.filter((r) => r.kind === 'step');
    expect(steps.map((s) => s.seq)).toEqual(steps.map((_, i) => i + 1));
    expect(steps.map((s) => s.id)).toEqual(steps.map((_, i) => `s${i + 1}`));
    expect(steps.length).toBe(countSteps(tasks));
    expect(steps.slice(0, 5).map((s) => [s.from, s.to, s.type, s.label])).toEqual([
      ['task.app', 'app_task', 'call', 'app_task'],
      ['app_task', 'app_kind', 'call', 'app_kind'],
      ['app_task', 'app_task', 'signal', 'req_post id 1–50 (50 instances), kind∈{0,1,2}'],
      ['app_task', 'stack_post', 'call', 'stack_post'],
      ['stack_post', 'mbox_post', 'call', 'mbox_post'],
    ]);
    const isrStep = steps.find((s) => s.label === 'mark irq')!;
    expect([isrStep.from, isrStep.to]).toEqual(['task.isr', 'task.isr']);

    const blocks = recs.filter((r) => r.kind === 'block');
    expect(blocks.map((b) => [b.id, b.type, b.label, b.steps.length])).toEqual([
      ['b1', 'par', 'task app', 5],
      ['b2', 'loop', '×50', 4],
      ['b3', 'par', 'task isr', 1],
      ['b4', 'par', 'task stack', 3],
      ['b5', 'par', 'task w', 5],
      ['b6', 'loop', 'step ×6, 2 variants, order not kept', 4],
      ['b7', 'loop', 'variant 1: ×5', 2],
      ['b8', 'loop', 'variant 2: ×1', 2],
    ]);

    const again = toFlowRecords(summarizeRun(events, { instances }), meta, instances);
    expect(JSON.stringify(again)).toBe(JSON.stringify(recs));
  });

  it('notes the cut depth in the summary', () => {
    const events = call('t', 'a', 1, [call('t', 'b', 2, [call('t', 'c', 3)])]);
    const { tasks, cutDepth } = summarizeWithBudget(events, { instances: [], maxSteps: 2 });
    const recs = toFlowRecords(tasks, { test: 't', reference, cutDepth }, []);
    expect((recs[0] as { summary: string }).summary).toMatch(
      / Calls deeper than level 2 are folded into their callers\.$/,
    );
    expect(validate(recs)).toEqual([]);
  });
});

describe('node ids', () => {
  it('suffixes ids that slug alike', () => {
    const events = [
      ...call('Tmr Svc', 'operator+', 1),
      ...call('Tmr-Svc', 'operator-', 1),
      ...call('Tmr-Svc', '_start', 1),
    ];
    const tasks = summarizeRun(events, { instances: [] });
    const recs = toFlowRecords(tasks, { test: 'ids', reference }, []);
    expect(validate(recs)).toEqual([]);
    expect(recs.filter((r) => r.kind === 'node').map((n) => [n.id, n.title])).toEqual([
      ['task.Tmr-Svc', 'task Tmr Svc'],
      ['task.Tmr-Svc-2', 'task Tmr-Svc'],
      ['operator-', 'operator+'],
      ['operator--2', 'operator-'],
      ['fn._start', '_start'],
    ]);
  });
});

describe('refSlug', () => {
  it('replaces characters outside [A-Za-z0-9._-]', () => {
    expect(refSlug('requests 50')).toBe('requests-50');
    expect(refSlug('a/b:c_d.e-f')).toBe('a-b-c_d.e-f');
  });
});

describe('budget search', () => {
  /** The scan the budget used to do: deepest-1, deepest-2, …, 0; first that fits, else 0. */
  function linearCut(events: TraceEvent[], maxSteps: number): number | undefined {
    const deepest = Math.max(...events.map((e) => e.depth ?? 0));
    if (countSteps(summarizeRun(events, { instances: [] })) <= maxSteps) return undefined;
    for (let d = deepest - 1; d > 0; d--) {
      if (countSteps(summarizeRun(events, { instances: [], maxDepth: d })) <= maxSteps) return d;
    }
    return 0;
  }

  /** A chain `n1 → n2 → … → nD`, each level with two distinct leaves, so steps grow with depth. */
  function deepRun(depth: number): TraceEvent[] {
    const level = (k: number): TraceEvent[] =>
      call('t', `n${k}`, k, [
        call('t', `l${k}a`, k + 1),
        ...(k < depth ? [level(k + 1)] : []),
        call('t', `l${k}b`, k + 1),
      ]);
    return level(1);
  }

  it('bisects the cut depth: same choice as the linear scan, logarithmic passes', () => {
    const D = 64;
    const events = deepRun(D);
    const full = countSteps(summarizeRun(events, { instances: [] }));
    for (const maxSteps of [1, 2, 3, 10, 50, 100, 150, full - 1, full]) {
      let passes = 0;
      const factory = (): Iterable<TraceEvent> => {
        passes++;
        return events;
      };
      const got = summarizeWithBudget(factory, { instances: [], maxSteps });
      const want = linearCut(events, maxSteps);
      expect(got.cutDepth, `maxSteps ${maxSteps}`).toBe(want);
      const wantTasks =
        want === undefined
          ? summarizeRun(events, { instances: [] })
          : summarizeRun(events, { instances: [], maxDepth: want });
      expect(JSON.stringify(got.tasks)).toBe(JSON.stringify(wantTasks));
      // full pass + deepest-1 + ⌈log2 D⌉ bisection passes (the linear scan needed up to D).
      expect(passes, `maxSteps ${maxSteps}`).toBeLessThanOrEqual(2 + Math.ceil(Math.log2(D)));
    }
  });
});

describe('cycles', () => {
  const text = (events: TraceEvent[]): string[] =>
    renderText(summarizeRun(events, { instances: [] }), { instances: [] });

  it('folds an inline dispatch loop', () => {
    // for (;;) { recv(); switch (msg) { case A: handleA(); … } } — no wrapper function per
    // iteration, and the handler varies with the data.
    let state = 12345;
    const rnd = (): number => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const handlers = ['handleA', 'handleB', 'handleC', 'handleD'];
    const events: TraceEvent[] = [enter('disp', 'dispatch_task', 1)];
    const want = new Map<string, number>();
    for (let i = 0; i < 2000; i++) {
      events.push(...call('disp', 'recv', 2));
      const h = handlers[Math.floor(rnd() * handlers.length)]!;
      want.set(h, (want.get(h) ?? 0) + 1);
      events.push(...call('disp', h, 2, [call('disp', 'reply', 3)]));
    }
    const { tasks, cutDepth } = summarizeWithBudget(events, { instances: [], maxSteps: 300 });
    const lines = renderText(tasks, { instances: [] });
    expect(cutDepth).toBeUndefined();
    expect(countSteps(tasks)).toBeLessThanOrEqual(20);
    expect(lines.slice(0, 3)).toEqual([
      'task disp',
      '  dispatch_task (open at end)',
      '    recv … ×2000, 4 variants, order not kept',
    ]);
    let sum = 0;
    for (const h of handlers) {
      const at = lines.indexOf(`        ${h}`);
      expect(at, h).toBeGreaterThan(2);
      const m = /^ {6}variant \d: ×(\d+)$/.exec(lines[at - 2]!);
      expect(m, lines[at - 2]).not.toBeNull();
      expect(Number(m![1]), h).toBe(want.get(h));
      sum += Number(m![1]);
      expect(lines[at - 1]).toBe('        recv');
      expect(lines[at + 1]).toBe('          reply');
    }
    expect(sum).toBe(2000);
    expect(lines).toHaveLength(3 + 4 * 4);
    const recs = toFlowRecords(tasks, { test: 'disp', reference }, []);
    expect(validate(recs)).toEqual([]);
  });

  it('does not fold distinct segments', () => {
    const names = ['lock', 'a', 'unlock', 'lock', 'b', 'unlock', 'lock', 'c', 'unlock'];
    const lines = text(
      call(
        't',
        'root',
        1,
        names.map((n) => call('t', n, 2)),
      ),
    );
    expect(lines).toEqual(['task t', '  root', ...names.map((n) => `    ${n}`)]);
  });

  it('single-shape cycle becomes a loop', () => {
    const step = (f: string): TraceEvent[] => call('t', 'step', 2, [call('t', f, 3)]);
    // No tandem repeat of period ≥ 2 on the raw list (every pattern ends in `report`, so the
    // order must avoid squares like `[y report x]×2`); variants turns each step run into one
    // V(step) item, so every segment is `[V(step) report]`.
    const patterns = [
      ['x', 'y'],
      ['y', 'x'],
      ['x', 'x', 'y'],
    ];
    const kids: TraceEvent[][] = [];
    for (const p of [0, 1, 0, 2, 1, 0, 2, 1, 0, 2]) {
      for (const f of patterns[p]!) kids.push(step(f));
      kids.push(call('t', 'report', 2));
    }
    const lines = text(call('t', 'root', 1, kids));
    expect(lines.slice(0, 3)).toEqual(['task t', '  root', '    ×10']);
    expect(lines.slice(3)).toEqual([
      '      step ×23 in total, 2 variants, order not kept',
      '        variant 1: ×13 in total',
      '          step',
      '            x',
      '        variant 2: ×10 in total',
      '          step',
      '            y',
      '      report',
    ]);
  });

  it('keeps an open-at-end leader outside the cycle', () => {
    const iter = (h: string): TraceEvent[] => [...call('disp', 'recv', 2), ...call('disp', h, 2)];
    const events = [
      enter('disp', 'dispatch_task', 1),
      ...['hA', 'hB', 'hA', 'hC', 'hA', 'hB'].flatMap(iter),
      enter('disp', 'recv', 2),
    ];
    const lines = text(events);
    expect(lines).toEqual([
      'task disp',
      '  dispatch_task (open at end)',
      '    recv … ×6, 3 variants, order not kept',
      '      variant 1: ×3',
      '        recv',
      '        hA',
      '      variant 2: ×2',
      '        recv',
      '        hB',
      '      variant 3: ×1',
      '        recv',
      '        hC',
      '    recv (open at end)',
    ]);
  });

  it('a whole-segment loop joins the cycle', () => {
    const iter = (h: string): TraceEvent[] => [...call('t', 'recv', 2), ...call('t', h, 2)];
    // tandem makes [recv hB]×2 and [recv hA]×2; both join the cycle with their counts.
    const lines = text(call('t', 'root', 1, ['hA', 'hB', 'hB', 'hA', 'hA'].map(iter)));
    expect(lines).toEqual([
      'task t',
      '  root',
      '    recv … ×5, 2 variants, order not kept',
      '      variant 1: ×3',
      '        recv',
      '        hA',
      '      variant 2: ×2',
      '        recv',
      '        hB',
    ]);
  });

  it('a multi-segment loop alone supplies no repeat', () => {
    const names = ['x', 'c', 'x', 'a', 'x', 'b', 'x', 'a', 'x', 'b'];
    expect(
      text(
        call(
          't',
          'root',
          1,
          names.map((n) => call('t', n, 2)),
        ),
      ),
    ).toEqual([
      'task t',
      '  root',
      '    x',
      '    c',
      '    ×2',
      '      x',
      '      a',
      '      x',
      '      b',
    ]);
    const kids: TraceEvent[][] = [call('t', 'recv', 2), call('t', 'hC', 2)];
    for (let i = 0; i < 25; i++) {
      for (const h of ['hA', 'hB']) kids.push(call('t', 'recv', 2), call('t', h, 2));
    }
    expect(text(call('t', 'root', 1, kids))).toEqual([
      'task t',
      '  root',
      '    recv',
      '    hC',
      '    ×25',
      '      recv',
      '      hA',
      '      recv',
      '      hB',
    ]);
  });

  /** A flat list of calls under root; also checks that incremental folding agrees. */
  const flat = (names: string[]): string[] => {
    const events = call(
      't',
      'root',
      1,
      names.map((n) => call('t', n, 2)),
    );
    const lines = text(events);
    for (const th of [1, 3, 7]) {
      const before = setFoldThreshold(th);
      try {
        expect(text(events), `threshold ${th}`).toEqual(lines);
      } finally {
        setFoldThreshold(before);
      }
    }
    return lines;
  };

  it('a shape occurring only twice does not fold', () => {
    // Startup code: one helper called before each step, one step done twice. Folding that into
    // `log … ×8, 7 variants` would hide the order for a single repeat.
    const names = ['log', 'gpio', 'log', 'uart', 'log', 'spi', 'log', 'i2c'];
    names.push('log', 'dma', 'log', 'gpio', 'log', 'eth', 'log', 'done');
    expect(flat(names)).toEqual(['task t', '  root', ...names.map((n) => `    ${n}`)]);
    const lock = ['lock', 'a', 'unlock', 'lock', 'b', 'unlock', 'lock', 'a', 'unlock'];
    lock.push('lock', 'c', 'unlock');
    expect(flat(lock)).toEqual(['task t', '  root', ...lock.map((n) => `    ${n}`)]);
  });

  it('a multi-segment loop at the end joins only with shapes already in the run', () => {
    const names = ['recv', 'hA', 'recv', 'hA', 'recv', 'hA', 'recv', 'hB'];
    for (let i = 0; i < 25; i++) names.push('recv', 'hC', 'recv', 'hD');
    // [recv hC recv hD]×25 has no next leader to end it and brings new shapes: it stays out,
    // keeping the order tandem found.
    expect(flat(names)).toEqual([
      'task t',
      '  root',
      '    recv … ×4, 2 variants, order not kept',
      '      variant 1: ×3',
      '        recv',
      '        hA',
      '      variant 2: ×1',
      '        recv',
      '        hB',
      '    ×25',
      '      recv',
      '      hC',
      '      recv',
      '      hD',
    ]);
  });

  it('a later leader folds through a shorter last segment, streaming too', () => {
    // From the first recv the last segment is `recv z q` (2 occurrences): no fold. From the
    // second recv that shape is unknown, so the last segment is `recv z`, its third occurrence:
    // a fold the streaming stage must not skip as a suffix of the first scan.
    const names = ['recv', 'z', 'q', 'recv', 'hA', 'recv', 'z', 'recv', 'hB'];
    names.push('recv', 'z', 'recv', 'hC', 'recv', 'z', 'q');
    expect(flat(names)).toEqual([
      'task t',
      '  root',
      '    recv',
      '    z',
      '    q',
      '    recv … ×6, 4 variants, order not kept',
      '      variant 1: ×1',
      '        recv',
      '        hA',
      '      variant 2: ×3',
      '        recv',
      '        z',
      '      variant 3: ×1',
      '        recv',
      '        hB',
      '      variant 4: ×1',
      '        recv',
      '        hC',
      '    q',
    ]);
  });

  it('a loop followed by a non-leader in one segment stays literal', () => {
    // Inside the ×3 body, `[recv hA]×2 x` is one segment (the loop is not alone between two
    // leaders), so its count is no repeat; the body's shapes count once (a multi-segment loop)
    // and `recv hC` is new: nothing folds beyond tandem.
    const it3 = ['recv', 'hA', 'recv', 'hA', 'x', 'recv', 'hB'];
    expect(flat([...it3, ...it3, ...it3, 'recv', 'hC'])).toEqual([
      'task t',
      '  root',
      '    ×3',
      '      ×2',
      '        recv',
      '        hA',
      '      x',
      '      recv',
      '      hB',
      '    recv',
      '    hC',
    ]);
  });

  it('a loop whose body starts with a cycle', () => {
    // hA occurs only twice per body: the body stays literal, the ×3 loop is a multi-segment
    // loop (shapes count once) and the trailing `recv hA recv hB` alone has no third hA.
    const body = ['recv', 'hA', 'recv', 'hB', 'recv', 'hA', 'z'];
    expect(flat(['pre', ...body, ...body, ...body, 'recv', 'hA', 'recv', 'hB'])).toEqual([
      'task t',
      '  root',
      '    pre',
      '    ×3',
      ...body.map((n) => `      ${n}`),
      '    recv',
      '    hA',
      '    recv',
      '    hB',
    ]);
    // A third hA per body: no ×3 loop of bodies survives, the whole run folds into one
    // root-level cycle (`[recv hA]×2 z` is one literal segment, kept as a variant).
    const body3 = ['recv', 'hA', 'recv', 'hB', 'recv', 'hA', 'recv', 'hA', 'z'];
    expect(flat(['pre', ...body3, ...body3, ...body3, 'recv', 'hA', 'recv', 'hB'])).toEqual([
      'task t',
      '  root',
      '    pre',
      '    recv … ×11, 3 variants, order not kept',
      '      variant 1: ×4',
      '        recv',
      '        hA',
      '      variant 2: ×4',
      '        recv',
      '        hB',
      '      variant 3: ×3',
      '        ×2',
      '          recv',
      '          hA',
      '        z',
    ]);
  });

  it('keeps the order tandem found', () => {
    const names = ['x', 'a', 'x', 'b', 'x', 'a', 'x', 'b'];
    const lines = text(
      call(
        't',
        'root',
        1,
        names.map((n) => call('t', n, 2)),
      ),
    );
    expect(lines).toEqual([
      'task t',
      '  root',
      '    ×2',
      '      x',
      '      a',
      '      x',
      '      b',
    ]);
  });

  it('cycles merged over loop iterations are totals', () => {
    const iter = (h: string): TraceEvent[] => [...call('t', 'recv', 3), ...call('t', h, 3)];
    const disp = (hs: string[]): TraceEvent[] => call('t', 'serve', 2, hs.map(iter));
    const lines = text(
      call('t', 'root', 1, [
        disp(['hA', 'hB', 'hA', 'hA']),
        disp(['hB', 'hA', 'hB', 'hB']),
        disp(['hB', 'hA', 'hA', 'hA', 'hB']),
      ]),
    );
    expect(lines).toEqual([
      'task t',
      '  root',
      '    ×3',
      '      serve',
      '        recv … ×13 in total, 2 variants, order not kept',
      '          variant 1: ×7 in total',
      '            recv',
      '            hA',
      '          variant 2: ×6 in total',
      '            recv',
      '            hB',
    ]);
    const tasks = summarizeRun(
      call('t', 'root', 1, [disp(['hA', 'hB', 'hA', 'hA']), disp(['hB', 'hA', 'hB', 'hB'])]),
      { instances: [] },
    );
    const copy = JSON.parse(JSON.stringify(tasks)) as TaskTree[];
    expect(renderText(copy, { instances: [] })).toEqual(renderText(tasks, { instances: [] }));
    expect(validate(toFlowRecords(tasks, { test: 'c', reference }, []))).toEqual([]);
  });

  it('a cycle never merges with same-function variants of its leader', () => {
    const step = (f: string): TraceEvent[] => call('t', 'step', 3, [call('t', f, 4)]);
    const iter = (h: string): TraceEvent[] => [...call('t', 'step', 3), ...call('t', h, 3)];
    // serve #1: same-function variants of step; serve #2: a cycle led by step. Different shapes.
    const lines = text(
      call('t', 'root', 1, [
        call('t', 'serve', 2, [step('x'), step('y')]),
        call('t', 'mid', 2),
        call('t', 'serve', 2, ['hA', 'hB', 'hA', 'hA'].flatMap(iter)),
      ]),
    );
    expect(lines).toEqual([
      'task t',
      '  root',
      '    serve',
      '      step ×2, 2 variants, order not kept',
      '        variant 1: ×1',
      '          step',
      '            x',
      '        variant 2: ×1',
      '          step',
      '            y',
      '    mid',
      '    serve',
      '      step … ×4, 2 variants, order not kept',
      '        variant 1: ×3',
      '          step',
      '          hA',
      '        variant 2: ×1',
      '          step',
      '          hB',
    ]);
  });
});
