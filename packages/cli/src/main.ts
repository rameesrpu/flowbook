import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findRoot, Resolver } from '@flowbook/resolver';
import {
  check,
  errorLine,
  resolve,
  sites,
  stale,
  stamp,
  states,
  traceDecode,
  type Context,
} from './commands.js';
import { consoleIo } from './io.js';
import { traceImport, tracePromote, traceRuns, traceShow } from './trace-commands.js';

const HELP = `flowbook — validate and maintain .flowbook flow diagrams

Usage:
  flowbook check [--strict] [--json]     validate schema, references and code anchors
  flowbook resolve <file> [symbol] [--sig "(int)"]
                                         list definitions in a file, or resolve one to an anchor
  flowbook stamp <flow-id...> | --all    record current fingerprints and HEAD commit
  flowbook stale [--json]                list nodes whose code changed or disappeared
  flowbook sites [--rule <id>] [--unpaired] [--json]
                                         list connection sites and what they pair to
  flowbook states [--machine <id>] [--unknown] [--json]
                                         list state transitions with source state and triggers
  flowbook trace decode <capture> --elf <file> [--out <events.jsonl>] [--json] [--strict]
                                         decode an fbtrace capture into anchored events
  flowbook trace import [<run-dir>...] [--rebuild] [--promote]
                                         decode runs from the capture store into the index
  flowbook trace runs [--test <t>] [--json]
                                         list imported runs (* = current reference)
  flowbook trace show <run> [--ctx <name>] [--depth <n>] [--json]
                                         a run summarized per task, repeats folded
  flowbook trace promote <run> [--force] [--max-steps <n>] [--out <file>]
                                         write the run as its test's reference flow
    --store <dir>  capture store (default: $FLOWBOOK_STORE, then the config's store record)

Options:
  --root <dir>   repository root (default: nearest parent containing .flowbook/)
  --strict       check: treat stale nodes as errors (for CI); trace decode: exit 1 on
                 unresolved or ambiguous functions, drops, corrupt frames or a PIE ELF
  --elf <file>   firmware ELF the capture was recorded from (trace decode)
  --out <file>   write decoded events as JSONL (trace decode), or the flow (trace promote)
  --compile-commands <file>
                 compile_commands.json (default: <root>/ or <root>/build/)
  -h, --help     show this help`;

/**
 * Drops Node's "SQLite is an experimental feature" warning (the index uses node:sqlite); every
 * other warning passes through. Installed before anything loads SQLite.
 */
function quietSqliteWarning(): void {
  const emit = process.emitWarning.bind(process) as (...args: unknown[]) => void;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const opt = rest[0];
    const type =
      typeof warning !== 'string'
        ? warning.name
        : typeof opt === 'string'
          ? opt
          : (opt as { type?: string } | undefined)?.type;
    const message = typeof warning === 'string' ? warning : warning.message;
    if (type === 'ExperimentalWarning' && message.includes('SQLite')) return;
    emit(warning, ...rest);
  }) as typeof process.emitWarning;
}

/** A non-negative (or positive) integer option, or an error line. */
function intOption(
  name: string,
  value: string | undefined,
  min: number,
): number | string | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : `error: --${name} must be an integer ≥ ${min}`;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      sig: { type: 'string' },
      strict: { type: 'boolean' },
      json: { type: 'boolean' },
      all: { type: 'boolean' },
      rule: { type: 'string' },
      unpaired: { type: 'boolean' },
      machine: { type: 'string' },
      elf: { type: 'string' },
      out: { type: 'string' },
      'compile-commands': { type: 'string' },
      unknown: { type: 'boolean' },
      store: { type: 'string' },
      rebuild: { type: 'boolean' },
      promote: { type: 'boolean' },
      force: { type: 'boolean' },
      'max-steps': { type: 'string' },
      ctx: { type: 'string' },
      depth: { type: 'string' },
      test: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    consoleIo.out(HELP);
    return command || values.help ? 0 : 1;
  }
  // `resolve` is used before any flow exists, so it falls back to the current directory.
  // It looks next to the file too, then treats the current directory as the repo root.
  const root =
    values.root ??
    findRoot(process.cwd()) ??
    (command === 'resolve' && args[0]
      ? (findRoot(dirname(resolvePath(args[0]))) ?? process.cwd())
      : undefined);
  if (!root) {
    consoleIo.err(
      'error: no .flowbook/ directory found here or in any parent; create .flowbook/flows/',
    );
    return 1;
  }
  const resolver = await Resolver.create({ wasmDir: dirname(fileURLToPath(import.meta.url)) });
  const ctx = { root, resolver, io: consoleIo };
  switch (command) {
    case 'check':
      return check(ctx, values);
    case 'resolve':
      if (!args[0]) break;
      return resolve(ctx, args[0], args[1], values.sig);
    case 'stamp':
      return stamp(ctx, args, values.all);
    case 'sites':
      return sites(ctx, values);
    case 'states':
      return states(ctx, values);
    case 'trace':
      return trace(ctx, args, values);
    case 'stale':
      return stale(ctx, values);
  }
  consoleIo.err(HELP);
  return 1;
}

type Values = Record<string, string | boolean | undefined>;

function trace(ctx: Context, args: string[], values: Values): number {
  const str = (k: string) => values[k] as string | undefined;
  const bool = (k: string) => values[k] as boolean | undefined;
  const [sub, ...rest] = args;
  const store = str('store');
  switch (sub) {
    case 'decode':
      if (!rest[0]) break;
      return traceDecode(ctx, rest[0], {
        elf: str('elf'),
        out: str('out'),
        json: bool('json'),
        strict: bool('strict'),
        compileCommands: str('compile-commands'),
      });
    case 'import':
      return traceImport(ctx, rest, {
        store,
        rebuild: bool('rebuild'),
        promote: bool('promote'),
        compileCommands: str('compile-commands'),
      });
    case 'runs':
      return traceRuns(ctx, { store, test: str('test'), json: bool('json') });
    case 'show': {
      if (!rest[0]) break;
      const depth = intOption('depth', str('depth'), 0);
      if (typeof depth === 'string') return fail(depth);
      return traceShow(ctx, rest[0], { store, ctx: str('ctx'), depth, json: bool('json') });
    }
    case 'promote': {
      if (!rest[0]) break;
      const maxSteps = intOption('max-steps', str('max-steps'), 1);
      if (typeof maxSteps === 'string') return fail(maxSteps);
      return tracePromote(ctx, rest[0], { store, force: bool('force'), maxSteps, out: str('out') });
    }
  }
  return fail(HELP);
}

function fail(line: string): number {
  consoleIo.err(line);
  return 1;
}

quietSqliteWarning();
main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    consoleIo.err(errorLine(e));
    process.exit(2);
  },
);
