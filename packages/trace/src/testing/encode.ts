/** Test-only encoder for capture format v1 (independent of capture.ts). */

export function cobs(payload: Uint8Array): number[] {
  const out: number[] = [0];
  let codeIdx = 0;
  let code = 1;
  for (const b of payload) {
    if (b === 0) {
      out[codeIdx] = code;
      codeIdx = out.length;
      out.push(0);
      code = 1;
    } else {
      out.push(b);
      code++;
      if (code === 0xff) {
        out[codeIdx] = code;
        codeIdx = out.length;
        out.push(0);
        code = 1;
      }
    }
  }
  out[codeIdx] = code;
  return out;
}

export function varint(v: bigint | number): number[] {
  let n = BigInt(v);
  const out: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    out.push(b);
  } while (n > 0n);
  return out;
}

function str(s: string): number[] {
  const b = [...new TextEncoder().encode(s)];
  return [...varint(b.length), ...b];
}

/** COBS-encode a raw payload and append the 0x00 delimiter. */
export function frame(payload: number[]): number[] {
  return [...cobs(Uint8Array.from(payload)), 0];
}

export const encHeader = (
  version: number,
  addrBytes: number,
  clockHz: number,
  costTicks: number,
  t0: bigint,
  buildId: string,
): number[] =>
  frame([
    1,
    ...varint(version),
    ...varint(addrBytes),
    ...varint(clockHz),
    ...varint(costTicks),
    ...varint(t0),
    ...str(buildId),
  ]);
export const encEnter = (ctx: number, t: bigint, addr: number): number[] =>
  frame([2, ...varint(ctx), ...varint(t), ...varint(addr)]);
export const encExit = (ctx: number, t: bigint, addr: number): number[] =>
  frame([3, ...varint(ctx), ...varint(t), ...varint(addr)]);
export const encEvent = (ctx: number, t: bigint, desc: number, args: number[]): number[] =>
  frame([
    4 | (args.length << 4),
    ...varint(ctx),
    ...varint(t),
    ...varint(desc),
    ...args.flatMap((a) => varint(a)),
  ]);
export const encMark = (ctx: number, t: bigint, desc: number): number[] =>
  frame([5, ...varint(ctx), ...varint(t), ...varint(desc)]);
export const encCtx = (ctx: number, handle: bigint, name: string): number[] =>
  frame([6, ...varint(ctx), ...varint(handle), ...str(name)]);
export const encDrop = (t: bigint, count: number): number[] =>
  frame([7, ...varint(t), ...varint(count)]);
export const encHostmark = (hostNs: bigint, text: string): number[] =>
  frame([8, ...varint(hostNs), ...str(text)]);

/**
 * Build a ring dump: 32-byte header + `size` data bytes. `stream` is placed so its first byte is
 * stream offset `tail` (data[n % size]); head = tail + stream.length (both mod 2^32).
 */
export function ring(
  stream: number[],
  opts: { size: number; tail: number; dropped?: number; version?: number },
): Uint8Array {
  const { size, tail } = opts;
  const out = new Uint8Array(32 + size);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x52544246, true);
  dv.setUint32(4, opts.version ?? 1, true);
  dv.setUint32(8, size, true);
  dv.setUint32(12, (tail + stream.length) >>> 0, true);
  dv.setUint32(16, tail >>> 0, true);
  dv.setUint32(20, opts.dropped ?? 0, true);
  stream.forEach((b, i) => {
    out[32 + ((tail + i) % size)] = b;
  });
  return out;
}
