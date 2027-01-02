import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("dist/prices.csv is the approved December price list", async () => {
  const csv = await readFile("dist/prices.csv");
  const checksum = createHash("sha256").update(csv).digest("hex");
  assert.equal(checksum, (await readFile("approved.sha256", "utf8")).trim());
});
