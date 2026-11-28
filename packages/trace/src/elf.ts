/** Minimal little-endian ELF32/ELF64 reader: function symbols and allocated section bytes. */

export interface ElfFunction {
  name: string;
  addr: number;
  size: number;
  isStatic: boolean;
  fileBase?: string;
}

export interface Elf {
  addrBytes: 4 | 8;
  machine: number;
  /** e_type: 2 = ET_EXEC, 3 = ET_DYN (PIE; recorded addresses will not match). */
  type: number;
  /** Function containing addr (Thumb bit masked when machine === 40), or undefined. */
  functionAt(addr: number): ElfFunction | undefined;
  /** Bytes at a virtual address from the section containing it, or undefined. */
  read(addr: number, length: number): Uint8Array | undefined;
  readCString(addr: number, max?: number): string | undefined;
  readPointer(addr: number): number | undefined;
  /** Value of a symbol by name (first match), or undefined. */
  symbolAddr(name: string): number | undefined;
}

const EM_ARM = 40;
const SHT_SYMTAB = 2;
const SHT_NOBITS = 8;
const SHF_ALLOC = 2;
const STT_FUNC = 2;
const STT_FILE = 4;
const STB_LOCAL = 0;

interface Section {
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
}

function toNumber(v: bigint): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('error: address out of range');
  return Number(v);
}

function cstr(bytes: Uint8Array, off: number): string {
  let end = off;
  while (end < bytes.length && bytes[end] !== 0) end++;
  return new TextDecoder().decode(bytes.subarray(off, end));
}

function basename(name: string): string {
  const i = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  return i < 0 ? name : name.slice(i + 1);
}

export function parseElf(bytes: Uint8Array): Elf {
  if (
    bytes.length < 16 ||
    bytes[0] !== 0x7f ||
    bytes[1] !== 0x45 ||
    bytes[2] !== 0x4c ||
    bytes[3] !== 0x46
  ) {
    throw new Error('error: not an ELF file');
  }
  const cls = bytes[4];
  if (cls !== 1 && cls !== 2) throw new Error('error: not an ELF file');
  if (bytes[5] === 2) throw new Error('error: big-endian ELF not supported');
  if (bytes[5] !== 1) throw new Error('error: not an ELF file');
  const is64 = cls === 2;
  const addrBytes: 4 | 8 = is64 ? 8 : 4;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (off: number): number =>
    toNumber(is64 ? dv.getBigUint64(off, true) : BigInt(dv.getUint32(off, true)));

  if (bytes.length < (is64 ? 64 : 52)) throw new Error('error: not an ELF file');
  const type = dv.getUint16(16, true);
  const machine = dv.getUint16(18, true);
  const shoff = word(is64 ? 40 : 32);
  const shentsize = dv.getUint16(is64 ? 58 : 46, true);
  const shnum = dv.getUint16(is64 ? 60 : 48, true);

  const sections: Section[] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    if (o + shentsize > bytes.length) break;
    sections.push(
      is64
        ? {
            type: dv.getUint32(o + 4, true),
            flags: word(o + 8),
            addr: word(o + 16),
            offset: word(o + 24),
            size: word(o + 32),
            link: dv.getUint32(o + 40, true),
          }
        : {
            type: dv.getUint32(o + 4, true),
            flags: dv.getUint32(o + 8, true),
            addr: dv.getUint32(o + 12, true),
            offset: dv.getUint32(o + 16, true),
            size: dv.getUint32(o + 20, true),
            link: dv.getUint32(o + 24, true),
          },
    );
  }

  const symtab = sections.find((s) => s.type === SHT_SYMTAB);
  const strtab = symtab ? sections[symtab.link] : undefined;
  if (!symtab || !strtab) throw new Error('error: ELF has no symbol table');
  const strBytes = bytes.subarray(strtab.offset, strtab.offset + strtab.size);

  const functions: ElfFunction[] = [];
  const byName = new Map<string, number>();
  const entSize = is64 ? 24 : 16;
  const mask = machine === EM_ARM;
  let currentFile: string | undefined;
  for (let o = symtab.offset; o + entSize <= symtab.offset + symtab.size; o += entSize) {
    const nameOff = dv.getUint32(o, true);
    const info = (is64 ? bytes[o + 4] : bytes[o + 12]) ?? 0;
    const value = is64 ? word(o + 8) : dv.getUint32(o + 4, true);
    const size = is64 ? word(o + 16) : dv.getUint32(o + 8, true);
    const type = info & 0xf;
    const bind = info >> 4;
    const name = cstr(strBytes, nameOff);
    if (type === STT_FILE) {
      currentFile = name ? basename(name) : undefined;
      continue;
    }
    if (name && !byName.has(name)) byName.set(name, value);
    if (type !== STT_FUNC || !name) continue;
    const addr = mask ? value - (value % 2) : value;
    const fn: ElfFunction = { name, addr, size, isStatic: bind === STB_LOCAL };
    if (bind === STB_LOCAL && currentFile) fn.fileBase = currentFile;
    functions.push(fn);
  }
  // Same address: prefer entries with a size.
  functions.sort((a, b) => a.addr - b.addr || b.size - a.size);

  const sectionAt = (addr: number): Section | undefined =>
    sections.find(
      (s) =>
        (s.flags & SHF_ALLOC) !== 0 &&
        s.type !== SHT_NOBITS &&
        s.type !== 0 &&
        addr >= s.addr &&
        addr < s.addr + s.size,
    );

  const read = (addr: number, length: number): Uint8Array | undefined => {
    if (length < 0) return undefined;
    const s = sectionAt(addr);
    if (!s || addr + length > s.addr + s.size) return undefined;
    const start = s.offset + (addr - s.addr);
    if (start + length > bytes.length) return undefined;
    return bytes.subarray(start, start + length);
  };

  return {
    addrBytes,
    machine,
    type,
    functionAt(query) {
      const q = mask ? query - (query % 2) : query;
      let lo = 0;
      let hi = functions.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (functions[mid]!.addr <= q) {
          idx = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      for (let i = idx, steps = 0; i >= 0 && steps < 16; i--, steps++) {
        const f = functions[i];
        if (f && (f.size > 0 ? q < f.addr + f.size : q === f.addr)) return f;
      }
      return undefined;
    },
    read,
    readCString(addr, max = 256) {
      const s = sectionAt(addr);
      if (!s) return undefined;
      const avail = Math.min(max, s.addr + s.size - addr);
      const chunk = read(addr, avail);
      if (!chunk) return undefined;
      const end = chunk.indexOf(0);
      if (end < 0) return undefined;
      return new TextDecoder().decode(chunk.subarray(0, end));
    },
    readPointer(addr) {
      const b = read(addr, addrBytes);
      if (!b) return undefined;
      const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return addrBytes === 4 ? v.getUint32(0, true) : toNumber(v.getBigUint64(0, true));
    },
    symbolAddr(name) {
      return byName.get(name);
    },
  };
}
