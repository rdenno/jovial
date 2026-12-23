import { setTimeout as sleep } from "node:timers/promises";

/** Reads up to `length` bytes at `position` into the start of `buffer`; resolves to the bytes read (0 at the end). */
export type ReadAt = (buffer: Buffer, length: number, position: number) => Promise<number>;

const MAX_READ = 4 << 20;
const MIN_READ = 128 << 10;

/**
 * Reads a file front to back in big pieces. Docker's file sharing refuses big reads (ENOMEM) while
 * the computer is short of memory, so those are tried again in smaller pieces, after a pause that
 * grows up to `maxWaitMs`; it gives up after `tries` refusals in a row.
 */
export async function* patientRead(readAt: ReadAt, { tries = 12, waitMs = 250, maxWaitMs = 15_000 } = {}) {
  let size = MAX_READ;
  let position = 0;
  let refused = 0;
  let good = 0;
  for (;;) {
    const buffer = Buffer.allocUnsafe(size);
    let n: number;
    try {
      n = await readAt(buffer, size, position);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOMEM" || ++refused >= tries) throw e;
      good = 0;
      size = Math.max(MIN_READ, size >> 1);
      await sleep(Math.min(maxWaitMs, waitMs * 2 ** (refused - 1)));
      continue;
    }
    if (n === 0) return;
    refused = 0;
    position += n;
    yield buffer.subarray(0, n);
    // Memory may be back: work up to big reads again
    if (size < MAX_READ && ++good >= 64) {
      size *= 2;
      good = 0;
    }
  }
}
