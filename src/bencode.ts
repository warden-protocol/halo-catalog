/**
 * A small, strict bencode codec. Dictionary keys are raw bytes (a BitTorrent v2 torrent keys its
 * "piece layers" by 32-byte hashes, which no text decoding survives), kept in sorted order, and
 * the decoder can report where a value sits in the input, so the exact bytes of the info
 * dictionary can be hashed.
 */

export type BValue = number | Buffer | BValue[] | BDict;
/** A dictionary: entries in the order they are encoded (sorted by raw key bytes). */
export class BDict {
  constructor(readonly entries: Array<[Buffer, BValue]> = []) {}
  static from(obj: Record<string, BValue | undefined>): BDict {
    return new BDict(
      Object.entries(obj)
        .filter((e): e is [string, BValue] => e[1] !== undefined)
        .map(([k, v]): [Buffer, BValue] => [Buffer.from(k, "utf8"), v]),
    );
  }
  get(key: string | Buffer): BValue | undefined {
    const k = typeof key === "string" ? Buffer.from(key, "utf8") : key;
    return this.entries.find(([e]) => e.equals(k))?.[1];
  }
}

export function encode(v: BValue): Buffer {
  const out: Buffer[] = [];
  write(v, out);
  return Buffer.concat(out);
}

function write(v: BValue, out: Buffer[]): void {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("bencode: not a whole number");
    out.push(Buffer.from(`i${v}e`));
  } else if (Buffer.isBuffer(v)) {
    out.push(Buffer.from(`${v.length}:`), v);
  } else if (Array.isArray(v)) {
    out.push(Buffer.from("l"));
    for (const x of v) write(x, out);
    out.push(Buffer.from("e"));
  } else if (v instanceof BDict) {
    const sorted = [...v.entries].sort((a, b) => Buffer.compare(a[0], b[0]));
    for (let i = 1; i < sorted.length; i++) if (sorted[i]![0].equals(sorted[i - 1]![0])) throw new Error("bencode: duplicate key");
    out.push(Buffer.from("d"));
    for (const [k, x] of sorted) {
      out.push(Buffer.from(`${k.length}:`), k);
      write(x, out);
    }
    out.push(Buffer.from("e"));
  } else {
    throw new Error("bencode: unsupported value");
  }
}

const MAX_DEPTH = 32;

export interface Decoded {
  value: BValue;
  /** [start, end) of the value of each top-level key, when the input is a dictionary. */
  spans: Map<string, [number, number]>;
}

/** Decode a whole buffer. Refuses anything not in canonical form (unsorted or repeated keys, leading zeros, trailing bytes). */
export function decode(buf: Buffer): Decoded {
  const spans = new Map<string, [number, number]>();
  const r = read(buf, 0, 0, spans);
  if (r.end !== buf.length) throw new Error("bencode: trailing bytes");
  return { value: r.value, spans };
}

function read(buf: Buffer, at: number, depth: number, spans?: Map<string, [number, number]>): { value: BValue; end: number } {
  if (depth > MAX_DEPTH) throw new Error("bencode: nested too deep");
  const c = buf[at];
  if (c === undefined) throw new Error("bencode: unexpected end");
  if (c === 0x69) {
    const e = buf.indexOf(0x65, at);
    if (e < 0) throw new Error("bencode: unterminated number");
    const s = buf.toString("latin1", at + 1, e);
    if (!/^(0|-?[1-9][0-9]*)$/.test(s)) throw new Error("bencode: bad number");
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new Error("bencode: number too large");
    return { value: n, end: e + 1 };
  }
  if (c === 0x6c) {
    const list: BValue[] = [];
    let p = at + 1;
    while (buf[p] !== 0x65) {
      const r = read(buf, p, depth + 1);
      list.push(r.value);
      p = r.end;
    }
    return { value: list, end: p + 1 };
  }
  if (c === 0x64) {
    const entries: Array<[Buffer, BValue]> = [];
    let p = at + 1;
    let prev: Buffer | null = null;
    while (buf[p] !== 0x65) {
      const k = readBytes(buf, p);
      if (prev && Buffer.compare(prev, k.value) >= 0) throw new Error("bencode: keys out of order");
      prev = k.value;
      const v = read(buf, k.end, depth + 1);
      if (spans) spans.set(k.value.toString("latin1"), [k.end, v.end]);
      entries.push([k.value, v.value]);
      p = v.end;
    }
    return { value: new BDict(entries), end: p + 1 };
  }
  return readBytes(buf, at);
}

function readBytes(buf: Buffer, at: number): { value: Buffer; end: number } {
  const colon = buf.indexOf(0x3a, at);
  if (colon < 0 || colon - at > 12) throw new Error("bencode: bad string length");
  const s = buf.toString("latin1", at, colon);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new Error("bencode: bad string length");
  const len = Number(s);
  const end = colon + 1 + len;
  if (end > buf.length) throw new Error("bencode: string runs past the end");
  return { value: buf.subarray(colon + 1, end), end };
}
