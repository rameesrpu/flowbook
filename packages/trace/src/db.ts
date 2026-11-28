import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { DecodeSummary, TraceEvent } from './decode.js';
import type { RunManifest } from './store.js';

export const INDEX_SCHEMA_VERSION = 1;

export interface RunRow {
  run: string;
  test: string;
  verdict: string;
  started: string;
  commits: Record<string, string>;
  dirty: boolean;
  buildId: string;
  manifestHash: string;
  dir: string;
  importedAt: string;
  events: number;
  summary: DecodeSummary;
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE runs (
  run TEXT PRIMARY KEY, test TEXT NOT NULL, verdict TEXT NOT NULL, started TEXT NOT NULL,
  commits TEXT NOT NULL, dirty INTEGER NOT NULL, build_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL, dir TEXT NOT NULL, imported_at TEXT NOT NULL,
  events INTEGER NOT NULL, summary TEXT NOT NULL
);
CREATE TABLE functions (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, file TEXT NOT NULL, symbol TEXT NOT NULL,
  UNIQUE (name, file, symbol)
);
CREATE TABLE events (
  run TEXT NOT NULL, seq INTEGER NOT NULL, ctx TEXT, kind TEXT NOT NULL, us REAL, depth INTEGER,
  fn_id INTEGER, event TEXT, args TEXT, instance INTEGER, count INTEGER, host_ns TEXT, text TEXT
);
CREATE INDEX events_run_seq ON events (run, seq);
CREATE INDEX events_run_ctx_seq ON events (run, ctx, seq);
`;

type Row = Record<string, unknown>;

export class TraceIndex {
  private constructor(private readonly db: DatabaseSync) {}

  static open(root: string, opts: { rebuild?: boolean } = {}): TraceIndex {
    const { DatabaseSync: Db } = process.getBuiltinModule(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const dir = join(root, '.flowbook', 'cache');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.gitignore'), '*\n');
    const path = join(dir, 'index.sqlite');
    const remove = (): void => {
      for (const s of ['', '-wal', '-shm']) rmSync(path + s, { force: true });
    };
    if (opts.rebuild) remove();
    let db = new Db(path);
    if (!TraceIndex.versionOk(db)) {
      db.close();
      remove();
      db = new Db(path);
    }
    db.exec('PRAGMA journal_mode = WAL');
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get();
    if (!has) {
      db.exec(SCHEMA);
      db.prepare("INSERT INTO meta VALUES ('schema_version', ?)").run(String(INDEX_SCHEMA_VERSION));
    }
    return new TraceIndex(db);
  }

  private static versionOk(db: DatabaseSync): boolean {
    try {
      const r = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as
        Row | undefined;
      return r?.value === String(INDEX_SCHEMA_VERSION);
    } catch {
      // no meta table: a fresh file is fine, anything else non-empty is not ours
      const n = db.prepare('SELECT count(*) AS n FROM sqlite_master').get() as Row;
      return n.n === 0;
    }
  }

  manifestHash(run: string): string | undefined {
    const r = this.db.prepare('SELECT manifest_hash FROM runs WHERE run = ?').get(run) as
      Row | undefined;
    return r?.manifest_hash as string | undefined;
  }

  importRun(
    m: RunManifest,
    manifestHash: string,
    dir: string,
    summary: DecodeSummary,
    events: TraceEvent[],
  ): void {
    const db = this.db;
    const fnIds = new Map<string, number>();
    const getFn = db.prepare('SELECT id FROM functions WHERE name = ? AND file = ? AND symbol = ?');
    const insFn = db.prepare('INSERT INTO functions (name, file, symbol) VALUES (?, ?, ?)');
    const fnId = (e: TraceEvent): number | null => {
      if (e.fn === undefined) return null;
      const file = e.anchor?.file ?? '';
      const symbol = e.anchor?.symbol ?? '';
      const key = `${e.fn}\0${file}\0${symbol}`;
      let id = fnIds.get(key);
      if (id === undefined) {
        const found = getFn.get(e.fn, file, symbol) as Row | undefined;
        id =
          found !== undefined
            ? Number(found.id)
            : Number(insFn.run(e.fn, file, symbol).lastInsertRowid);
        fnIds.set(key, id);
      }
      return id;
    };
    const insEv = db.prepare(
      'INSERT INTO events (run, seq, ctx, kind, us, depth, fn_id, event, args, instance, count, host_ns, text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM events WHERE run = ?').run(m.run);
      db.prepare('DELETE FROM runs WHERE run = ?').run(m.run);
      db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
        m.run,
        m.test,
        m.verdict,
        m.started,
        JSON.stringify(m.commits),
        m.dirty ? 1 : 0,
        summary.buildId,
        manifestHash,
        dir,
        new Date().toISOString(),
        events.length,
        JSON.stringify(summary),
      );
      events.forEach((e, i) => {
        insEv.run(
          m.run,
          i,
          e.ctx ?? null,
          e.kind,
          e.us ?? null,
          e.depth ?? null,
          fnId(e),
          e.event ?? null,
          e.args === undefined ? null : JSON.stringify(e.args),
          e.instance ?? null,
          e.count ?? null,
          e.hostNs ?? null,
          e.text ?? null,
        );
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  private static toRun(r: Row): RunRow {
    return {
      run: r.run as string,
      test: r.test as string,
      verdict: r.verdict as string,
      started: r.started as string,
      commits: JSON.parse(r.commits as string) as Record<string, string>,
      dirty: r.dirty === 1,
      buildId: r.build_id as string,
      manifestHash: r.manifest_hash as string,
      dir: r.dir as string,
      importedAt: r.imported_at as string,
      events: Number(r.events),
      summary: JSON.parse(r.summary as string) as DecodeSummary,
    };
  }

  runs(filter: { test?: string } = {}): RunRow[] {
    const stmt: StatementSync =
      filter.test === undefined
        ? this.db.prepare('SELECT * FROM runs ORDER BY started, run')
        : this.db.prepare('SELECT * FROM runs WHERE test = ? ORDER BY started, run');
    const rows = (filter.test === undefined ? stmt.all() : stmt.all(filter.test)) as Row[];
    return rows.map(TraceIndex.toRun);
  }

  run(id: string): RunRow | undefined {
    const r = this.db.prepare('SELECT * FROM runs WHERE run = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : TraceIndex.toRun(r);
  }

  /** All events of a run, in order. Materializes the run: use `eventsIter` for big runs. */
  events(run: string): TraceEvent[] {
    return [...this.eventsIter(run)];
  }

  /** Sorted source files of the anchored functions a run's events refer to (one SQL query). */
  anchoredFiles(run: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT f.file AS file FROM events e JOIN functions f ON f.id = e.fn_id WHERE e.run = ? AND f.file != '' ORDER BY f.file",
      )
      .all(run) as Row[];
    return rows.map((r) => r.file as string);
  }

  /** Streams the events of a run, in order, one row at a time. */
  *eventsIter(run: string): IterableIterator<TraceEvent> {
    const rows = this.db
      .prepare(
        'SELECT e.*, f.name AS fn_name, f.file AS fn_file, f.symbol AS fn_symbol FROM events e LEFT JOIN functions f ON f.id = e.fn_id WHERE e.run = ? ORDER BY e.seq',
      )
      .iterate(run) as IterableIterator<Row>;
    for (const r of rows) yield TraceIndex.toEvent(r);
  }

  private static toEvent(r: Row): TraceEvent {
    const e: TraceEvent = { kind: r.kind as TraceEvent['kind'] };
    if (r.us !== null) e.us = r.us as number;
    if (r.ctx !== null) e.ctx = r.ctx as string;
    if (r.depth !== null) e.depth = Number(r.depth);
    if (r.fn_name !== null) e.fn = r.fn_name as string;
    if (r.fn_file) e.anchor = { file: r.fn_file as string, symbol: r.fn_symbol as string };
    if (r.event !== null) e.event = r.event as string;
    if (r.args !== null) e.args = JSON.parse(r.args as string) as Record<string, number>;
    if (r.instance !== null) e.instance = Number(r.instance);
    if (r.count !== null) e.count = Number(r.count);
    if (r.host_ns !== null) e.hostNs = r.host_ns as string;
    if (r.text !== null) e.text = r.text as string;
    return e;
  }

  close(): void {
    this.db.close();
  }
}
