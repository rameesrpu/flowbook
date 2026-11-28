import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Resolver } from '@flowbook/resolver';
import type { ElfFunction } from './elf.js';

export interface FnAnchor {
  file: string;
  symbol: string;
}

export type AnchorResult =
  | { status: 'ok'; anchor: FnAnchor }
  | { status: 'ambiguous'; files: string[] }
  | { status: 'missing' };

interface Definition {
  file: string;
  symbol: string;
  isStatic: boolean;
}

const baseName = (p: string): string =>
  p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/**
 * Index of compiled sources: name → definitions, built once on the first lookup. `files` are
 * root-relative; unreadable files are skipped. Only function definitions count.
 */
export function functionAnchors(
  resolver: Resolver,
  root: string,
  files: string[],
): (fn: ElfFunction) => AnchorResult {
  let index: Map<string, Definition[]> | undefined;
  const build = (): Map<string, Definition[]> => {
    const map = new Map<string, Definition[]>();
    for (const file of files) {
      let text: string;
      try {
        text = readFileSync(join(root, file), 'utf8');
      } catch {
        continue;
      }
      for (const s of resolver.listSymbols(file, text)) {
        if (s.kind !== 'function') continue;
        const list = map.get(s.symbol) ?? [];
        if (!list.some((d) => d.file === file)) {
          list.push({ file, symbol: s.symbol, isStatic: s.isStatic });
        }
        map.set(s.symbol, list);
      }
    }
    return map;
  };

  return (fn) => {
    index ??= build();
    let cands = index.get(fn.name) ?? [];
    if (fn.fileBase) cands = cands.filter((d) => baseName(d.file) === fn.fileBase);
    if (fn.isStatic) cands = cands.filter((d) => d.isStatic);
    else {
      // A real ELF global (no fileBase) must have a global definition: never guess a static.
      // With a fileBase (descriptor pseudo-functions from __FILE__) statics in that file count.
      const globals = cands.filter((d) => !d.isStatic);
      if (globals.length > 0 || !fn.fileBase) cands = globals;
    }
    if (cands.length === 0) return { status: 'missing' };
    if (cands.length === 1) {
      const d = cands[0]!;
      return { status: 'ok', anchor: { file: d.file, symbol: d.symbol } };
    }
    return { status: 'ambiguous', files: cands.map((d) => d.file).sort() };
  };
}

/**
 * Root-relative compiled files from compile_commands.json (default `<root>/compile_commands.json`),
 * sorted and unique; entries outside root are dropped. Undefined when the file is absent.
 */
export function compiledFiles(root: string, compileCommandsPath?: string): string[] | undefined {
  const path = compileCommandsPath ?? join(root, 'compile_commands.json');
  if (!existsSync(path)) return undefined;
  const entries: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(entries)) throw new Error(`${path}: expected a JSON array`);
  const absRoot = resolve(root);
  const out = new Set<string>();
  for (const e of entries as { file?: unknown; directory?: unknown }[]) {
    if (typeof e?.file !== 'string') continue;
    const dir = typeof e.directory === 'string' ? e.directory : absRoot;
    const rel = relative(absRoot, resolve(dir, e.file));
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) continue;
    out.add(rel.split(sep).join('/'));
  }
  return [...out].sort();
}
