import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resolver } from '@flowbook/resolver';
import { buildElf } from '../../trace/src/testing/elf-builder.js';
import {
  encCtx,
  encDrop,
  encEnter,
  encEvent,
  encExit,
  encHeader,
} from '../../trace/src/testing/encode.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  check,
  resolve,
  sites,
  stale,
  stamp,
  states,
  traceDecode,
  type Context,
} from './commands.js';
import { displayPath } from './io.js';
import { traceImport, tracePromote, traceRuns, traceShow } from './trace-commands.js';

const fixture = fileURLToPath(new URL('../../../fixtures/cpp-sample', import.meta.url));

let resolver: Resolver;
let root: string;
let out: string[];
let err: string[];
let ctx: Context;

beforeAll(async () => {
  resolver = await Resolver.create();
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowbook-'));
  cpSync(fixture, root, { recursive: true });
  out = [];
  err = [];
  ctx = { root, resolver, io: { out: (l) => out.push(l), err: (l) => err.push(l) } };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const edit = (file: string, from: string, to: string) => {
  const path = join(root, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
};

describe('check', () => {
  it('passes on the stamped fixture', () => {
    expect(check(ctx)).toBe(0);
    expect(out.at(-1)).toBe(
      '2 flows, 17 nodes: 0 errors, 0 warnings (0 stale, 0 unstamped), 1 unknown source state',
    );
  });

  it('ignores comment and formatting changes', () => {
    edit('src/net/event_loop.cpp', 'void EventLoop::run() {', '// loop\nvoid EventLoop::run()\n{');
    expect(check(ctx)).toBe(0);
    expect(out.at(-1)).toMatch(/0 stale/);
  });

  it('reports stale nodes as warnings, or errors with --strict', () => {
    edit('src/net/event_loop.cpp', 'dispatch(fd);', 'dispatch(fd + 0);');
    expect(check(ctx)).toBe(0);
    expect(out.join('\n')).toMatch(
      /startup\.jsonl:9: warning: stale: src\/net\/event_loop\.cpp#net::EventLoop::run/,
    );
    out.length = 0;
    expect(check(ctx, { strict: true })).toBe(1);
  });

  it('reports renamed functions with suggestions', () => {
    edit('src/util/log.c', 'void log_init(int verbose)', 'void log_setup(int verbose)');
    expect(check(ctx)).toBe(1);
    expect(out.join('\n')).toMatch(
      /startup\.jsonl:3: error: no definition for src\/util\/log\.c#log_init; run `flowbook resolve src\/util\/log\.c`/,
    );
  });

  it('suggests files with the same name for a wrong anchor path', () => {
    edit('.flowbook/flows/startup.jsonl', '"file":"src/util/log.c"', '"file":"log.c"');
    expect(check(ctx)).toBe(1);
    expect(out.join('\n')).toMatch(
      /startup\.jsonl:3: error: source file not found: log\.c; did you mean src\/util\/log\.c\?/,
    );
  });

  it('asks for a signature when an anchor hits an overload', () => {
    edit('.flowbook/flows/startup.jsonl', ',"sig":"(Timer*)"', '');
    expect(check(ctx)).toBe(1);
    expect(out.join('\n')).toMatch(
      /is overloaded; add "sig" with one of: \(int,Callback,void\*\) \| \(Timer\*\)/,
    );
  });
});

describe('stale', () => {
  it('lists only changed or broken nodes', () => {
    expect(stale(ctx)).toBe(0);
    edit('src/proto/parser.cpp', 'return type < 16;', 'return type < 32;');
    out.length = 0;
    expect(stale(ctx, { json: true })).toBe(1);
    expect(JSON.parse(out[0]!)).toMatchObject([
      { flow: 'packet-handling', node: 'valid-type', state: 'stale' },
    ]);
  });
});

describe('stamp', () => {
  it('refreshes fingerprints and only touches node lines', () => {
    edit('src/proto/parser.cpp', 'return type < 16;', 'return type < 32;');
    const path = join(root, '.flowbook/flows/packet-handling.jsonl');
    const before = readFileSync(path, 'utf8').split('\n');
    expect(stamp(ctx, ['packet-handling'])).toBe(0);
    const after = readFileSync(path, 'utf8').split('\n');
    const changed = after.flatMap((l, i) => (l === before[i] ? [] : [i + 1]));
    // Outside git, every node loses "verified"; lines of other kinds must be untouched.
    expect(changed.every((n) => JSON.parse(after[n - 1]!).kind === 'node')).toBe(true);
    expect(JSON.parse(after[7]!)).not.toHaveProperty('verified');
    out.length = 0;
    expect(check(ctx)).toBe(0);
    expect(out.at(-1)).toMatch(/0 stale/);
  });

  it('requires flow ids or --all', () => {
    expect(stamp(ctx, [])).toBe(1);
    expect(stamp(ctx, ['nope'])).toBe(1);
    expect(err).toEqual([
      'error: name the flows to stamp, or pass --all',
      'error: unknown flow(s): nope',
    ]);
  });
});

describe('resolve', () => {
  it('lists definitions as ready-to-use anchors, with sig only for overloads', () => {
    expect(resolve(ctx, join(root, 'src/net/event_loop.cpp'), undefined, undefined)).toBe(0);
    expect(out[0]).toMatch(
      /^\s+5 {2}function {2}\{"file":"src\/net\/event_loop\.cpp","symbol":"net::EventLoop::add","sig":"\(int,Callback,void\*\)"\}$/,
    );
    expect(out[2]).toMatch(
      /\{"file":"src\/net\/event_loop\.cpp","symbol":"net::EventLoop::run"\}$/,
    );
  });

  it('suggests qualified names', () => {
    expect(resolve(ctx, join(root, 'src/net/event_loop.cpp'), 'run', undefined)).toBe(1);
    expect(err[1]).toMatch(/did you mean: 13 {2}function {2}\{.*"net::EventLoop::run"\}/);
  });
});

describe('sites', () => {
  it('prints a summary line per rule', () => {
    expect(sites(ctx)).toBe(0);
    expect(out.slice(-5)).toEqual([
      'job: 5 send, 3 receive, 3 keys paired (1 confirmed), 0 unpaired, 1 forwarding',
      'timer: 1 send, 0 receive, 1 sends paired (1 confirmed), 0 unpaired',
      'event: 3 send, 1 receive, 1 keys paired (1 confirmed), 0 unpaired',
      'app-cb: 1 send, 2 receive, 1 keys paired (0 confirmed), 1 unpaired',
      'mbox: 3 send, 2 receive, 2 keys paired (1 confirmed), 0 unpaired',
    ]);
  });

  it('shows reactors of a send site', () => {
    sites(ctx);
    expect(
      out.some((l) =>
        /jobs\.c:\d+: job send JOB_READ_CNF → rt_main \(case JOB_READ_CNF\), read_done$/.test(l),
      ),
    ).toBe(true);
  });

  it('marks unconfirmed reactors', () => {
    sites(ctx);
    expect(out.find((l) => l.includes('JOB_WRITE_CNF → '))).toContain(
      'rt_main (case JOB_WRITE_CNF) ?',
    );
  });

  it('flags a keyed post whose key has no receive site', () => {
    edit('src/rt/jobs.c', 'case JOB_WRITE_CNF:', '');
    sites(ctx);
    expect(out.find((l) => l.includes('job send JOB_WRITE_CNF → '))).toMatch(
      /→ write_done \? · no receive site for JOB_WRITE_CNF$/,
    );
    expect(out.find((l) => l.startsWith('job: '))).toContain(', 1 without receive site');
    out.length = 0;
    sites(ctx, { json: true });
    const data = JSON.parse(out.join('\n')) as {
      sites: { key?: string; role: string; missingReceive?: boolean }[];
      rules: { rule: string; missingReceive: number }[];
    };
    const send = data.sites.find((s) => s.role === 'send' && s.key === 'JOB_WRITE_CNF')!;
    expect(send.missingReceive).toBe(true);
    expect(data.sites.find((s) => s.key === 'JOB_READ_CNF')!.missingReceive).toBeUndefined();
    expect(data.rules.find((r) => r.rule === 'job')!.missingReceive).toBe(1);
  });

  describe('forwarding sends', () => {
    const wrapper = (file: string, code: string) =>
      writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8') + code);

    it('names the forwarded parameter, counts it, and leaves --unpaired alone', () => {
      wrapper('src/rt/jobs.c', '\nvoid wrap(int a, int kind) { event_set(kind); }\n');
      sites(ctx);
      expect(out.find((l) => l.includes('event send kind'))).toMatch(
        /jobs\.c:\d+: event send kind → forwards parameter kind \(argument 2 of wrap\)$/,
      );
      expect(out.find((l) => l.startsWith('event: '))).toMatch(/, 1 forwarding$/);
      expect(out.find((l) => l.startsWith('job: '))).toMatch(/, 1 forwarding$/);
      out.length = 0;
      sites(ctx, { json: true });
      const data = JSON.parse(out.join('\n')) as {
        sites: { key?: string; forwards?: unknown; forwarded?: boolean }[];
      };
      const row = data.sites.find((s) => s.key === 'kind')!;
      expect(row.forwards).toEqual({ param: 'kind', position: 2 });
      expect(row.forwarded).toBe(true);
      out.length = 0;
      sites(ctx, { unpaired: true });
      expect(out.some((l) => l.includes('event send kind'))).toBe(false);
    });

    it('prints the reactors of a forwarding send that has some', () => {
      wrapper(
        'src/rt/jobs.c',
        '\nvoid wrap2(int a, job_type_t kind) { job_post(0, kind, read_done); }\n',
      );
      sites(ctx);
      const line = out.find((l) => l.includes('job send kind'))!;
      expect(line).toContain('read_done');
      expect(line).not.toContain('no receive site');
      expect(line).not.toContain('forwards parameter');
    });
  });

  it('--unpaired lists only unpaired sites', () => {
    sites(ctx, { unpaired: true });
    const lines = out.filter((l) => /^\S+:\d+: /.test(l));
    expect(lines).toHaveLength(1);
    expect(lines.some((l) => /app\.c:\d+: app-cb receive data_cb → unpaired$/.test(l))).toBe(true);
  });

  it('--rule filters and rejects an unknown rule', () => {
    expect(sites(ctx, { rule: 'timer' })).toBe(0);
    expect(out.filter((l) => /^\S+:\d+: /.test(l)).every((l) => l.includes(' timer '))).toBe(true);
    out.length = 0;
    expect(sites(ctx, { rule: 'nope' })).toBe(1);
    expect(err.join('\n')).toContain('unknown rule');
  });

  it('--json is parseable and 1-based', () => {
    expect(sites(ctx, { json: true })).toBe(0);
    const data = JSON.parse(out.join('\n')) as {
      sites: { file: string; line: number; rule: string; role: string; key?: string }[];
      rules: { rule: string }[];
    };
    expect(data.rules.map((r) => r.rule)).toEqual(['job', 'timer', 'event', 'app-cb', 'mbox']);
    const src = readFileSync(join(root, 'src/rt/jobs.c'), 'utf8').split('\n');
    const tick = data.sites.find((s) => s.role === 'receive' && s.key === 'JOB_TICK')!;
    expect(src[tick.line - 1]).toContain('case JOB_TICK');
  });

  it('marks each of several handler candidates (I3)', () => {
    edit(
      'src/rt/jobs.c',
      'static void on_poll_timeout(void *arg) {',
      'void on_poll_timeout(void *arg) {',
    );
    writeFileSync(join(root, 'src/rt/poll.c'), 'void on_poll_timeout(void *arg) { (void)arg; }\n');
    edit('src/rt/app.c', 'static void app_state(int state)', 'void app_state(int state)');
    writeFileSync(join(root, 'src/rt/ui.c'), 'void app_state(int state) { (void)state; }\n');
    expect(sites(ctx)).toBe(0);
    expect(out.find((l) => l.includes('timer send on_poll_timeout'))).toMatch(
      /jobs\.c:24: timer send on_poll_timeout → on_poll_timeout \(candidate\), on_poll_timeout \(candidate\)$/,
    );
    expect(out.find((l) => l.includes('app-cb send state_cb'))).toMatch(
      /→ src\/rt\/app\.c:6 \(assign state_cb\) \?, app_state \(candidate\), app_state \(candidate\)$/,
    );
  });

  it('prints errors in connections.jsonl to stderr and exits 1 (I4)', () => {
    edit('.flowbook/connections.jsonl', '"timer_add","handler":2', '"timer_add","handlr":2');
    expect(sites(ctx)).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/\.flowbook\/connections\.jsonl:2: error: .*handlr/);
    // The site lines are still printed; the timer rule is not loaded.
    expect(out.some((l) => l.includes(' job send '))).toBe(true);
    expect(out.some((l) => l.includes(' timer '))).toBe(false);
    err.length = 0;
    out.length = 0;
    expect(sites(ctx, { json: true })).toBe(1);
    expect(err[0]).toMatch(/connections\.jsonl:2: error:/);
    expect(() => JSON.parse(out.join('\n'))).not.toThrow();
    // The dropped rule's id is unknown; the error says why.
    err.length = 0;
    expect(sites(ctx, { rule: 'timer' })).toBe(1);
    expect(err[0]).toMatch(/connections\.jsonl:2: error:/);
    expect(err[1]).toContain('unknown rule "timer"');
  });

  it('--unpaired lists a send missing its receive site (M5)', () => {
    edit('src/rt/jobs.c', 'case JOB_WRITE_CNF:', '');
    sites(ctx, { unpaired: true });
    expect(
      out.some((l) =>
        /jobs\.c:17: job send JOB_WRITE_CNF → write_done \? · no receive site for JOB_WRITE_CNF$/.test(
          l,
        ),
      ),
    ).toBe(true);
  });

  it('--json columns are 1-based (M7)', () => {
    sites(ctx, { json: true });
    const data = JSON.parse(out.join('\n')) as {
      sites: { key?: string; role: string; reactors?: { line: number; column: number }[] }[];
    };
    const src = readFileSync(join(root, 'src/rt/jobs.c'), 'utf8').split('\n');
    const read = data.sites.find((s) => s.role === 'send' && s.key === 'JOB_READ_CNF')!;
    const [cse] = read.reactors!;
    expect(src[cse!.line - 1]!.indexOf('JOB_READ_CNF') + 1).toBe(cse!.column);
  });

  it('warns about a skipped file on stderr (M2)', () => {
    writeFileSync(
      join(root, 'src/rt/big.c'),
      `void big(void) { job_post(0, JOB_READ_CNF, 0); }\n${'int x;\n'.repeat(450_000)}`,
    );
    expect(sites(ctx)).toBe(0);
    expect(err).toEqual([
      expect.stringMatching(/^warning: skipped \S*src\/rt\/big\.c: larger than 2 MB \(3\.0 MB\)$/),
    ]);
    err.length = 0;
    expect(check(ctx)).toBe(0);
    expect(err).toEqual([expect.stringMatching(/^warning: skipped \S*src\/rt\/big\.c: /)]);
  });

  it('prints nothing but returns 0 without a connections file', () => {
    rmSync(join(root, '.flowbook/connections.jsonl'));
    expect(sites(ctx)).toBe(0);
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });
});

describe('check with connections', () => {
  it('stays clean on the fixture', () => {
    expect(check(ctx)).toBe(0);
    expect(out.at(-1)).toBe(
      '2 flows, 17 nodes: 0 errors, 0 warnings (0 stale, 0 unstamped), 1 unknown source state',
    );
  });

  it('is unchanged when connections.jsonl is deleted', () => {
    rmSync(join(root, '.flowbook/connections.jsonl'));
    expect(check(ctx)).toBe(0);
    expect(out.at(-1)).toBe(
      '2 flows, 17 nodes: 0 errors, 0 warnings (0 stale, 0 unstamped), 1 unknown source state',
    );
  });

  it('fails when a confirmed key loses its case', () => {
    edit('src/rt/jobs.c', 'case JOB_READ_CNF:', '');
    expect(check(ctx)).toBe(1);
    const text = out.join('\n');
    expect(text).toContain('connections.jsonl:6: error:');
    expect(text).toContain('has no receive site');
  });

  it('fails on an invalid regular expression', () => {
    edit('.flowbook/connections.jsonl', '"JOB_.*"', '"JOB_("');
    expect(check(ctx)).toBe(1);
    expect(out.join('\n')).toMatch(/connections\.jsonl:1: error:/);
  });

  it('warns about a rule that matches nothing', () => {
    const path = join(root, '.flowbook/connections.jsonl');
    const text = readFileSync(path, 'utf8').replace(/\n*$/, '\n');
    writeFileSync(
      path,
      text +
        '{"kind":"rule","id":"ghost","title":"Ghost","type":"queue","send":[{"call":"nope_fn","handler":1}]}\n',
    );
    expect(check(ctx)).toBe(0);
    expect(out.join('\n')).toMatch(/connections\.jsonl:\d+: warning: rule "ghost" matches no site/);
  });
});

describe('states', () => {
  it('prints a line per transition and a summary per machine', () => {
    expect(states(ctx)).toBe(0);
    expect(out).toContain(
      'src/rt/sm_link.c:19: link IDLE → RUN on LINK_EV_START · sets off event → rt_main',
    );
    expect(out).toContain('src/rt/sm_link.c:29: link RUN → FAIL on LINK_EV_ERROR if l->retries>3');
    expect(out).toContain(
      'src/rt/sm_cm.c:17: cm T1 INIT → RUN on CM_EV_START · sets off event → rt_main',
    );
    expect(out).toContain('src/rt/sm_dl.c:13: dl STARTUP → PREOP in dl_startup if d->cmd==1');
    expect(out).toContain('src/rt/sm_dev.c:13: dev * → POWER_ON in dev_abort');
    expect(out.slice(-4)).toEqual([
      'link: 3 states, 3 transitions (3 from a case), 1 sets off',
      'dl: 3 states, 2 transitions (2 from a caller)',
      'cm: 3 states, 4 transitions (4 from a table), 1 sets off',
      'dev: 3 states, 3 transitions (1 from a case, 1 from a scope, 1 unknown)',
    ]);
  });

  it('filters by machine', () => {
    states(ctx, { machine: 'dev' });
    expect(out).toHaveLength(4);
    expect(out.every((l) => l.includes(' dev ') || l.startsWith('dev:'))).toBe(true);
  });

  it('rejects an unknown machine', () => {
    expect(states(ctx, { machine: 'nope' })).toBe(1);
    expect(err[0]).toContain('unknown machine "nope"');
  });

  it('lists only unknown source states with --unknown', () => {
    states(ctx, { unknown: true });
    expect(out.filter((l) => l.includes(' → '))).toEqual([
      'src/rt/sm_dev.c:13: dev * → POWER_ON in dev_abort',
    ]);
  });

  it('prints machines and diagnostics as json', () => {
    states(ctx, { json: true, machine: 'cm' });
    const data = JSON.parse(out.join('\n')) as {
      machines: { id: string; transitions: { from: string; via: string }[] }[];
      diagnostics: unknown[];
    };
    expect(data.machines.map((m) => m.id)).toEqual(['cm']);
    expect(data.machines[0]!.transitions.map((t) => t.from)).toEqual([
      'CM_ST_INIT',
      'CM_ST_INIT',
      'CM_ST_RUN',
      'CM_ST_RUN',
    ]);
    expect(data.diagnostics).toEqual([]);
  });

  it('exits 1 when the machines file has errors', () => {
    edit('.flowbook/machines.jsonl', '"id":"dev"', '"idd":"dev"');
    expect(states(ctx)).toBe(1);
    expect(err.some((l) => l.includes('machines.jsonl'))).toBe(true);
  });
  it('exits 1 when the machine index has errors, and prints them', () => {
    edit('.flowbook/machines.jsonl', '"symbol":"dev_init"', '"symbol":"gone"');
    expect(states(ctx)).toBe(1);
    expect(err.some((l) => l.includes('no definition for src/rt/sm_dev.c#gone'))).toBe(true);
    out.length = 0;
    expect(states(ctx, { json: true })).toBe(1);
    const data = JSON.parse(out.join('\n')) as { diagnostics: { message: string }[] };
    expect(data.diagnostics.map((d) => d.message)).toContain(
      'no definition for src/rt/sm_dev.c#gone',
    );
  });

  it('includes file-level diagnostics in json', () => {
    edit('.flowbook/machines.jsonl', '"id":"dev"', '"idd":"dev"');
    expect(states(ctx, { json: true })).toBe(1);
    const data = JSON.parse(out.join('\n')) as { diagnostics: { file: string }[] };
    expect(data.diagnostics.length).toBeGreaterThan(0);
    expect(data.diagnostics.every((d) => d.file === '.flowbook/machines.jsonl')).toBe(true);
  });
});

describe('check with machines', () => {
  it('reports machine diagnostics and never fails strict on unknown sources', () => {
    edit('.flowbook/machines.jsonl', '"state":"DEV_ST_POWER_ON"', '"state":"DEV_ST_TYPO"');
    expect(check(ctx, { strict: true })).toBe(0);
    expect(out.some((l) => l.includes('DEV_ST_TYPO') && l.includes('warning'))).toBe(true);
    expect(out.at(-1)).toContain('1 unknown source state');
  });
});

describe('trace decode', () => {
  const A = 0x1000;
  const B = 0x1100;
  const DESC = 0x3000;
  const STR = 0x4000;

  /** Builder ELF32: functions a/b, one event descriptor at DESC, build id `buildId`. */
  function testElf(buildId = 'B1', eType = 2): Uint8Array {
    const strings = ['ar_open, handle, st', 'src/x.c', 'a', buildId];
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
    return buildElf({
      class: 32,
      machine: 40,
      eType,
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

  const capture = (id = 'B1', withB = true) =>
    Uint8Array.from(
      [
        encHeader(1, 4, 1_000_000, 12, 1000n, id),
        encCtx(0, 0x2000n, 'main'),
        encEnter(0, 1100n, A),
        encEvent(0, 1110n, DESC, [5, 0]),
        ...(withB ? [encEnter(0, 1120n, B), encExit(0, 1130n, B)] : []),
        encExit(0, withB ? 1500n : 1140n, A),
      ].flat(),
    );

  beforeEach(() => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/x.c'), 'void a(void) {}\n');
    writeFileSync(join(root, 'cap.bin'), capture());
    writeFileSync(join(root, 'fw.elf'), testElf());
  });

  const run = (opts: Parameters<typeof traceDecode>[2] = {}) =>
    traceDecode(ctx, join(root, 'cap.bin'), { elf: join(root, 'fw.elf'), ...opts });

  it('prints a text summary', () => {
    expect(run()).toBe(0);
    expect(out).toEqual([
      'build B1, 1000000 Hz, 12 ticks/record, 0.500 ms',
      'records: enter 2, exit 2, event 1',
      'contexts: main 5',
      'drops 0, corrupt 0, unmatched exits 0, open at end 0',
      'unresolved: b',
    ]);
    expect(err).toEqual(['warning: no compile_commands.json; resolving against all source files']);
  });

  it('prints the summary as JSON', () => {
    expect(run({ json: true })).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ buildId: 'B1', unresolved: ['b'] });
  });

  it('uses compile_commands.json when present', () => {
    writeFileSync(
      join(root, 'compile_commands.json'),
      JSON.stringify([{ directory: root, file: 'src/x.c', command: 'cc x.c' }]),
    );
    expect(run()).toBe(0);
    expect(err).toEqual([]);
  });

  it('errors on an explicit missing --compile-commands', () => {
    const missing = join(root, 'nope.json');
    expect(run({ compileCommands: missing })).toBe(1);
    expect(err).toEqual([`error: compile_commands.json not found: ${missing}`]);
    expect(out).toEqual([]);
  });

  it('writes events as JSONL with --out', () => {
    expect(run({ out: join(root, 'events.jsonl') })).toBe(0);
    const lines = readFileSync(join(root, 'events.jsonl'), 'utf8').trim().split('\n');
    expect(lines.map((l) => (JSON.parse(l) as { kind: string }).kind)).toEqual([
      'enter',
      'event',
      'enter',
      'exit',
      'exit',
    ]);
  });

  it('fails --strict on an unresolved function, but only then', () => {
    expect(run({ strict: true })).toBe(1);
    expect(out[0]).toMatch(/^build B1/);
    writeFileSync(join(root, 'cap.bin'), capture('B1', false));
    out.length = 0;
    expect(run({ strict: true })).toBe(0);
    expect(out).toContain('records: enter 1, exit 1, event 1');
  });

  it('fails on a mismatched build id', () => {
    writeFileSync(join(root, 'cap.bin'), capture('B2'));
    expect(run()).toBe(1);
    expect(err.join('\n')).toContain('build id mismatch');
  });

  it('warns about a PIE ELF, and fails --strict on it', () => {
    writeFileSync(join(root, 'cap.bin'), capture('B1', false));
    writeFileSync(join(root, 'fw.elf'), testElf('B1', 3));
    const warning = 'warning: PIE ELF (ET_DYN): link with -no-pie / fixed addresses';
    expect(run()).toBe(0);
    expect(err).toContain(warning);
    err.length = 0;
    expect(run({ strict: true })).toBe(1);
    expect(err).toContain(warning);
  });

  it('prefixes ELF errors once', () => {
    writeFileSync(join(root, 'fw.elf'), 'not an elf');
    expect(run()).toBe(1);
    expect(err.at(-1)).toBe('error: not an ELF file');
  });

  it('requires --elf', () => {
    expect(traceDecode(ctx, join(root, 'cap.bin'), {})).toBe(1);
    expect(err).toContain('error: --elf is required');
  });
});

describe('trace store commands', () => {
  const APP = 0x1000;
  const WORK = 0x1100;
  const HELPER = 0x1200;
  const DESC = 0x3000;
  const STR = 0x4000;
  const SRC = [
    'void helper(void) {}',
    'void work(int i) { helper(); }',
    'void app_task(void) { for (int i = 0; i < 3; i++) work(i); }',
    '',
  ].join('\n');

  let store: string;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const sha256 = (b: Uint8Array) => 'sha256:' + createHash('sha256').update(b).digest('hex');

  function elf(): Uint8Array {
    const strings = ['req_post, id', 'src/app.c', 'app_task', 'B1'];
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
    return buildElf({
      class: 32,
      machine: 40,
      symbols: [
        { name: 'app.c', value: 0, size: 0, type: 'FILE', bind: 'LOCAL' },
        { name: 'app_task', value: APP, size: 0x100, type: 'FUNC', bind: 'GLOBAL' },
        { name: 'work', value: WORK, size: 0x100, type: 'FUNC', bind: 'GLOBAL' },
        { name: 'helper', value: HELPER, size: 0x100, type: 'FUNC', bind: 'GLOBAL' },
        { name: 'fbtrace_build_id', value: offs[3]!, size: 3, type: 'OBJECT', bind: 'GLOBAL' },
      ],
      sections: [
        { name: '.text', addr: APP, data: new Uint8Array(0x300), exec: true },
        { name: '.rodata', addr: DESC, data: desc },
        { name: '.strs', addr: STR, data: Uint8Array.from(bytes) },
      ],
    });
  }

  /** app_task → (work → helper) ×3, one req_post event; `drops` adds a drop record. */
  function capture(drops = 0): Uint8Array {
    const recs: number[][] = [encHeader(1, 4, 1_000_000, 12, 1000n, 'B1'), encCtx(0, 1n, 'main')];
    let t = 1100n;
    recs.push(encEnter(0, t++, APP), encEvent(0, t++, DESC, [7]));
    for (let i = 0; i < 3; i++) {
      recs.push(encEnter(0, t++, WORK), encEnter(0, t++, HELPER));
      recs.push(encExit(0, t++, HELPER), encExit(0, t++, WORK));
    }
    if (drops) recs.push(encDrop(t++, drops));
    recs.push(encExit(0, t++, APP));
    return Uint8Array.from(recs.flat());
  }

  interface RunOpts {
    test?: string;
    verdict?: string;
    started?: string;
    dirty?: boolean;
    commits?: Record<string, string>;
    drops?: number;
  }
  function writeRun(run: string, o: RunOpts = {}): string {
    const dir = join(store, 'runs', run);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(store, 'elf'), { recursive: true });
    const cap = capture(o.drops);
    const fw = elf();
    writeFileSync(join(dir, 'capture.fbt'), cap);
    writeFileSync(join(store, 'elf', 'fw.elf'), fw);
    const manifest = {
      format: 1,
      run,
      test: o.test ?? 'basic',
      verdict: o.verdict ?? 'pass',
      started: o.started ?? '2026-11-28T10:00:00Z',
      commits: o.commits ?? { '.': git('rev-parse', 'HEAD') },
      dirty: o.dirty ?? false,
      capture: 'capture.fbt',
      elf: '../../elf/fw.elf',
      files: { 'capture.fbt': sha256(cap), '../../elf/fw.elf': sha256(fw) },
    };
    writeFileSync(join(dir, 'run.json'), JSON.stringify(manifest, null, 2) + '\n');
    return dir;
  }

  const refPath = (slug: string) => join(root, '.flowbook', 'flows', `ref.${slug}.jsonl`);
  const records = (slug: string) =>
    readFileSync(refPath(slug), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  const reset = () => {
    out.length = 0;
    err.length = 0;
  };

  beforeEach(() => {
    delete process.env.FLOWBOOK_STORE;
    rmSync(root, { recursive: true, force: true });
    root = mkdtempSync(join(tmpdir(), 'flowbook-trace-'));
    store = mkdtempSync(join(tmpdir(), 'flowbook-store-'));
    ctx = { ...ctx, root };
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, '.flowbook', 'flows'), { recursive: true });
    writeFileSync(join(root, 'src/app.c'), SRC);
    writeFileSync(
      join(root, 'compile_commands.json'),
      JSON.stringify([{ directory: root, file: 'src/app.c', command: 'cc -c src/app.c' }]),
    );
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
  });
  afterEach(() => rmSync(store, { recursive: true, force: true }));

  it('requires a store', () => {
    expect(traceRuns(ctx, {})).toBe(1);
    expect(err).toEqual([
      'error: no capture store (use --store, FLOWBOOK_STORE or a store record)',
    ]);
  });

  it('imports runs, skips unchanged ones and reports a tampered capture', () => {
    writeRun('r1');
    writeRun('r2', { test: 'other' });
    expect(traceImport(ctx, [], { store })).toBe(0);
    expect(out).toEqual([
      'r1  basic  pass  15 events  0 drops',
      'r2  other  pass  15 events  0 drops',
    ]);
    reset();
    expect(traceImport(ctx, [], { store })).toBe(0);
    expect(out).toEqual([
      'r1  basic  pass  15 events  0 drops  (unchanged)',
      'r2  other  pass  15 events  0 drops  (unchanged)',
    ]);
    reset();
    const r3 = writeRun('r3');
    writeFileSync(join(r3, 'capture.fbt'), capture(1));
    writeRun('r4');
    expect(traceImport(ctx, [], { store })).toBe(1);
    expect(err).toEqual([expect.stringMatching(/^error: .*r3: capture\.fbt: hash mismatch$/)]);
    expect(out).toContain('r4  basic  pass  15 events  0 drops');
  });

  it('lists runs and marks the one a reference names', () => {
    writeRun('r1', { started: '2026-11-28T10:00:00Z' });
    writeRun('r2', { started: '2026-11-28T11:00:00Z' });
    expect(traceImport(ctx, [], { store })).toBe(0);
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    reset();
    expect(traceRuns(ctx, { store })).toBe(0);
    expect(out).toEqual([
      '* r1  basic  pass  2026-11-28T10:00:00Z  15 events  0 drops',
      '  r2  basic  pass  2026-11-28T11:00:00Z  15 events  0 drops',
    ]);
    reset();
    expect(traceRuns(ctx, { store, json: true })).toBe(0);
    const rows = JSON.parse(out.join('\n')) as { run: string; reference: boolean }[];
    expect(rows.map((r) => [r.run, r.reference])).toEqual([
      ['r1', true],
      ['r2', false],
    ]);
  });

  it('shows a run with repeats folded, importing it first', () => {
    writeRun('r1');
    expect(traceShow(ctx, 'r1', { store })).toBe(0);
    expect(out).toEqual([
      'task main',
      '  app_task',
      '    req_post id=7',
      '    ×3',
      '      work',
      '        helper',
    ]);
    reset();
    expect(traceShow(ctx, 'r1', { store, depth: 1 })).toBe(0);
    expect(out).toEqual(['task main', '  app_task (+6 calls below)', '    req_post id=7']);
    reset();
    expect(traceShow(ctx, 'r1', { store, json: true })).toBe(0);
    const sigs: { values: unknown[] }[] = [];
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) n.forEach(walk);
      else if (n && typeof n === 'object') {
        const o = n as Record<string, unknown>;
        if (o.type === 'signal') sigs.push(o as { values: unknown[] });
        Object.values(o).forEach(walk);
      }
    };
    walk(JSON.parse(out.join('\n')));
    expect(sigs.length).toBeGreaterThan(0);
    for (const s of sigs) expect(s.values.some((v) => Array.isArray(v))).toBe(false);
    // `req_post id=7`, once: one summary object per argument.
    expect(sigs[0]!.values).toEqual([{ count: 1, distinct: 1, min: 7, max: 7, values: [7] }]);
    reset();
    expect(traceShow(ctx, 'nope', { store })).toBe(1);
    expect(err[0]).toMatch(/^error: .*nope/);
  });

  it('promotes a run into a reference flow that check keeps fresh, then stale', () => {
    writeRun('r1');
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    expect(out).toEqual([
      `${displayPath(root, '.flowbook/flows/ref.basic.jsonl')}: 4 steps, 4 nodes, 1 tasks`,
    ]);
    const recs = records('basic');
    expect(recs[1]).toMatchObject({
      kind: 'reference',
      test: 'basic',
      run: 'r1',
      build: 'B1',
      events: 15,
      drops: 0,
      unresolved: 0,
      maxSteps: 300,
    });
    expect(recs[1]!.forced).toBeUndefined();
    const head = git('rev-parse', 'HEAD');
    const work = recs.find((r) => r.kind === 'node' && r.id === 'work')!;
    expect(work).toMatchObject({ anchor: { file: 'src/app.c', symbol: 'work' }, verified: head });
    expect(work.fp).toEqual(expect.any(String));
    reset();
    expect(check(ctx, { strict: true })).toBe(0);
    expect(out.at(-1)).toBe('1 flows, 4 nodes: 0 errors, 0 warnings (0 stale, 0 unstamped)');
    edit('src/app.c', 'helper(); }', 'helper(); helper(); }');
    reset();
    expect(check(ctx, { strict: true })).toBe(1);
    expect(out.some((l) => l.includes('error: stale: src/app.c#work'))).toBe(true);
  });

  it("takes fingerprints from the run's commit", () => {
    writeRun('r1');
    edit('src/app.c', 'helper(); }', 'helper(); helper(); }');
    git('commit', '-q', '-am', 'change work');
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    reset();
    expect(check(ctx, { strict: true })).toBe(1);
    expect(out.filter((l) => l.includes('stale:'))).toEqual([
      expect.stringContaining('src/app.c#work'),
    ]);
  });

  it('refuses bad runs unless forced, and records what was forced', () => {
    writeRun('r1', {
      verdict: 'fail',
      drops: 2,
      dirty: true,
      commits: { '.': 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
    });
    expect(tracePromote(ctx, 'r1', { store })).toBe(1);
    expect(err.at(-1)).toMatch(
      /^error: refusing to promote r1: verdict .*, drops .*, dirty.*, commit.* \(use --force\)$/,
    );
    expect(existsSync(refPath('basic'))).toBe(false);
    reset();
    expect(tracePromote(ctx, 'r1', { store, force: true })).toBe(0);
    const recs = records('basic');
    expect(recs[1]!.forced).toEqual(['verdict', 'drops', 'dirty', 'commit']);
    const work = recs.find((r) => r.kind === 'node' && r.id === 'work')!;
    expect(work.fp).toEqual(expect.any(String));
    expect(work.verified).toBeUndefined();
  });

  it('refuses a run whose repo has no commit entry', () => {
    writeRun('r1', { commits: { 'third_party/x': git('rev-parse', 'HEAD') } });
    expect(tracePromote(ctx, 'r1', { store })).toBe(1);
    expect(err.at(-1)).toMatch(/^error: refusing to promote r1: commit.* \(use --force\)$/);
  });

  it('refuses a test whose slug collides with another test', () => {
    writeRun('r1', { test: 'a b' });
    writeRun('r2', { test: 'a/b' });
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    reset();
    expect(tracePromote(ctx, 'r2', { store })).toBe(1);
    expect(err.at(-1)).toMatch(/^error: .*ref\.a-b\.jsonl.*"a b"/);
  });

  it('warns about missing evidence only when the store exists', () => {
    writeRun('r1');
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    reset();
    expect(check(ctx, { strict: true })).toBe(0);
    expect(out.some((l) => l.includes('evidence'))).toBe(false);
    reset();
    expect(check(ctx, { strict: true, store: join(store, 'missing') })).toBe(0);
    expect(out.some((l) => l.includes('evidence'))).toBe(false);
    rmSync(join(store, 'runs', 'r1'), { recursive: true });
    reset();
    writeFileSync(
      join(root, '.flowbook', 'config.jsonl'),
      JSON.stringify({ kind: 'store', path: relative(root, store) }) + '\n',
    );
    expect(check(ctx, { strict: true })).toBe(0);
    expect(out).toContain(
      `${displayPath(root, '.flowbook/flows/ref.basic.jsonl')}:2: warning: evidence unavailable: run r1 is not in the capture store`,
    );
  });

  it('rejects a manifest whose commit is not a hex SHA at import', () => {
    writeRun('r1', { commits: { '.': 'HEAD' } });
    expect(traceImport(ctx, [], { store })).toBe(1);
    expect(err).toEqual([
      expect.stringMatching(/^error: .*r1: .*run\.json: commits\.\.: use a hex commit SHA/),
    ]);
  });

  it('expands a short commit to the full SHA in verified', () => {
    const head = git('rev-parse', 'HEAD');
    writeRun('r1', { commits: { '.': head.slice(0, 8) } });
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    const recs = records('basic');
    expect(recs[1]!.commits).toEqual({ '.': head.slice(0, 8) });
    const work = recs.find((r) => r.kind === 'node' && r.id === 'work')!;
    expect(work.verified).toBe(head);
    reset();
    expect(check(ctx, { strict: true })).toBe(0);
  });

  it('refuses a commit that does not resolve in its repo', () => {
    writeRun('r1', { commits: { '.': '0123456789abcdef' } });
    expect(tracePromote(ctx, 'r1', { store })).toBe(1);
    expect(err.at(-1)).toMatch(
      /^error: refusing to promote r1: commit .*0123456.* \(use --force\)$/,
    );
  });

  it('skips an unchanged run without reading its capture', () => {
    const dir = writeRun('r1');
    expect(traceImport(ctx, [], { store })).toBe(0);
    rmSync(join(dir, 'capture.fbt'));
    reset();
    expect(traceImport(ctx, [], { store })).toBe(0);
    expect(out).toEqual(['r1  basic  pass  15 events  0 drops  (unchanged)']);
    expect(err).toEqual([]);
    // A changed manifest is verified again.
    const manifest = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as object;
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...manifest, test: 'renamed' }));
    reset();
    expect(traceImport(ctx, [], { store })).toBe(1);
    expect(err).toEqual([expect.stringMatching(/r1: capture\.fbt: cannot read$/)]);
  });

  it('errors on a store directory that does not exist', () => {
    const missing = join(store, 'nope');
    expect(traceImport(ctx, [], { store: missing })).toBe(1);
    expect(err).toEqual([`error: capture store not found: ${missing}`]);
  });

  it('import --promote fails when a promotion is refused', () => {
    writeRun('r1', { dirty: true });
    writeRun('r2', { test: 'other' });
    expect(traceImport(ctx, [], { store, promote: true })).toBe(1);
    expect(err.at(-1)).toMatch(/^error: refusing to promote r1: dirty build \(use --force\)$/);
    expect(existsSync(refPath('basic'))).toBe(false);
    expect(existsSync(refPath('other'))).toBe(true);
  });

  it('import --promote reports a slug collision', () => {
    writeRun('r1', { test: 'a b' });
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    const before = readFileSync(refPath('a-b'), 'utf8');
    writeRun('r2', { test: 'a/b' });
    reset();
    expect(traceImport(ctx, [], { store, promote: true })).toBe(1);
    expect(err).toEqual([
      `error: ${displayPath(root, '.flowbook/flows/ref.a-b.jsonl')} holds the reference of test "a b"; test "a/b" maps to the same file`,
    ]);
    expect(readFileSync(refPath('a-b'), 'utf8')).toBe(before);
  });

  it('maps a root below its repo top to the "." commit', () => {
    // The Flowbook root is a subdirectory of the git repo: "." still means the repo of root.
    const top = root;
    const sub = join(top, 'fw');
    mkdirSync(join(sub, 'src'), { recursive: true });
    mkdirSync(join(sub, '.flowbook', 'flows'), { recursive: true });
    writeFileSync(join(sub, 'src/app.c'), SRC);
    writeFileSync(
      join(sub, 'compile_commands.json'),
      JSON.stringify([{ directory: sub, file: 'src/app.c', command: 'cc -c src/app.c' }]),
    );
    git('add', '.');
    git('commit', '-q', '-m', 'fw');
    const head = git('rev-parse', 'HEAD');
    writeRun('r1', { commits: { '.': head } });
    edit('fw/src/app.c', 'helper(); }', 'helper(); helper(); }');
    const subCtx = { ...ctx, root: sub };
    expect(tracePromote(subCtx, 'r1', { store })).toBe(0);
    const recs = readFileSync(join(sub, '.flowbook/flows/ref.basic.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const work = recs.find((r) => r.kind === 'node' && r.id === 'work')!;
    expect(work.verified).toBe(head);
    reset();
    // Fingerprint from the commit, not the edited working tree: work is stale, helper is not.
    expect(check(subCtx, { strict: true })).toBe(1);
    expect(out.filter((l) => l.includes('stale:'))).toEqual([
      expect.stringContaining('src/app.c#work'),
    ]);
  });

  it('takes fingerprints of a nested repo from its own commit', () => {
    // src/ becomes its own repository (ignored by the outer one) with its own commits entry.
    const inner = join(root, 'src');
    const gitIn = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: inner,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    git('rm', '-q', '--cached', 'src/app.c');
    writeFileSync(join(root, '.gitignore'), 'src/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'nest src');
    gitIn('init', '-q');
    gitIn('add', '.');
    gitIn('commit', '-q', '-m', 'inner v1');
    const innerV1 = gitIn('rev-parse', 'HEAD');
    edit('src/app.c', 'helper(); }', 'helper(); helper(); }');
    gitIn('commit', '-q', '-am', 'inner v2');
    writeRun('r1', { commits: { '.': git('rev-parse', 'HEAD'), src: innerV1.slice(0, 10) } });
    expect(tracePromote(ctx, 'r1', { store })).toBe(0);
    const work = records('basic').find((r) => r.kind === 'node' && r.id === 'work')!;
    expect(work.verified).toBe(innerV1);
    reset();
    // The working tree is inner v2, so only work differs from the fingerprint taken at v1.
    expect(check(ctx, { strict: true })).toBe(1);
    expect(out.filter((l) => l.includes('stale:'))).toEqual([
      expect.stringContaining('src/app.c#work'),
    ]);
  });

  it('import --promote fills only missing references; promote is reproducible', () => {
    writeRun('r1', { test: 'basic', started: '2026-11-28T10:00:00Z' });
    writeRun('r2', { test: 'basic', started: '2026-11-28T12:00:00Z' });
    writeRun('r3', { test: 'basic', started: '2026-11-28T13:00:00Z', verdict: 'fail' });
    writeRun('r4', { test: 'other' });
    expect(tracePromote(ctx, 'r4', { store })).toBe(0);
    const otherBefore = readFileSync(refPath('other'), 'utf8');
    reset();
    expect(traceImport(ctx, [], { store, promote: true })).toBe(0);
    expect(records('basic')[1]).toMatchObject({ run: 'r2' });
    expect(readFileSync(refPath('other'), 'utf8')).toBe(otherBefore);
    const first = readFileSync(refPath('basic'), 'utf8');
    expect(first.endsWith('}\n')).toBe(true);
    expect(tracePromote(ctx, 'r2', { store })).toBe(0);
    expect(readFileSync(refPath('basic'), 'utf8')).toBe(first);
  });
});
