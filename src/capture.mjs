import sharp from "sharp";
import { collectDomInPage } from "./dom.mjs";
import { buildMeasurementSnapshot } from "./measure.mjs";
import { clampToViewport, translate } from "./geometry.mjs";

sharp.cache(false);
sharp.concurrency(1);
const baseStyle =
  '*{-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}svg,img,canvas,[role="img"]{visibility:hidden!important}';

async function settle(page, selector, remaining) {
  if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout: remaining() });
  else if (
    await page.evaluate(
      () => !document.body.innerText.trim() || /^(loading|加载中|please wait)/i.test(document.body.innerText),
    )
  )
    await page.waitForLoadState("networkidle", { timeout: Math.min(600, remaining()) }).catch(() => {});
  return page.evaluate(
    async ({ selector, cap, quiet }) => {
      const root = selector ? document.querySelector(selector) : document.body;
      const noisy = new WeakMap();
      let brokeOnChurn = false;
      await new Promise((resolve) => {
        const observer = new MutationObserver((records) => {
          for (const { type, target } of records) {
            if (type === "attributes") {
              const { width, height } = target.getBoundingClientRect();
              const prev = noisy.get(target);
              const count = prev?.width === width && prev.height === height ? prev.count + 1 : 1;
              noisy.set(target, { width, height, count });
              if (count >= 6) {
                brokeOnChurn = true;
                continue;
              }
            }
            clearTimeout(timer);
            timer = setTimeout(done, quiet);
          }
        });
        let timer = setTimeout(done, quiet);
        const limit = setTimeout(done, cap);
        function done() {
          observer.disconnect();
          clearTimeout(timer);
          clearTimeout(limit);
          resolve();
        }
        observer.observe(root, { attributes: true, childList: true, characterData: true, subtree: true });
      });
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, Math.min(300, cap)))]);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const box = selector ? document.querySelector(selector).getBoundingClientRect().toJSON() : null;
      return { box, scrollX, scrollY, scrollHeight: document.documentElement.scrollHeight, brokeOnChurn };
    },
    { selector, cap: Math.min(selector ? 250 : 600, remaining()), quiet: selector ? 50 : 100 },
  );
}

async function measure(page, band, fullPage, request, remaining, timings) {
  const { originX: x, originY: y, capW: width, capH: height } = band;
  const start = performance.now();
  const shot = {
    fullPage,
    clip: fullPage ? undefined : { x, y, width, height },
    animations: "disabled",
    caret: "hide",
  };
  band.fullPng = await page.screenshot({ ...shot, timeout: remaining() });
  const imgW = band.fullPng.readUInt32BE(16),
    imgH = band.fullPng.readUInt32BE(20);
  Object.assign(band, { imgW, imgH });
  const stripe = fullPage ? Math.max(1, Math.floor(245000 / width)) : height;
  const scale = imgH / height;
  // Collect DOM geometry BEFORE injecting baseStyle so CSS transition-all elements
  // (e.g. SVGs/images with transition-all) never retain visibility:hidden during DOM read.
  const stripePlans = [];
  for (let row = 0; row < height; row += stripe) {
    remaining();
    const offset = Math.max(0, row - 64);
    const bottom = Math.min(height, row + stripe + 64);
    const local = {
      ...band,
      originY: y + offset,
      docOriginY: band.docOriginY + offset,
      capH: bottom - offset,
      viewportWidth: request.viewport.width,
      viewportHeight: request.viewport.height,
    };
    const nodes = await page.evaluate(collectDomInPage, {
      originX: x,
      originY: local.originY,
      capW: width,
      capH: local.capH,
      fullPage,
      scopeSelector: request.selector || null,
    });
    stripePlans.push({ row, offset, bottom, local, nodes });
  }
  const base = await page.screenshot({ ...shot, style: baseStyle, timeout: remaining() });
  const mid = performance.now();
  timings.dualCaptureMs += mid - start;
  // Keep one logical PNG pair even when a full-page decode would exceed the RGB budget.
  if (imgW !== base.readUInt32BE(16) || imgH !== base.readUInt32BE(20))
    throw Error("Frame dimensions changed");
  let snapshot;
  const measurements = [];
  for (const { row, offset, bottom, local, nodes } of stripePlans) {
    remaining();
    // Overlap for neighboring geometry, assigning each finding to the stripe containing its center.
    const decode = (png) => {
      let image = sharp(png, { sequentialRead: true });
      if (local.capH !== height)
        image = image.extract({
          left: 0,
          top: Math.round(offset * scale),
          width: imgW,
          height: Math.round(bottom * scale) - Math.round(offset * scale),
        });
      return image.removeAlpha().raw().toBuffer({ resolveWithObject: true });
    };
    const a = await decode(band.fullPng);
    const b = await decode(base);
    // The builder calls extractBandMeasurements synchronously. Only encoded evidence escapes.
    let part;
    try {
      part = buildMeasurementSnapshot(
        [{ ...local, nodes, imgH: a.info.height, fullRaw: a.data, baseRaw: b.data }],
        request,
      );
    } finally {
      a.data.buffer.transfer(0);
      b.data.buffer.transfer(0);
    }
    snapshot ??= part;
    for (const m of part.measurements) {
      const g = m.geometry;
      const center = g.captureBox.y + offset + g.captureBox.height / 2;
      if ((row > 0 && center < row) || (row + stripe < height && center >= row + stripe)) continue;
      if (offset) {
        g.captureBox = translate(g.captureBox, 0, offset);
        if (g.parentCaptureBox) g.parentCaptureBox = translate(g.parentCaptureBox, 0, offset);
      }
      m.measurementId = "b" + band.bandIndex + ":m" + measurements.length;
      measurements.push(m);
    }
  }
  snapshot.measurements = measurements;
  Object.assign(snapshot.meta.bands[0], { capH: height, imgH });
  timings.measureMs += performance.now() - mid;
  return snapshot;
}

export async function capturePage(page, request, remaining) {
  const { selector, viewport } = request;
  const start = performance.now();
  const { box, scrollX, scrollY, scrollHeight, brokeOnChurn } = await settle(page, selector, remaining);
  const timings = { settleMs: performance.now() - start, dualCaptureMs: 0, measureMs: 0, brokeOnChurn };
  if (request.fullPage && !selector) {
    const single = scrollHeight <= 8000;
    const bands = [];
    let snapshot;
    const height = single
      ? scrollHeight
      : Math.min(viewport.height, Math.max(1, Math.floor(460000 / viewport.width)));
    const step = height - Math.min(64, Math.floor(height / 4));
    for (let top = 0; ; top += step) {
      remaining();
      const y = Math.min(top, scrollHeight - height);
      const scroll = single
        ? 0
        : await page.evaluate(
            async ({ y, mask }) => {
              if (mask) {
                for (const el of document.querySelectorAll("*")) {
                  if (["fixed", "sticky"].includes(getComputedStyle(el).position))
                    el.style.setProperty("visibility", "hidden", "important");
                }
              }
              window.scrollTo({ top: y, left: 0, behavior: "instant" });
              await new Promise((r) => requestAnimationFrame(r));
              return window.scrollY;
            },
            { y, mask: bands.length === 1 },
          );
      const band = {
        bandIndex: bands.length,
        originX: 0,
        originY: y - scroll,
        capW: viewport.width,
        capH: height,
        docOriginX: 0,
        docOriginY: y,
      };
      const part = await measure(
        page,
        band,
        single,
        {
          ...request,
          scrollHeight,
          scanHeight: scrollHeight,
          captureMode: single ? "full-page" : "full-page-banded",
        },
        remaining,
        timings,
      );
      if (snapshot) {
        snapshot.meta.bands.push(part.meta.bands[0]);
        snapshot.measurements.push(...part.measurements);
      } else snapshot = part;
      if (!part.measurements.length && !(request.mode === "full" && !bands.length)) delete band.fullPng;
      bands.push(band);
      if (!single) global.gc?.();
      if (y + height >= scrollHeight) break;
    }
    return { snapshot, bands, timings };
  }
  if (box)
    timings.clippedToViewport =
      box.x < 0 || box.y < 0 || box.right > viewport.width || box.bottom > viewport.height;
  const clip = box
    ? clampToViewport(
        {
          x: Math.floor(box.x) - 24,
          y: Math.floor(box.y) - 24,
          width: Math.ceil(box.right) - Math.floor(box.x) + 48,
          height: Math.ceil(box.bottom) - Math.floor(box.y) + 48,
        },
        viewport.width,
        viewport.height,
      )
    : { ...viewport, x: 0, y: 0 };
  if (!clip) throw Error("Selector outside viewport");
  const band = {
    bandIndex: 0,
    originX: clip.x,
    originY: clip.y,
    capW: clip.width,
    capH: clip.height,
    docOriginX: clip.x + scrollX,
    docOriginY: clip.y + scrollY,
  };
  const snapshot = await measure(
    page,
    band,
    false,
    { ...request, scrollHeight, captureMode: box ? "selector" : "viewport" },
    remaining,
    timings,
  );
  return { snapshot, bands: [band], timings };
}
