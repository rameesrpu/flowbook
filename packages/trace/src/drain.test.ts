import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const CLIB = fileURLToPath(new URL('../../../clib/fbtrace', import.meta.url));
const CFLAGS = ['-std=c99', '-D_POSIX_C_SOURCE=200809L', '-Wall', '-Wextra', '-Werror', '-I', CLIB];

const tmp = mkdtempSync(join(tmpdir(), 'fbdrain-'));
const drainBin = join(tmp, 'fbtrace-drain');
const producerBin = join(tmp, 'producer');
const children: ChildProcess[] = [];

beforeAll(() => {
  execFileSync(
    'gcc',
    [
      ...CFLAGS,
      '-DFBTRACE_READER_ONLY',
      join(CLIB, 'fbtrace-drain.c'),
      join(CLIB, 'fbtrace.c'),
      '-o',
      drainBin,
    ],
    { stdio: 'pipe' },
  );
  execFileSync(
    'gcc',
    [...CFLAGS, join(CLIB, 'test/producer.c'), join(CLIB, 'fbtrace.c'), '-o', producerBin],
    { stdio: 'pipe' },
  );
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Frame {
  kind: number;
  nargs: number;
  fields: bigint[]; // varints after byte 0 (strings are skipped into `text`)
  text?: string;
}

/** Splits on 0x00, undoes COBS, reads varints. Kind 8 carries a text string. */
function parseFrames(buf: Buffer): Frame[] {
  const out: Frame[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== 0) continue;
    const enc = buf.subarray(start, i);
    start = i + 1;
    const p: number[] = [];
    for (let j = 0; j < enc.length;) {
      const code = enc[j++];
      for (let k = 1; k < code && j < enc.length; k++) p.push(enc[j++]);
      if (code < 0xff && j < enc.length) p.push(0);
    }
    if (p.length === 0) continue;
    let pos = 1;
    const varint = (): bigint => {
      let v = 0n;
      for (let shift = 0n; ; shift += 7n) {
        const b = p[pos++];
        v |= BigInt(b & 0x7f) << shift;
        if (!(b & 0x80)) return v;
      }
    };
    const kind = p[0] & 0x0f;
    const f: Frame = { kind, nargs: (p[0] >> 4) & 7, fields: [] };
    if (kind === 8) {
      f.fields.push(varint());
      const len = Number(varint());
      f.text = Buffer.from(p.slice(pos, pos + len)).toString();
    } else if (kind !== 1 && kind !== 6) {
      while (pos < p.length) f.fields.push(varint());
    }
    out.push(f);
  }
  return out;
}

async function waitFor(cond: () => boolean, ms = 10000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function hasMagic(path: string): boolean {
  try {
    return readFileSync(path)
      .subarray(0, 4)
      .equals(Buffer.from([0x46, 0x42, 0x54, 0x52]));
  } catch {
    return false;
  }
}

function exited(c: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (c.exitCode !== null) resolve(c.exitCode);
    else c.on('close', (code) => resolve(code));
  });
}

describe('fbtrace-drain', () => {
  it('drains every event across a cut', async () => {
    const ring = join(tmp, 'ring.bin');
    const fifo = join(tmp, 'ctl');
    const a = join(tmp, 'a.cap');
    const b = join(tmp, 'b.cap');
    execFileSync('mkfifo', [fifo]);

    let stdout = '';
    const producer = spawn(producerBin, [ring, '2000']);
    children.push(producer);
    producer.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    await waitFor(() => hasMagic(ring));

    const drain = spawn(drainBin, [
      '--mem', ring, '--size', '65536', '--out', a,
      '--control', fifo, '--sync-ms', '50', '--poll-us', '200',
    ]); // prettier-ignore
    children.push(drain);
    let stderr = '';
    drain.stderr.on('data', (d: Buffer) => (stderr += d.toString()));

    await waitFor(() => stdout.includes('1000'));
    const fd = openSync(fifo, 'w');
    writeSync(fd, 'mark half\n');
    writeSync(fd, `cut ${b}\n`);
    expect(await exited(producer)).toBe(0);
    writeSync(fd, 'stop\n');
    closeSync(fd);
    expect(await exited(drain), stderr).toBe(0);

    const fa = parseFrames(readFileSync(a));
    const fb = parseFrames(readFileSync(b));
    expect(fb[0].kind).toBe(1);
    const events = [...fa, ...fb].filter((f) => f.kind === 4);
    expect(events).toHaveLength(2000);
    events.forEach((e, i) => {
      expect(e.nargs).toBe(1);
      expect(e.fields[e.fields.length - 1]).toBe(BigInt(i));
    });
    const marks = [...fa, ...fb].filter((f) => f.kind === 8);
    expect(marks.filter((m) => m.text === 'sync').length).toBeGreaterThanOrEqual(1);
    expect(marks.filter((m) => m.text === 'half')).toHaveLength(1);
  }, 20000);

  it('rejects a file without a ring', () => {
    const zero = join(tmp, 'zero.bin');
    writeFileSync(zero, Buffer.alloc(4096));
    const run = spawnSync(
      drainBin,
      ['--mem', zero, '--size', '4096', '--out', join(tmp, 'z.cap')],
      {
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('no fbtrace ring');
  });
});
