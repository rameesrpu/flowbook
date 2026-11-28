/** Parser for fbtrace capture format v1 (clib/fbtrace/FORMAT.md): byte streams and ring dumps. */

export type CaptureRecord =
  | {
      kind: 'header';
      version: number;
      addrBytes: number;
      clockHz: number;
      costTicks: number;
      t0: bigint;
      buildId: string;
    }
  | { kind: 'enter' | 'exit'; ctx: number; t: bigint; addr: number }
  | { kind: 'event'; ctx: number; t: bigint; desc: number; args: number[] }
  | { kind: 'mark'; ctx: number; t: bigint; desc: number }
  | { kind: 'ctx'; ctx: number; handle: bigint; name: string }
  | { kind: 'drop'; t: bigint; count: number }
  | { kind: 'hostmark'; hostNs: bigint; text: string };

export interface ParsedCapture {
  records: CaptureRecord[];
  corrupt: number;
  ringDropped?: number;
}

const RING_MAGIC = [0x46, 0x42, 0x54, 0x52];
const RING_HEADER = 32;
const MAX_VARINT_BYTES = 10;

/** Standard COBS decode of one frame (without its 0x00); null when malformed. */
function cobsDecode(src: Uint8Array): Uint8Array | null {
  const out: number[] = [];
  let i = 0;
  while (i < src.length) {
    const code = src[i++]!;
    if (code === 0 || i + code - 1 > src.length) return null;
    for (let k = 1; k < code; k++) out.push(src[i++]!);
    if (code < 0xff && i < src.length) out.push(0);
  }
  return Uint8Array.from(out);
}

class Corrupt extends Error {}

class Reader {
  private pos = 0;
  constructor(private readonly b: Uint8Array) {}
  get byte0(): number {
    return this.b[0]!;
  }
  skip(n: number): void {
    this.pos += n;
  }
  big(): bigint {
    let v = 0n;
    for (let i = 0; i < MAX_VARINT_BYTES; i++) {
      if (this.pos >= this.b.length) throw new Corrupt();
      const byte = this.b[this.pos++]!;
      v |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if ((byte & 0x80) === 0) return v;
    }
    throw new Corrupt();
  }
  num(): number {
    const v = this.big();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Corrupt();
    return Number(v);
  }
  str(): string {
    const n = this.num();
    if (this.pos + n > this.b.length) throw new Corrupt();
    const s = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
  done(): void {
    if (this.pos !== this.b.length) throw new Corrupt();
  }
}

function decodePayload(p: Uint8Array): CaptureRecord {
  const r = new Reader(p);
  const b0 = r.byte0;
  const kind = b0 & 0x0f;
  const nargs = (b0 >> 4) & 7;
  if (b0 & 0x80 || (kind !== 4 && nargs !== 0)) throw new Corrupt();
  r.skip(1);
  let rec: CaptureRecord;
  switch (kind) {
    case 1:
      rec = {
        kind: 'header',
        version: r.num(),
        addrBytes: r.num(),
        clockHz: r.num(),
        costTicks: r.num(),
        t0: r.big(),
        buildId: r.str(),
      };
      break;
    case 2:
    case 3:
      rec = { kind: kind === 2 ? 'enter' : 'exit', ctx: r.num(), t: r.big(), addr: r.num() };
      break;
    case 4: {
      if (nargs > 4) throw new Corrupt();
      const ctx = r.num();
      const t = r.big();
      const desc = r.num();
      const args: number[] = [];
      for (let i = 0; i < nargs; i++) args.push(r.num());
      rec = { kind: 'event', ctx, t, desc, args };
      break;
    }
    case 5:
      rec = { kind: 'mark', ctx: r.num(), t: r.big(), desc: r.num() };
      break;
    case 6:
      rec = { kind: 'ctx', ctx: r.num(), handle: r.big(), name: r.str() };
      break;
    case 7:
      rec = { kind: 'drop', t: r.big(), count: r.num() };
      break;
    case 8:
      rec = { kind: 'hostmark', hostNs: r.big(), text: r.str() };
      break;
    default:
      throw new Corrupt();
  }
  r.done();
  return rec;
}

function parseStream(bytes: Uint8Array, out: ParsedCapture): void {
  let start = 0;
  for (let i = 0; i <= bytes.length; i++) {
    if (i === bytes.length) {
      if (i > start) out.corrupt++; // trailing bytes without a delimiter
      break;
    }
    if (bytes[i] !== 0) continue;
    if (i > start) {
      const payload = cobsDecode(bytes.subarray(start, i));
      try {
        if (!payload || payload.length === 0) throw new Corrupt();
        out.records.push(decodePayload(payload));
      } catch (e) {
        if (!(e instanceof Corrupt)) throw e;
        out.corrupt++;
      }
    }
    start = i + 1;
  }
}

function isPow2(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

/** Parse capture bytes (a stream, or a ring dump recognised by its magic). Never throws. */
export function parseCapture(bytes: Uint8Array): ParsedCapture {
  const out: ParsedCapture = { records: [], corrupt: 0 };
  const isRing = bytes.length >= 4 && RING_MAGIC.every((m, i) => bytes[i] === m);
  if (!isRing) {
    parseStream(bytes, out);
    return out;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < RING_HEADER) return { records: [], corrupt: 1 };
  const version = dv.getUint32(4, true);
  const size = dv.getUint32(8, true);
  const head = dv.getUint32(12, true);
  const tail = dv.getUint32(16, true);
  if (version !== 1 || !isPow2(size) || RING_HEADER + size > bytes.length) {
    return { records: [], corrupt: 1 };
  }
  out.ringDropped = dv.getUint32(20, true);
  const at = (n: number): number => bytes[RING_HEADER + (n % size)]!;
  const used = (head - tail) >>> 0;
  const overrun = used > size;
  const len = overrun ? size : used;
  const first = (head - len) >>> 0;
  const stream = new Uint8Array(len);
  for (let k = 0; k < len; k++) stream[k] = at((first + k) >>> 0);
  if (overrun) {
    out.corrupt++;
    const z = stream.indexOf(0);
    if (z < 0) return out;
    parseStream(stream.subarray(z + 1), out);
  } else {
    parseStream(stream, out);
  }
  return out;
}
