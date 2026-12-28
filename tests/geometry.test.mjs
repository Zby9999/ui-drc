import test from "node:test";
import assert from "node:assert/strict";
import { intersection, union, overlaps, overlapRatio, clampToViewport, toDocument, layoutLoupeStrip } from "../src/geometry.mjs";

test("half-open CSS boxes and asymmetric coverage across capture origins", () => {
  const a = { x: -2, y: 1, width: 4, height: 4 },
    b = { x: 0, y: 0, w: 10, h: 10 };
  assert.deepEqual(intersection(a, b), { x: 0, y: 1, width: 2, height: 4 });
  assert.deepEqual(clampToViewport(a, 10, 10), intersection(a, b));
  assert.deepEqual(union([a, b]), { x: -2, y: 0, width: 12, height: 10 });
  assert.equal(overlapRatio(a, b), 0.5);
  assert.equal(overlapRatio(b, a), 0.08);
  assert.equal(overlapRatio({ ...a, width: 0 }, b), 0);
  assert.equal(overlaps({ ...a, x: -4 }, b), false);
  assert.equal(overlaps({ ...a, x: -4 }, b, 1), true);
  assert.deepEqual(toDocument(a, { docOriginX: 4, docOriginY: 600 }), { x: 2, y: 601, width: 4, height: 4 });
});

test("loupe preserves aspect and reserves an external header for at most three tiles", () => {
  const s = layoutLoupeStrip([
    { w: 120, h: 114 },
    { w: 480, h: 228 },
    { w: 40, h: 32 },
    { w: 20, h: 20 },
  ]);
  assert.equal(s.tiles.length, 3);
  assert.ok(s.width <= 768 && s.height <= 272);
  assert.deepEqual(s.tiles[0], { x: 8, y: 30, width: 240, height: 228, scale: 2 });
  assert.equal(s.tiles[1].scale, 0.5);
  assert.equal(s.tiles[2].x, 520);
});
