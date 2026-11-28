import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';

const Id = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const RunManifest = z
  .object({
    format: z.literal(1),
    run: z.string().regex(Id),
    test: z.string().min(1),
    verdict: z.enum(['pass', 'fail', 'error', 'unknown']),
    started: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'not an ISO 8601 date'),
    commits: z
      .record(z.string(), z.string().regex(/^[0-9a-f]{7,64}$/, 'use a hex commit SHA (7-64 chars)'))
      .refine((c) => Object.keys(c).length >= 1, 'at least one commit is required'),
    dirty: z.boolean(),
    capture: z.string(),
    elf: z.string(),
    files: z.record(z.string(), z.string().regex(/^sha256:[0-9a-f]{64}$/)),
    report: z.string().optional(),
    network: z.string().optional(),
  })
  .strict();
export type RunManifest = z.infer<typeof RunManifest>;

/** First defined of flag, env, config; relative paths resolve against `root`. */
export function resolveStore(
  root: string,
  opts: { flag?: string; env?: string; config?: string },
): string | undefined {
  const chosen = opts.flag ?? opts.env ?? opts.config;
  return chosen === undefined ? undefined : resolve(root, chosen);
}

/** Absolute paths of `<store>/runs/*` containing run.json, sorted by name. */
export function listRunDirs(store: string): string[] {
  const runs = join(store, 'runs');
  if (!existsSync(runs)) return [];
  return readdirSync(runs, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(runs, e.name, 'run.json')))
    .map((e) => e.name)
    .sort()
    .map((name) => join(runs, name));
}

/** A run's verified manifest, before any other file of the run is read. */
export interface StoredManifest {
  dir: string;
  manifest: RunManifest;
  /** sha256 hex of the run.json bytes */
  manifestHash: string;
}

export interface StoredRun extends StoredManifest {
  capture: Uint8Array;
  elf: Uint8Array;
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

function readBytes(dir: string, rel: string): Uint8Array {
  try {
    return readFileSync(resolve(dir, rel));
  } catch {
    throw new Error(`${rel}: cannot read`);
  }
}

/** Reads run.json only: its hash, shape and directory name. */
export function readManifest(dir: string): StoredManifest {
  const manifestPath = join(dir, 'run.json');
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(manifestPath);
  } catch {
    throw new Error(`${manifestPath}: cannot read`);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    throw new Error(`${manifestPath}: ${(e as Error).message}`);
  }
  const parsed = RunManifest.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`${manifestPath}: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  const manifest = parsed.data;
  const name = basename(resolve(dir));
  if (manifest.run !== name) {
    throw new Error(`run "${manifest.run}" does not match its directory "${name}"`);
  }
  return { dir, manifest, manifestHash: sha256(bytes) };
}

/** Reads and verifies every file a manifest lists (capture, ELF, report, …) against its hash. */
export function readRunFiles(head: StoredManifest): StoredRun {
  const { dir, manifest } = head;
  for (const rel of [manifest.capture, manifest.elf]) {
    if (!(rel in manifest.files)) throw new Error(`${rel}: not listed in files`);
  }
  const content = new Map<string, Uint8Array>();
  for (const [rel, expected] of Object.entries(manifest.files)) {
    const data = readBytes(dir, rel);
    if (`sha256:${sha256(data)}` !== expected) throw new Error(`${rel}: hash mismatch`);
    content.set(rel, data);
  }
  return {
    ...head,
    capture: content.get(manifest.capture)!,
    elf: content.get(manifest.elf)!,
  };
}

/** Reads and verifies a stored run: manifest shape, directory name, and every file hash. */
export function readRun(dir: string): StoredRun {
  return readRunFiles(readManifest(dir));
}
