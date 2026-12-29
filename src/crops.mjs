import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { clampToViewport, union, rect, layoutLoupeStrip } from "./geometry.mjs";

function expand(box, pad) {
  return { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad };
}

async function crop(band, item, pad) {
  const { captureBox: box, parentCaptureBox: parent } = item.geometry;
  const areas = [expand(box, pad)];
  if (parent && parent.width <= box.width + 240 && parent.height <= box.height + 180)
    areas.push(expand(parent, 16));
  const area = clampToViewport(union(areas), band.capW, band.capH);
  // A document-level violation can fall entirely outside the captured pixels.
  if (!area && item.id.startsWith("drc-")) return null;
  if (!area) throw new RangeError("Outside capture band: " + item.id);
  const sx = band.imgW / band.capW,
    sy = band.imgH / band.capH;
  const left = Math.floor(area.x * sx),
    top = Math.floor(area.y * sy);
  const width = Math.min(band.imgW, Math.ceil((area.x + area.width) * sx)) - left;
  const height = Math.min(band.imgH, Math.ceil((area.y + area.height) * sy)) - top;
  const w = Math.max(1, Math.round((width * 2) / sx)),
    h = Math.max(1, Math.round((height * 2) / sy));
  const pngBuffer = await sharp(band.fullPng)
    .extract({ left, top, width, height })
    .resize(w, h, { fit: "fill" })
    .png()
    .toBuffer();
  return {
    findingId: item.id,
    pngBuffer,
    cropPath: null,
    width: w,
    height: h,
    target: { x: box.x - left / sx, y: box.y - top / sy, width: box.width, height: box.height },
  };
}

export async function createCropStore(bands, calibration, opts = {}) {
  const start = performance.now();
  const byIndex = bands instanceof Map ? bands : new Map(bands.map((b, i) => [b.bandIndex ?? i, b]));
  const outDir = opts.outDir && !opts.noCrops ? resolve(opts.outDir) : null;
  const artifacts = new Map();
  const reviews = calibration.dfm.needs_review.slice(0, 3);
  const pad = Math.max(36, Math.min(64, opts.contextPadPx ?? 36));
  for (const item of [...calibration.drc.violations, ...reviews]) {
    const band = byIndex.get(item.geometry.bandIndex);
    if (!band?.fullPng) throw new Error("Missing capture band for " + item.id);
    const artifact = await crop(band, item, pad);
    if (artifact) artifacts.set(item.id, artifact);
  }
  const loupeStrip = reviews.length ? await stripFor(reviews, artifacts, opts) : null;
  if (outDir && artifacts.size) {
    await mkdir(outDir, { recursive: true });
    if (loupeStrip) {
      loupeStrip.path = resolve(outDir, "loupe.png");
      await writeFile(loupeStrip.path, loupeStrip.pngBuffer);
    }
    for (const item of calibration.drc.violations) {
      if (!/^drc-\d+$/.test(item.id)) throw new TypeError("Invalid crop id");
      const art = artifacts.get(item.id);
      if (!art) continue;
      art.cropPath = resolve(outDir, item.id + ".png");
      await writeFile(art.cropPath, art.pngBuffer);
    }
  }
  return {
    outDir,
    cropMs: performance.now() - start,
    loupeStrip,
    get: (id) => artifacts.get(id),
    getDrcCrop: (id) => (id.startsWith("drc-") ? artifacts.get(id) : undefined),
  };
}

const labels = {
  "optical-centering": "centering",
  "icon-alignment": "icon offset",
  "sibling-alignment": "row offset",
  "media-object-balance": "row balance",
  "concentric-radius": "radius",
  "contrast-blend": "contrast",
  "layout-overlap": "overlap",
  "intrusion-collision": "clearance",
  "horizontal-overflow": "overflow",
  "vertical-clipping": "clip",
};

// Measure the actual shaped glyphs, including the ellipsis and trailing delta.
async function caption(item, scale) {
  const label =
    item.measurements?.kind === "avatar-glyph-encroachment"
      ? "avatar glyph"
      : (labels[item.category] ?? item.category);
  const suffix = " " + (item.delta ?? "") + (scale < 2 ? " " + scale.toFixed(1) + "×" : "");
  for (let n = Math.min(32, label.length); n >= 0; n--) {
    const header = "#" + item.loupeIndex + " " + label.slice(0, n) + (n < label.length ? "…" : "") + suffix;
    const text = header.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const title = sharp({
      text: { text: '<span foreground="white">' + text + "</span>", font: "sans 15", rgba: true },
    });
    const { width, height } = await title.metadata();
    if (width <= 240 && height <= 26)
      return { header, input: await title.png().toBuffer(), top: Math.floor((28 - height) / 2) };
  }
  throw new RangeError("Loupe metric exceeds header width");
}

async function stripFor(reviews, artifacts, opts) {
  const crops = reviews.map((item) => artifacts.get(item.id));
  const layout = layoutLoupeStrip(crops.map((c) => ({ width: c.width / 2, height: c.height / 2 })));
  const { width, height } = layout;
  // One 768px vision tile in the benchmark's 258-token estimator.
  const estimatedTokens = Math.ceil(width / 768) * Math.ceil(height / 768) * 258;
  if (estimatedTokens > Math.min(opts.maxLoupeTokens ?? 300, 300))
    throw new RangeError("Loupe token budget exceeded");
  const layers = [],
    tiles = [];
  const outerTicksEnabled = opts.loupeOuterTicks ?? false;
  for (const [i, item] of reviews.entries()) {
    const tile = layout.tiles[i],
      c = crops[i];
    const title = await caption(item, tile.scale);
    const pure = rect(tile);
    const target = Object.fromEntries(
      Object.entries(c.target).map(([key, v]) => [key, Math.round(v * tile.scale)]),
    );
    const input =
      tile.scale === 2
        ? c.pngBuffer
        : await sharp(c.pngBuffer).resize(tile.width, tile.height, { fit: "fill" }).png().toBuffer();
    layers.push({ input: title.input, top: title.top, left: tile.x }, { input, top: tile.y, left: tile.x });
    if (outerTicksEnabled) {
      const tick = (left, top, width, height) =>
        layers.push({ left, top, input: { create: { width, height, channels: 3, background: "#22d3ee" } } });
      for (const y of [target.y, target.y + target.height])
        if (y >= 0 && y < tile.height) tick(tile.x - 4, tile.y + y, 4, 1);
      for (const x of [target.x, target.x + target.width])
        if (x >= 0 && x < tile.width) tick(tile.x + x, tile.y + tile.height, 1, 4);
    }
    tiles.push({
      findingId: item.id,
      loupeIndex: item.loupeIndex,
      category: item.category,
      header: title.header,
      tileRectInStrip: { x: i * 256, y: 0, width: 256, height },
      purePixelRectInStrip: pure,
      targetRectInPureCrop: target,
    });
  }
  const pngBuffer = await sharp({ create: { width, height, channels: 3, background: "#0f172a" } })
    .composite(layers)
    .png()
    .toBuffer();
  return { pngBuffer, path: null, width, height, estimatedTokens, outerTicksEnabled, tiles };
}
