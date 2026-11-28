import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseElf } from './elf.js';
import { buildElf } from './testing/elf-builder.js';

describe('parseElf', () => {
  it('reads functions from a gcc-built object', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fbtrace-elf-'));
    try {
      writeFileSync(
        join(dir, 'a.c'),
        'int g(void){return 1;} static int s(void){return 2;} int main(void){return g()+s();}\n',
      );
      try {
        execFileSync('gcc', ['-O0', '-g0', '-o', join(dir, 'a.out'), join(dir, 'a.c')], {
          stdio: 'pipe',
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('gcc not found');
        throw e;
      }
      const elf = parseElf(readFileSync(join(dir, 'a.out')));
      const g = elf.functionAt(elf.symbolAddr('g')!);
      expect(g?.name).toBe('g');
      expect(g?.isStatic).toBe(false);
      const s = elf.functionAt(elf.symbolAddr('s')! + 1);
      expect(s?.name).toBe('s');
      expect(s?.isStatic).toBe(true);
      expect(s?.fileBase).toBe('a.c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports e_type', () => {
    const elf = (eType?: number) =>
      parseElf(buildElf({ class: 32, machine: 40, eType, symbols: [], sections: [] }));
    expect(elf().type).toBe(2);
    expect(elf(3).type).toBe(3);
  });

  it('masks the Thumb bit on ARM', () => {
    const elf = parseElf(
      buildElf({
        class: 32,
        machine: 40,
        symbols: [{ name: 'f', value: 0x1001, size: 8, type: 'FUNC', bind: 'GLOBAL' }],
        sections: [{ name: '.text', addr: 0x1000, data: new Uint8Array(16), exec: true }],
      }),
    );
    expect(elf.functionAt(0x1000)?.name).toBe('f');
    expect(elf.functionAt(0x1001)?.name).toBe('f');
    expect(elf.functionAt(0x1008)).toBeUndefined();
  });

  for (const cls of [32, 64] as const) {
    it(`reads strings and pointers (ELF${cls})`, () => {
      const data = new Uint8Array(0x20);
      const dv = new DataView(data.buffer);
      if (cls === 32) dv.setUint32(0, 0x2010, true);
      else dv.setBigUint64(0, 0x2010n, true);
      data.set(new TextEncoder().encode('hello\0'), 0x10);
      const elf = parseElf(
        buildElf({
          class: cls,
          machine: 40,
          symbols: [
            { name: 'fbtrace_build_id', value: 0x2010, size: 6, type: 'OBJECT', bind: 'GLOBAL' },
          ],
          sections: [{ name: '.data', addr: 0x2000, data }],
        }),
      );
      expect(elf.addrBytes).toBe(cls === 32 ? 4 : 8);
      expect(elf.readCString(elf.readPointer(0x2000)!)).toBe('hello');
      expect(elf.symbolAddr('fbtrace_build_id')).toBe(0x2010);
      expect(elf.read(0x2000, 0x21)).toBeUndefined();
      expect(elf.read(0x3000, 1)).toBeUndefined();
    });
  }

  it('rejects big-endian', () => {
    const bytes = buildElf({ class: 32, machine: 40, eiData: 2, symbols: [], sections: [] });
    expect(() => parseElf(bytes)).toThrow('big-endian ELF not supported');
  });

  it('rejects non-ELF', () => {
    expect(() => parseElf(Uint8Array.of(1, 2, 3))).toThrow('not an ELF file');
  });
});
