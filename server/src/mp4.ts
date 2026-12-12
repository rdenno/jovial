// Pure helpers for fixing the header of fragmented MP4 files (Buffer in, Buffer out).
//
// Ganymede records VODs as fragmented MP4 with an empty moov: mvhd duration is 0 and there is
// no mehd, so Firefox shows a duration that grows as the file downloads. The real duration is
// in the top-level sidx boxes. patchMp4Header() writes it into mvhd, every tkhd and a new mehd.
// The mehd box (20 bytes) is carved out of the udta box that follows mvex, so the moov keeps
// its size and every byte after it (and every offset in the file) stays valid.

export interface PatchResult {
  /** Patched copy of bytes [0, bytes.length) of the file (everything up to the end of moov). */
  bytes: Buffer;
  /** Duration derived from the sidx boxes, in seconds. */
  durationSec: number;
  /** Whether a mehd box was added. */
  mehd: boolean;
}

interface Box {
  type: string;
  start: number;
  size: number;
  /** Header length: 8, or 16 for a 64-bit largesize box. */
  hdr: number;
}

const MAX_U32 = 0xffffffff;

function* boxes(b: Buffer, off: number, end: number): Generator<Box> {
  end = Math.min(end, b.length);
  while (off + 8 <= end) {
    let size = b.readUInt32BE(off);
    const type = b.toString("latin1", off + 4, off + 8);
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) return;
      const big = b.readBigUInt64BE(off + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return;
      size = Number(big);
      hdr = 16;
    } else if (size === 0) {
      size = end - off; // box extends to the end of its container
    }
    if (size < hdr) return;
    yield { type, start: off, size, hdr };
    off += size;
  }
}

function readU64(b: Buffer, off: number): number {
  return Number(b.readBigUInt64BE(off));
}

/** Seconds covered by a sidx box, or null if it is malformed or truncated. */
function sidxInfo(b: Buffer, box: Box): { refId: number; seconds: number } | null {
  if (box.start + box.size > b.length) return null;
  const end = box.start + box.size;
  const p = box.start + box.hdr;
  if (p + 12 > end) return null;
  const version = b[p];
  const refId = b.readUInt32BE(p + 4);
  const timescale = b.readUInt32BE(p + 8);
  if (timescale === 0) return null;
  let ept: number;
  let q: number;
  if (version === 0) {
    if (p + 20 > end) return null;
    ept = b.readUInt32BE(p + 12);
    q = p + 20; // skip first_offset (4)
  } else if (version === 1) {
    if (p + 28 > end) return null;
    ept = readU64(b, p + 12);
    q = p + 28; // skip first_offset (8)
  } else {
    return null;
  }
  if (q + 4 > end) return null;
  const count = b.readUInt16BE(q + 2);
  q += 4;
  if (q + count * 12 > end) return null;
  let total = 0;
  for (let i = 0; i < count; i++) {
    total += b.readUInt32BE(q + 4);
    q += 12;
  }
  return { refId, seconds: (ept + total) / timescale };
}

/**
 * Patches the header held in `head` (the start of the file, up to at least the first moof).
 * Returns null when there is nothing to do or the layout is not understood: callers must then
 * serve the original bytes. Never throws.
 */
export function patchMp4Header(head: Buffer): PatchResult | null {
  try {
    return patch(head);
  } catch {
    return null;
  }
}

function patch(head: Buffer): PatchResult | null {
  let moov: Box | null = null;
  const sidx: { refId: number; seconds: number }[] = [];
  for (const box of boxes(head, 0, head.length)) {
    if (box.type === "moov") moov = box;
    else if (box.type === "sidx") {
      const info = sidxInfo(head, box);
      if (info) sidx.push(info);
    } else if (box.type === "moof" || box.type === "mdat") break;
  }
  if (!moov || moov.start + moov.size > head.length || sidx.length === 0) return null;

  const moovEnd = moov.start + moov.size;
  const b = Buffer.from(head.subarray(0, moovEnd)); // copy; never mutate the caller's buffer

  const kids = new Map<string, Box[]>();
  for (const k of boxes(b, moov.start + moov.hdr, moovEnd)) {
    const list = kids.get(k.type);
    if (list) list.push(k);
    else kids.set(k.type, [k]);
  }

  const mvhd = kids.get("mvhd")?.[0];
  if (!mvhd) return null;
  const mp = mvhd.start + mvhd.hdr;
  const mv = b[mp];
  if (mv !== 0 && mv !== 1) return null;
  if (mp + (mv === 0 ? 20 : 32) > moovEnd) return null;
  const mts = b.readUInt32BE(mp + (mv === 0 ? 12 : 20));
  const curDur = mv === 0 ? b.readUInt32BE(mp + 16) : readU64(b, mp + 24);
  if (curDur !== 0 || mts === 0) return null; // already has a duration: leave alone

  const dur = Math.max(...sidx.map((s) => s.seconds));
  if (!(dur > 0) || !Number.isFinite(dur)) return null;
  // ffmpeg uses a fine movie timescale (e.g. 720000/s), so a 32-bit (version 0) duration overflows
  // after ~1.6 h, and all-ones means "unknown". Rescale the movie timescale to ms when that happens;
  // only mvhd/tkhd/mehd (written here) and edit lists use it, so skip the rescale if any trak has edts.
  let ts = mts;
  const hasEdts = (kids.get("trak") ?? []).some((t) => {
    for (const c of boxes(b, t.start + t.hdr, t.start + t.size)) if (c.type === "edts") return true;
    return false;
  });
  if (mv === 0 && Math.round(dur * mts) >= MAX_U32 && !hasEdts) {
    ts = 1000;
    b.writeUInt32BE(ts, mp + 12);
  }
  const fits = (v: number) => mv === 1 || v < MAX_U32;
  const D = Math.round(dur * ts);
  if (mv === 0) { if (fits(D)) b.writeUInt32BE(D, mp + 16); }
  else b.writeBigUInt64BE(BigInt(D), mp + 24);

  for (const trak of kids.get("trak") ?? []) {
    for (const t of boxes(b, trak.start + trak.hdr, trak.start + trak.size)) {
      if (t.type !== "tkhd") continue;
      const tp = t.start + t.hdr;
      const tv = b[tp];
      if (tv !== 0 && tv !== 1) continue;
      if (tp + (tv === 0 ? 24 : 32) > moovEnd) continue;
      const tid = b.readUInt32BE(tp + (tv === 0 ? 12 : 20));
      const td = sidx.find((s) => s.refId === tid)?.seconds ?? dur;
      const TD = Math.round(td * ts);
      if (tv === 0) { if (TD < MAX_U32) b.writeUInt32BE(TD, tp + 20); }
      else b.writeBigUInt64BE(BigInt(TD), tp + 28);
    }
  }

  // mehd: grow mvex by 20 bytes, taken from the udta that directly follows it.
  let mehd = false;
  const mvex = kids.get("mvex")?.[0];
  const udta = kids.get("udta")?.[0];
  if (mvex && udta && mvex.hdr === 8 && udta.hdr === 8 && udta.start === mvex.start + mvex.size && udta.size >= 28) {
    let hasMehd = false;
    for (const x of boxes(b, mvex.start + mvex.hdr, mvex.start + mvex.size)) if (x.type === "mehd") hasMehd = true;
    if (!hasMehd) {
      const inner = Buffer.from(b.subarray(mvex.start + 8, mvex.start + mvex.size));
      const out = Buffer.alloc(mvex.size + 20 + (udta.size - 20)); // == mvex.size + udta.size
      let o = 0;
      out.writeUInt32BE(mvex.size + 20, o);
      out.write("mvex", o + 4, "latin1");
      o += 8;
      out.writeUInt32BE(20, o);
      out.write("mehd", o + 4, "latin1");
      out[o + 8] = 1; // version 1, flags 0
      out.writeBigUInt64BE(BigInt(D), o + 12);
      o += 20;
      inner.copy(out, o);
      o += inner.length;
      out.writeUInt32BE(udta.size - 20, o);
      out.write("free", o + 4, "latin1");
      // remaining bytes are already zero
      out.copy(b, mvex.start);
      mehd = true;
    }
  }
  return { bytes: b, durationSec: dur, mehd };
}
