/** Test helper: writes minimal little-endian ELF files with symbols and data sections. */

export interface BuilderSymbol {
  name: string;
  value: number;
  size: number;
  type: 'FUNC' | 'OBJECT' | 'FILE';
  bind: 'LOCAL' | 'GLOBAL';
}

export interface BuilderSection {
  name: string;
  addr: number;
  data: Uint8Array;
  exec?: boolean;
}

export interface BuildElfOptions {
  class: 32 | 64;
  machine: number;
  /** EI_DATA override (default 1 = little-endian). */
  eiData?: number;
  /** e_type (default 2 = ET_EXEC). */
  eType?: number;
  symbols: BuilderSymbol[];
  sections: BuilderSection[];
}

const TYPES = { OBJECT: 1, FUNC: 2, FILE: 4 } as const;

export function buildElf(opts: BuildElfOptions): Uint8Array {
  const is64 = opts.class === 64;
  const ehSize = is64 ? 64 : 52;
  const shSize = is64 ? 64 : 40;
  const symSize = is64 ? 24 : 16;
  const enc = new TextEncoder();

  const strtab: number[] = [0];
  const addStr = (tab: number[], s: string): number => {
    const off = tab.length;
    tab.push(...enc.encode(s), 0);
    return off;
  };

  // Locals first (required by sh_info); keep the given order within each group.
  const syms = [
    ...opts.symbols.filter((s) => s.bind === 'LOCAL'),
    ...opts.symbols.filter((s) => s.bind !== 'LOCAL'),
  ];
  const nLocal = 1 + opts.symbols.filter((s) => s.bind === 'LOCAL').length;

  const symtab = new Uint8Array(symSize * (syms.length + 1));
  const sdv = new DataView(symtab.buffer);
  syms.forEach((s, i) => {
    const o = (i + 1) * symSize;
    const nameOff = addStr(strtab, s.name);
    const info = ((s.bind === 'LOCAL' ? 0 : 1) << 4) | TYPES[s.type];
    let shndx = 0xfff1;
    if (s.type !== 'FILE') {
      const k = opts.sections.findIndex(
        (sec) => s.value >= sec.addr && s.value < sec.addr + Math.max(sec.data.length, 1),
      );
      if (k >= 0) shndx = k + 1;
    }
    sdv.setUint32(o, nameOff, true);
    if (is64) {
      symtab[o + 4] = info;
      sdv.setUint16(o + 6, shndx, true);
      sdv.setBigUint64(o + 8, BigInt(s.value), true);
      sdv.setBigUint64(o + 16, BigInt(s.size), true);
    } else {
      sdv.setUint32(o + 4, s.value, true);
      sdv.setUint32(o + 8, s.size, true);
      symtab[o + 12] = info;
      sdv.setUint16(o + 14, shndx, true);
    }
  });

  // Section list: null, user sections, .symtab, .strtab, .shstrtab.
  const shstr: number[] = [0];
  interface Sh {
    nameOff: number;
    type: number;
    flags: number;
    addr: number;
    data: Uint8Array;
    link: number;
    info: number;
    align: number;
    entsize: number;
  }
  const shs: Sh[] = [
    {
      nameOff: 0,
      type: 0,
      flags: 0,
      addr: 0,
      data: new Uint8Array(0),
      link: 0,
      info: 0,
      align: 0,
      entsize: 0,
    },
  ];
  for (const s of opts.sections) {
    shs.push({
      nameOff: addStr(shstr, s.name),
      type: 1,
      flags: 2 | (s.exec ? 4 : 1),
      addr: s.addr,
      data: s.data,
      link: 0,
      info: 0,
      align: 1,
      entsize: 0,
    });
  }
  const symtabIdx = shs.length;
  shs.push({
    nameOff: addStr(shstr, '.symtab'),
    type: 2,
    flags: 0,
    addr: 0,
    data: symtab,
    link: symtabIdx + 1,
    info: nLocal,
    align: 8,
    entsize: symSize,
  });
  shs.push({
    nameOff: addStr(shstr, '.strtab'),
    type: 3,
    flags: 0,
    addr: 0,
    data: Uint8Array.from(strtab),
    link: 0,
    info: 0,
    align: 1,
    entsize: 0,
  });
  const shstrIdx = shs.length;
  const shstrName = addStr(shstr, '.shstrtab');
  shs.push({
    nameOff: shstrName,
    type: 3,
    flags: 0,
    addr: 0,
    data: Uint8Array.from(shstr),
    link: 0,
    info: 0,
    align: 1,
    entsize: 0,
  });

  // Lay out section data after the ELF header, 8-byte aligned.
  let off = ehSize;
  const offsets = shs.map((s) => {
    if (s.type === 0) return 0;
    off = (off + 7) & ~7;
    const o = off;
    off += s.data.length;
    return o;
  });
  const shoff = (off + 7) & ~7;
  const out = new Uint8Array(shoff + shs.length * shSize);
  const dv = new DataView(out.buffer);

  out.set([0x7f, 0x45, 0x4c, 0x46, is64 ? 2 : 1, opts.eiData ?? 1, 1], 0);
  dv.setUint16(16, opts.eType ?? 2, true); // ET_EXEC by default
  dv.setUint16(18, opts.machine, true);
  dv.setUint32(20, 1, true);
  if (is64) {
    dv.setBigUint64(40, BigInt(shoff), true);
    dv.setUint16(52, ehSize, true);
    dv.setUint16(58, shSize, true);
    dv.setUint16(60, shs.length, true);
    dv.setUint16(62, shstrIdx, true);
  } else {
    dv.setUint32(32, shoff, true);
    dv.setUint16(40, ehSize, true);
    dv.setUint16(46, shSize, true);
    dv.setUint16(48, shs.length, true);
    dv.setUint16(50, shstrIdx, true);
  }

  shs.forEach((s, i) => {
    out.set(s.data, offsets[i] ?? 0);
    const o = shoff + i * shSize;
    dv.setUint32(o, s.nameOff, true);
    dv.setUint32(o + 4, s.type, true);
    if (is64) {
      dv.setBigUint64(o + 8, BigInt(s.flags), true);
      dv.setBigUint64(o + 16, BigInt(s.addr), true);
      dv.setBigUint64(o + 24, BigInt(offsets[i] ?? 0), true);
      dv.setBigUint64(o + 32, BigInt(s.data.length), true);
      dv.setUint32(o + 40, s.link, true);
      dv.setUint32(o + 44, s.info, true);
      dv.setBigUint64(o + 48, BigInt(s.align), true);
      dv.setBigUint64(o + 56, BigInt(s.entsize), true);
    } else {
      dv.setUint32(o + 8, s.flags, true);
      dv.setUint32(o + 12, s.addr, true);
      dv.setUint32(o + 16, offsets[i] ?? 0, true);
      dv.setUint32(o + 20, s.data.length, true);
      dv.setUint32(o + 24, s.link, true);
      dv.setUint32(o + 28, s.info, true);
      dv.setUint32(o + 32, s.align, true);
      dv.setUint32(o + 36, s.entsize, true);
    }
  });
  return out;
}
