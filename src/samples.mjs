import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import sharp from "sharp";
import { acquire, hash } from "./hook-state.mjs";

const scalars = obj => Object.fromEntries(Object.entries(obj ?? {}).filter(
  ([, value]) => Number.isFinite(value) || typeof value === "boolean",
));
const rect = box => box && ({ x: box.x, y: box.y, width: box.width, height: box.height });

async function contextPng(band, box, viewport) {
  const axis = (size, view, pixels, start, span, limit) => {
    const length = Math.min(size, view, limit);
    const offset = Math.max(0, Math.min(size - length, start + span / 2 - length / 2));
    const count = Math.max(1, Math.round(length * pixels / size));
    return [Math.min(pixels - count, Math.round(offset * pixels / size)), count, Math.round(length)];
  };
  const [left, width, w] = axis(band.capW, viewport.width, band.imgW, box.x, box.width, 512);
  const [top, height, h] = axis(band.capH, viewport.height, band.imgH, box.y, box.height, 384);
  return sharp(band.fullPng).extract({ left, top, width, height }).resize(w, h, { fit: "fill" }).png().toBuffer();
}

async function save(dir, type, bytes) {
  const sha = hash(bytes);
  const path = type + "s/" + sha + ".png";
  try {
    await writeFile(join(dir, path), bytes, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return { [type + "Sha256"]: sha, [type + "Path"]: path };
}

let lastLedger;

// Serialize append + rotation across sweep workers and independent CLI processes.
async function append(dir, rows) {
  const file = join(dir, "samples.jsonl");
  let release;
  for (let i = 0; i < 20 && !release; i++) {
    release = acquire(file + ".lock");
    if (!release) await delay(5);
  }
  if (!release) return;
  try {
    const before = statSync(file, { throwIfNoEntry: false });
    const cached = before && lastLedger?.file === file && before.size === lastLedger.size &&
      before.mtimeMs === lastLedger.mtimeMs && before.ino === lastLedger.ino;
    appendFileSync(file, rows.join("\n") + "\n", { mode: 0o600 });
    const { size, mtimeMs, ino } = statSync(file);
    const maxBytes = 20 * 1024 ** 2;
    const count = cached ? lastLedger.count + rows.length : before ? null : rows.length;
    if (size <= maxBytes && count !== null && count <= 20000) {
      lastLedger = { file, size, mtimeMs, ino, count };
      return;
    }
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    if (size <= maxBytes && lines.length <= 20000) {
      lastLedger = { file, size, mtimeMs, ino, count: lines.length };
      return;
    }
    // Leave headroom so a full ledger does not require rewriting on every scan.
    let bytes = 0, start = lines.length;
    while (start && lines.length - start < 18000) {
      bytes += Buffer.byteLength(lines[start - 1]) + 1;
      if (bytes > maxBytes * 0.9) break;
      start--;
    }
    const tmp = file + "." + randomUUID();
    try {
      writeFileSync(tmp, lines.slice(start).join("\n") + "\n", { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  } finally {
    release();
  }
}

export async function recordSamples({ dir, source, profile, url, viewport, bands, snapshot, report, store }) {
  const domainHash = hash(new URL(url).hostname).slice(0, 16);
  const measurements = new Map(snapshot.measurements.map(m => [m.measurementId, m]));
  const rows = [];
  for (const folder of ["crops", "contexts"]) await mkdir(join(dir, folder), { recursive: true, mode: 0o700 });
  for (const [track, findings] of [["drc", report.drc.violations], ["dfm", report.dfm.needs_review]]) {
    for (const item of findings) {
      const { captureBox, parentCaptureBox, bandIndex } = item.geometry;
      const band = bands.find(b => b.bandIndex === bandIndex);
      const measurement = measurements.get(item.sourceMeasurementId);
      const crop = store.get(item.id);
      const images = crop ? {
        ...await save(dir, "crop", crop.pngBuffer),
        ...await save(dir, "context", await contextPng(band, captureBox, viewport)),
      } : { cropSha256: null, cropPath: null, contextSha256: null, contextPath: null };
      rows.push(JSON.stringify({
        schemaVersion: "verifier-sample/v1", sampleId: randomUUID(), ts: Date.now(),
        source, profile, track, category: item.category, kind: measurement?.metrics.kind ?? item.category,
        ...images,
        rawMeasurement: { metrics: scalars(measurement?.metrics), flags: scalars(measurement?.flags) },
        domContext: { viewport: { width: viewport.width, height: viewport.height },
          bbox: rect(captureBox), parentBbox: rect(parentCaptureBox) ?? null, bandIndex },
        domainHash, waivedBy: item.waiverSource ?? null,
      }));
    }
  }
  if (rows.length) await append(dir, rows);
}
