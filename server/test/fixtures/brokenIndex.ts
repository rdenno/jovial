/** Every sidx box before the first fragment: its track, and the file position of each entry. */
export function readIndex(b: Buffer) {
  const out: { track: number; box: number; refs: number; positions: number[] }[] = [];
  for (let o = 0; o + 8 <= b.length; o += b.readUInt32BE(o)) {
    const type = b.toString("latin1", o + 4, o + 8);
    if (type === "moof" || b.readUInt32BE(o) < 8) break;
    if (type !== "sidx") continue;
    const v1 = b[o + 8] === 1;
    let refs = o + (v1 ? 36 : 28);
    let at = o + b.readUInt32BE(o) + (v1 ? Number(b.readBigUInt64BE(o + 28)) : b.readUInt32BE(o + 24));
    const count = b.readUInt16BE(refs + 2);
    refs += 4;
    const positions: number[] = [];
    for (let i = 0; i < count; i++) {
      positions.push(at);
      at += b.readUInt32BE(refs + i * 12);
    }
    out.push({ track: b.readUInt32BE(o + 12), box: o, refs, positions });
  }
  return out;
}

/**
 * The fixture as ffmpeg writes it when fragment `drop` holds nothing of the first track: its index leaves it out, so
 * its later entries point too early. A 12-byte "free" box takes the entry's place; nothing else moves.
 */
export function withBrokenIndex(original: Buffer, drop: number): Buffer {
  const b = Buffer.from(original);
  const { box, refs, positions } = readIndex(b)[0];
  const size = b.readUInt32BE(box);
  b.copy(b, refs + drop * 12, refs + (drop + 1) * 12, box + size);
  b.writeUInt16BE(positions.length - 1, refs - 2);
  b.writeUInt32BE(size - 12, box);
  if (b[box + 8] === 1) b.writeBigUInt64BE(b.readBigUInt64BE(box + 28) + 12n, box + 28);
  else b.writeUInt32BE(b.readUInt32BE(box + 24) + 12, box + 24);
  b.writeUInt32BE(12, box + size - 12);
  b.write("free", box + size - 8, "latin1");
  b.writeUInt32BE(0, box + size - 4);
  return b;
}
