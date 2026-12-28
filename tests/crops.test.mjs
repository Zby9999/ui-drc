import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { createCropStore } from "../src/crops.mjs";

async function fixture(n) {
  const fullPng = await sharp({ create: { width: 600, height: 400, channels: 3, background: "#1567ab" } })
    .png()
    .toBuffer();
  const band = { bandIndex: 2, capW: 300, capH: 200, imgW: 600, imgH: 400, fullPng };
  const geometry = { bandIndex: 2, captureBox: { x: 60, y: 70, width: 32, height: 28 } };
  const reviews = Array.from({ length: n }, (_, i) => ({
    id: "dfm-" + (i + 1),
    loupeIndex: i + 1,
    category: "long-category-".repeat(12),
    delta: "4px",
    geometry,
  }));
  const report = {
    schemaVersion: 2,
    drc: { violations: [{ id: "drc-1", geometry }] },
    dfm: { needs_review: reviews },
    waived: [],
  };
  return { band, report };
}
async function directory(t) {
  const dir = await mkdtemp(".test-crops-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test("no-crops keeps 2x context in memory and creates no files", async (t) => {
  const { band, report } = await fixture(0);
  const before = structuredClone(report);
  const outDir = await directory(t);
  const store = await createCropStore([band], report, { noCrops: true, outDir });
  const art = store.getDrcCrop("drc-1");
  const meta = await sharp(art.pngBuffer).metadata();
  assert.deepEqual([meta.width, meta.height], [208, 200]);
  assert.equal(art.cropPath, null);
  assert.equal(store.loupeStrip, null);
  assert.deepEqual(await readdir(outDir), []);
  assert.deepEqual(report, before);
});
for (const n of [1, 2, 3])
  test(n + " tile strip fits budget and preserves every interior pixel", async (t) => {
    const { band, report } = await fixture(n);
    const before = structuredClone(report);
    const store = await createCropStore(new Map([[2, band]]), report);
    const strip = store.loupeStrip;
    const meta = await sharp(strip.pngBuffer).metadata();
    assert.equal(meta.format, "png");
    assert.deepEqual([meta.width, meta.height], [256 * n, 264]);
    assert.equal(strip.estimatedTokens, Math.ceil(meta.width / 768) * Math.ceil(meta.height / 768) * 258);
    assert.ok(strip.estimatedTokens <= 300 && meta.width <= 768 && meta.height <= 272);
    assert.equal(strip.outerTicksEnabled, false);
    assert.equal(strip.path, null);
    assert.equal(strip.tiles.length, n);
    for (const tile of strip.tiles) {
      assert.match(tile.header, /^#[123] long-.*… 4px$/);
      const { x, y, width, height } = tile.purePixelRectInStrip;
      const pixels = await sharp(strip.pngBuffer)
        .extract({ left: x, top: y, width, height })
        .removeAlpha()
        .raw()
        .toBuffer();
      const original = await sharp(store.get(tile.findingId).pngBuffer).removeAlpha().raw().toBuffer();
      assert.deepEqual(pixels, original);
      const edge = await sharp(strip.pngBuffer)
        .extract({ left: x + 240, top: 0, width: 8, height: 28 })
        .removeAlpha()
        .raw()
        .toBuffer();
      assert.deepEqual(edge, Buffer.alloc(edge.length, Buffer.from([15, 23, 42])));
    }
    assert.deepEqual(report, before);
    t.diagnostic(meta.width + "×" + meta.height + ", " + strip.estimatedTokens + " estimated tokens");
  });
test("explicit output persists only DRC crops and one strip, debug ticks stay outside", async (t) => {
  const { band, report } = await fixture(1);
  report.dfm.needs_review[0].category = "optical-centering";
  const outDir = await directory(t);
  const { loupeStrip } = await createCropStore([band], report, { outDir, loupeOuterTicks: true });
  assert.deepEqual((await readdir(outDir)).sort(), ["drc-1.png", "loupe.png"]);
  assert.deepEqual(await readFile(loupeStrip.path), loupeStrip.pngBuffer);
  assert.equal(loupeStrip.tiles[0].header, "#1 centering 4px");
  const pixel = async (left, top) =>
    Array.from(
      await sharp(loupeStrip.pngBuffer)
        .extract({ left, top, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer(),
    );
  assert.deepEqual(await pixel(7, 102), [34, 211, 238]);
  assert.deepEqual(await pixel(8, 102), [21, 103, 171]);
});

test("a DRC finding beyond the band retains its verdict without blocking visible crops", async (t) => {
  const { band, report } = await fixture(0);
  report.drc.violations.unshift({
    id: "drc-2",
    geometry: { bandIndex: 2, captureBox: { x: 60, y: 241, width: 28, height: 28 } },
  });
  const before = structuredClone(report);
  const outDir = await directory(t);
  const store = await createCropStore([band], report, { outDir });
  assert.deepEqual(report, before);
  assert.equal(store.getDrcCrop("drc-2"), undefined);
  assert.deepEqual(await readdir(outDir), ["drc-1.png"]);
});
