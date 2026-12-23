import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { patientRead, type ReadAt } from "../src/patientRead.js";

const data = randomBytes(9_000_001);
const from: ReadAt = async (buffer, length, position) => data.copy(buffer, 0, position, Math.min(data.length, position + length));
const refusal = (code: string) => Object.assign(new Error(code), { code, syscall: "read" });
async function collect(readAt: ReadAt, opts = {}) {
  const parts: Buffer[] = [];
  for await (const b of patientRead(readAt, { waitMs: 1, maxWaitMs: 2, ...opts })) parts.push(b);
  return Buffer.concat(parts);
}

test("patientRead: delivers the whole file", async () => {
  assert.ok((await collect(from)).equals(data));
});

test("patientRead: refused big reads are retried smaller, without losing or repeating bytes", async () => {
  let refused = 0;
  const got = await collect(async (b, length, position) => {
    if (length > 512 << 10 || (position > 3_000_000 && refused < 6)) {
      refused++;
      throw refusal("ENOMEM");
    }
    return from(b, length, position);
  });
  assert.ok(refused >= 3);
  assert.ok(got.equals(data));
});

test("patientRead: gives up when memory never comes back, and at once on other errors", async () => {
  let calls = 0;
  await assert.rejects(collect(async () => { calls++; throw refusal("ENOMEM"); }, { tries: 5 }), { code: "ENOMEM" });
  assert.equal(calls, 5);
  calls = 0;
  await assert.rejects(collect(async () => { calls++; throw refusal("EIO"); }), { code: "EIO" });
  assert.equal(calls, 1);
});
