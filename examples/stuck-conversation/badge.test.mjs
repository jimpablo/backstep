import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inflateSync } from "node:zlib";

test("badge.png is a green 64x64 image", () => {
  execFileSync(process.execPath, ["make-badge.mjs"]);
  const png = readFileSync("badge.png");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.deepEqual([width, height], [64, 64]);

  const channels = { 2: 3, 6: 4 }[png[25]];
  assert.ok(channels, "expected an RGB or RGBA image");
  const start = png.indexOf("IDAT");
  const pixels = inflateSync(png.subarray(start + 4, start + 4 + png.readUInt32BE(start - 4)));
  assert.equal(pixels.length, height * (1 + width * channels));
  assert.deepEqual([...pixels.subarray(1, 4)], [34, 139, 34]);
});
