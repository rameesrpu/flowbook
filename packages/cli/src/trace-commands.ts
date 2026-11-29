// `flowbook trace import | runs | show | promote`: the capture store, the run index and
// reference flows. Decoding itself is `traceDecode`'s path (`decodeSetup`).
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path';
import type {
  FlowFileRecord,
  InstanceRecord,
  NodeRecord,
  ReferenceRecord,
  Workspace,
} from '@flowbook/core';
import {
  fileAtCommit,
  readWorkspace,
  repoTop,
  repoTopFor,
  resolveCommit,
  type SymbolInfo,
} from '@flowbook/resolver';
import {
  decode,
  listRunDirs,
  readManifest,
  readRunFiles,
  refSlug,
  renderText,
  summarizeRun,
  tasksToJson,
  summarizeWithBudget,
  toFlowRecords,
  TraceIndex,
  type RunRow,
} from '@flowbook/trace';
import { decodeSetup, errorLine, storeDir, type Context, type DecodeSetup } from './commands.js';
import { displayPath } from './io.js';

const DEFAULT_MAX_STEPS = 300;
const NO_STORE = 'error: no capture store (use --store, FLOWBOOK_STORE or a store record)';
type Forced = NonNullable<ReferenceRecord['forced']>[number];

const cwdPath = (p: string): string => relative(process.cwd(), p) || p;
const refFile = (test: string): string => `.flowbook/flows/ref.${refSlug(test)}.jsonl`;

/** Opens the index for a command that needs the store; undefined (and an error) without one. */
function openStore(
  ctx: Context,
  flag: string | undefined,
  rebuild?: boolean,
  requireDir = false,
): { ws: Workspace; store: string; index: TraceIndex } | undefined {
  const ws = readWorkspace(ctx.root);
  const store = storeDir(ctx.root, ws, flag);
  if (store === undefined) {
    ctx.io.err(NO_STORE);
    return undefined;
  }
  // Checked before the index opens, so a mistyped store with --rebuild leaves the index alone.
  if (requireDir && !existsSync(store)) {
    ctx.io.err(`error: capture store not found: ${store}`);
    return undefined;
  }
  return { ws, store, index: TraceIndex.open(ctx.root, { rebuild }) };
}

/** Builds the decode setup on first use and prints its warnings once. */
function lazySetup(ctx: Context, compileCommands?: string): () => DecodeSetup {
  let setup: DecodeSetup | undefined;
  return () => {
    if (!setup) {
      setup = decodeSetup(ctx, compileCommands);
      for (const w of setup.warnings) ctx.io.err(`warning: ${w}`);
    }
    return setup;
  };
}

/**
 * Verifies and decodes one run directory into the index, unless its manifest is unchanged: an
 * unchanged run.json (same hash as indexed) is skipped without reading the run's other files.
 */
function importDir(
  index: TraceIndex,
  dir: string,
  setup: () => DecodeSetup,
): { row: RunRow; unchanged: boolean } {
  const head = readManifest(dir);
  const run = head.manifest.run;
  const unchanged = index.manifestHash(run) === head.manifestHash;
  if (!unchanged) {
    const stored = readRunFiles(head);
    const { anchorOf, instances } = setup();
    const { events, summary } = decode({
      capture: stored.capture,
      elf: stored.elf,
      anchorOf,
      instances,
    });
    index.importRun(stored.manifest, stored.manifestHash, dir, summary, events);
  }
  return { row: index.run(run)!, unchanged };
}

const importLine = (r: RunRow, unchanged: boolean): string =>
  `${r.run}  ${r.test}  ${r.verdict}  ${r.events} events  ${r.summary.drops} drops` +
  (unchanged ? '  (unchanged)' : '');

/** The run from the index, importing `<store>/runs/<run>` first when it is not there. */
function ensureRun(
  ctx: Context,
  index: TraceIndex,
  store: string,
  run: string,
): RunRow | undefined {
  const have = index.run(run);
  if (have) return have;
  const dir = join(store, 'runs', run);
  if (!existsSync(join(dir, 'run.json'))) {
    ctx.io.err(`error: run ${run} is neither in the index nor in the capture store`);
    return undefined;
  }
  try {
    return importDir(index, dir, lazySetup(ctx)).row;
  } catch (e) {
    ctx.io.err(`error: ${cwdPath(dir)}: ${errorLine(e).replace(/^error: /, '')}`);
    return undefined;
  }
}

export function traceImport(
  ctx: Context,
  dirs: string[],
  opts: { store?: string; rebuild?: boolean; promote?: boolean; compileCommands?: string } = {},
): number {
  if (opts.compileCommands !== undefined && !existsSync(opts.compileCommands)) {
    ctx.io.err(`error: compile_commands.json not found: ${opts.compileCommands}`);
    return 1;
  }
  // Explicit run directories may live outside the store; only a store scan needs the store.
  const opened = openStore(ctx, opts.store, opts.rebuild, dirs.length === 0);
  if (!opened) return 1;
  const { ws, store, index } = opened;
  try {
    const setup = lazySetup(ctx, opts.compileCommands);
    const targets =
      dirs.length === 0
        ? listRunDirs(store)
        : dirs.map((d) => (existsSync(resolvePath(d)) ? resolvePath(d) : join(store, 'runs', d)));
    let failed = 0;
    const seen: RunRow[] = [];
    for (const dir of targets) {
      try {
        const { row, unchanged } = importDir(index, dir, setup);
        seen.push(row);
        ctx.io.out(importLine(row, unchanged));
      } catch (e) {
        ctx.io.err(`error: ${cwdPath(dir)}: ${errorLine(e).replace(/^error: /, '')}`);
        failed++;
      }
    }
    if (opts.promote) {
      // Newest passing run per test, only for tests without a reference file yet.
      const newest = new Map<string, RunRow>();
      for (const r of seen) {
        if (r.verdict !== 'pass') continue;
        const cur = newest.get(r.test);
        if (!cur || later(r, cur)) newest.set(r.test, r);
      }
      for (const r of newest.values()) {
        const path = join(ctx.root, refFile(r.test));
        if (existsSync(path)) {
          // An existing file is skipped when it is this test's reference, a collision otherwise.
          if (referenceTest(path) !== r.test) {
            ctx.io.err(collisionError(ctx, r.test, path));
            failed++;
          }
          continue;
        }
        if (promoteRow(ctx, index, ws, r, {}) !== 0) failed++;
      }
    }
    return failed > 0 ? 1 : 0;
  } finally {
    index.close();
  }
}

const later = (a: RunRow, b: RunRow): boolean => {
  const ta = Date.parse(a.started);
  const tb = Date.parse(b.started);
  return ta !== tb ? ta > tb : a.run > b.run;
};

export function traceRuns(
  ctx: Context,
  opts: { store?: string; test?: string; json?: boolean } = {},
): number {
  const opened = openStore(ctx, opts.store);
  if (!opened) return 1;
  const { ws, index } = opened;
  try {
    const named = new Set(ws.flows.flatMap((f) => (f.reference ? [f.reference.run] : [])));
    const rows = index.runs({ test: opts.test });
    if (opts.json) {
      ctx.io.out(
        JSON.stringify(
          rows.map((r) => ({ ...r, reference: named.has(r.run) })),
          null,
          2,
        ),
      );
      return 0;
    }
    if (rows.length === 0) ctx.io.out('no imported runs (see `flowbook trace import`)');
    for (const r of rows) {
      ctx.io.out(
        `${named.has(r.run) ? '*' : ' '} ${r.run}  ${r.test}  ${r.verdict}  ${r.started}  ` +
          `${r.events} events  ${r.summary.drops} drops`,
      );
    }
    return 0;
  } finally {
    index.close();
  }
}

export function traceShow(
  ctx: Context,
  run: string,
  opts: { store?: string; ctx?: string; depth?: number; json?: boolean } = {},
): number {
  const opened = openStore(ctx, opts.store);
  if (!opened) return 1;
  const { ws, store, index } = opened;
  try {
    if (!ensureRun(ctx, index, store, run)) return 1;
    const instances = ws.config.instances ?? [];
    const all = summarizeRun(index.eventsIter(run), { instances, maxDepth: opts.depth });
    const tasks = opts.ctx === undefined ? all : all.filter((t) => t.ctx === opts.ctx);
    if (opts.ctx !== undefined && tasks.length === 0) {
      ctx.io.err(
        `error: run ${run} has no task "${opts.ctx}"; tasks: ${all.map((t) => t.ctx).join(', ')}`,
      );
      return 1;
    }
    if (opts.json) ctx.io.out(JSON.stringify(tasksToJson(tasks), null, 2));
    else for (const line of renderText(tasks, { instances })) ctx.io.out(line);
    return 0;
  } finally {
    index.close();
  }
}

export function tracePromote(
  ctx: Context,
  run: string,
  opts: { store?: string; force?: boolean; maxSteps?: number; out?: string } = {},
): number {
  const opened = openStore(ctx, opts.store);
  if (!opened) return 1;
  const { ws, store, index } = opened;
  try {
    const row = ensureRun(ctx, index, store, run);
    if (!row) return 1;
    return promoteRow(ctx, index, ws, row, opts);
  } finally {
    index.close();
  }
}

const toPosix = (p: string): string => p.split(sep).join('/');

interface SourceAt {
  text?: string;
  /** Set when the text is the file at the run's commit. */
  sha?: string;
}

/**
 * Where each anchored file's text comes from: the file at its repo's commit in the run, or the
 * problem that prevents that (no entry for the repo, or a commit missing from the clone). The
 * manifest's commit is resolved in that repo, so `sha` is always the full SHA.
 */
function sourcesAtRun(
  root: string,
  files: string[],
  commits: Record<string, string>,
): { sources: Map<string, SourceAt>; problems: string[] } {
  const realRoot = realpathSync(root);
  const rootTop = repoTop(realRoot);
  const sources = new Map<string, SourceAt>();
  const problems: string[] = [];
  const full = new Map<string, string | undefined>();
  for (const file of files) {
    const top = repoTopFor(root, file);
    if (top === undefined) {
      problems.push(`${file} is not in a git repository`);
      continue;
    }
    const key = top === rootTop ? '.' : toPosix(relative(realRoot, top));
    const given = commits[key];
    if (given === undefined) {
      problems.push(`no commit for repo "${key}" of ${file}`);
      continue;
    }
    const at = `${top}\0${given}`;
    if (!full.has(at)) full.set(at, resolveCommit(top, given));
    const sha = full.get(at);
    if (sha === undefined) {
      problems.push(`${given} is not a commit of repo "${key}"`);
      continue;
    }
    const text = fileAtCommit(root, sha, file);
    if (text === undefined) {
      problems.push(`${file} not found at ${sha.slice(0, 7)}`);
      continue;
    }
    sources.set(file, { text, sha });
  }
  return { sources, problems: [...new Set(problems)] };
}

function readWorking(root: string, file: string): string | undefined {
  try {
    return readFileSync(join(root, file), 'utf8');
  } catch {
    return undefined;
  }
}

/** The `test` of the reference record in an existing flow file, or null when it has none. */
function referenceTest(path: string): string | null {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    try {
      const r = JSON.parse(line) as { kind?: unknown; test?: unknown };
      if (r.kind === 'reference' && typeof r.test === 'string') return r.test;
    } catch {
      // not a record; ignore
    }
  }
  return null;
}

/** The error for a test whose reference file holds another test's reference (or no reference). */
function collisionError(ctx: Context, test: string, path: string): string {
  const other = referenceTest(path);
  const holds =
    other === null ? 'a flow that is not a reference' : `the reference of test "${other}"`;
  return `error: ${displayPath(ctx.root, refFile(test))} holds ${holds}; test "${test}" maps to the same file`;
}

/** Writes the run as its test's reference flow (or to `opts.out`). Exit code. */
function promoteRow(
  ctx: Context,
  index: TraceIndex,
  ws: Workspace,
  row: RunRow,
  opts: { force?: boolean; maxSteps?: number; out?: string },
): number {
  const instances: InstanceRecord[] = ws.config.instances ?? [];
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const s = row.summary;

  // Refusals come from the run row, its summary and the anchored files (one query), before any
  // event is read; the events are then streamed, never held in memory as a whole.
  const reasons: { code: Forced; text: string }[] = [];
  if (row.verdict !== 'pass') reasons.push({ code: 'verdict', text: `verdict ${row.verdict}` });
  if (s.drops > 0) reasons.push({ code: 'drops', text: `drops ${s.drops}` });
  if (s.corrupt > 0) reasons.push({ code: 'corrupt', text: `corrupt ${s.corrupt}` });
  if (row.dirty) reasons.push({ code: 'dirty', text: 'dirty build' });
  const files = index.anchoredFiles(row.run);
  const { sources, problems } = sourcesAtRun(ctx.root, files, row.commits);
  if (problems.length) reasons.push({ code: 'commit', text: `commit (${problems.join('; ')})` });
  if (reasons.length && !opts.force) {
    ctx.io.err(
      `error: refusing to promote ${row.run}: ${reasons.map((r) => r.text).join(', ')} (use --force)`,
    );
    return 1;
  }

  const flowRel = refFile(row.test);
  const target = opts.out !== undefined ? resolvePath(opts.out) : join(ctx.root, flowRel);
  if (opts.out === undefined && existsSync(target) && referenceTest(target) !== row.test) {
    ctx.io.err(collisionError(ctx, row.test, target));
    return 1;
  }

  const { tasks, cutDepth } = summarizeWithBudget(() => index.eventsIter(row.run), {
    instances,
    maxSteps,
  });
  const reference: ReferenceRecord = {
    kind: 'reference',
    test: row.test,
    run: row.run,
    commits: row.commits,
    started: row.started,
    build: s.buildId,
    events: row.events,
    drops: s.drops,
    unresolved: s.unresolved.length,
    maxSteps,
  };
  if (reasons.length) reference.forced = reasons.map((r) => r.code);
  const records: FlowFileRecord[] = toFlowRecords(
    tasks,
    { test: row.test, reference, cutDepth },
    instances,
  );

  // Fingerprints from the run's commit; the working tree only where a forced reason allows it.
  const symbols = new Map<string, SymbolInfo[] | undefined>();
  const symbolsOf = (file: string): SymbolInfo[] | undefined => {
    if (!symbols.has(file)) {
      const at = row.dirty ? undefined : sources.get(file);
      const text = at?.text ?? readWorking(ctx.root, file);
      symbols.set(file, text === undefined ? undefined : ctx.resolver.listSymbols(file, text));
    }
    return symbols.get(file);
  };
  let unstamped = 0;
  for (const r of records) {
    if (r.kind !== 'node' || !r.anchor) continue;
    const node: NodeRecord = r;
    const syms = symbolsOf(node.anchor!.file);
    const m = syms ? ctx.resolver.match(node.anchor!, syms) : undefined;
    if (m?.status !== 'ok') {
      unstamped++;
      continue;
    }
    node.fp = m.symbol.fp;
    const sha = row.dirty ? undefined : sources.get(node.anchor!.file)?.sha;
    if (sha) node.verified = sha;
  }
  if (unstamped) {
    ctx.io.err(
      `warning: ${unstamped} function${unstamped === 1 ? '' : 's'} not found at the run's commit; ` +
        'their nodes are written unstamped',
    );
  }

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, records.map((r) => JSON.stringify(r) + '\n').join(''));
  const steps = records.filter((r) => r.kind === 'step').length;
  const nodes = records.filter((r) => r.kind === 'node').length;
  const shown = opts.out !== undefined ? cwdPath(target) : displayPath(ctx.root, flowRel);
  ctx.io.out(
    `${shown}: ${steps} steps, ${nodes} nodes, ${tasks.length} tasks` +
      (cutDepth !== undefined ? `, cut below depth ${cutDepth}` : ''),
  );
  return 0;
}
