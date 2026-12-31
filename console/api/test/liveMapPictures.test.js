// The flat pictures of the Live Map: what the API names must be a file the Console ships (#1873).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { liveMapConfigPayload } from "../src/duneDb.js";
import { contentTypeForPath } from "../src/http/staticFiles.js";

const publicDir = fileURLToPath(new URL("../../web/public", import.meta.url));
const { maps } = liveMapConfigPayload();

test("every Live Map picture the config names is a shipped WebP file served as image/webp", () => {
  const pictures = Object.values(maps).flatMap((map) => [map.image, map.iceShelfImage].filter(Boolean));
  assert.equal(pictures.length, 4);
  for (const picture of pictures) {
    const file = join(publicDir, picture);
    assert.ok(existsSync(file), `${picture} is not in console/web/public`);
    const head = readFileSync(file).subarray(0, 12);
    assert.equal(head.toString("latin1", 0, 4) + head.toString("latin1", 8, 12), "RIFFWEBP", `${picture} is not a WebP file`);
    assert.equal(contentTypeForPath(file), "image/webp", picture);
  }
});

test("the Deep Desert picture keeps its world frame and pixel size", () => {
  const { image, minX, maxX, minY, maxY } = maps.DeepDesert;
  assert.equal(image, "/images/maps/deep-desert.webp");
  assert.deepEqual({ minX, maxX, minY, maxY }, { minX: -1268450, maxX: 1158400, minY: -1261434, maxY: 1165416 });
  // A lossy WebP: the VP8 key frame header holds the width and height as 14-bit values.
  const bytes = readFileSync(join(publicDir, image));
  assert.equal(bytes.toString("latin1", 12, 16), "VP8 ");
  assert.deepEqual([bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff], [1408, 1408]);
  assert.ok(!existsSync(join(publicDir, "images/maps/deep-desert.png")), "the old PNG is still shipped");
});

test("the preview's map data names only pictures that are shipped", () => {
  const preview = readFileSync(new URL("../../web/preview/data/liveMap.ts", import.meta.url), "utf8");
  const pictures = preview.match(/\/images\/maps\/[\w.-]+/g) ?? [];
  assert.equal(pictures.length, 4);
  for (const picture of pictures) assert.ok(existsSync(join(publicDir, picture)), `${picture} is not in console/web/public`);
});
