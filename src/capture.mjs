import sharp from "sharp";
import { collectDomInPage } from "./dom.mjs";
import { buildMeasurementSnapshot } from "./measure.mjs";
import { clampToViewport, translate } from "./geometry.mjs";

sharp.cache(false);
sharp.concurrency(1);
export const BASE_FRAME_STYLE =
  '*{-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}svg,img,canvas,[role="img"]{visibility:hidden!important}';

async function settleAttached(page, selector, remaining) {
  let state = await page.evaluate(
    async ({ selector, fontCap }) => {
      const initialScrollX = window.scrollX;
      const initialScrollY = window.scrollY;
      const innerWidth = window.innerWidth;
      const innerHeight = window.innerHeight;
      const el = selector ? document.querySelector(selector) : null;
      const rawBox = el ? el.getBoundingClientRect().toJSON() : null;
      const needsScroll =
        Boolean(selector) &&
        (!rawBox ||
          rawBox.width === 0 ||
          rawBox.height === 0 ||
          rawBox.top < 0 ||
          rawBox.left < 0 ||
          rawBox.bottom > innerHeight ||
          rawBox.right > innerWidth);
      if (!needsScroll) {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, fontCap))]);
      }
      const box = selector ? (document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null) : null;
      return {
        box,
        needsScroll,
        initialScrollX,
        initialScrollY,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        innerWidth,
        innerHeight,
        scrollHeight: document.documentElement.scrollHeight,
        brokeOnChurn: false,
      };
    },
    { selector: selector || null, fontCap: Math.min(150, remaining()) },
  );
  if (state.needsScroll) {
    await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout: remaining() });
    const after = await page.evaluate(
      async ({ selector, fontCap }) => {
        await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, fontCap))]);
        if (document.visibilityState === "visible") {
          await Promise.race([
            new Promise((r) => requestAnimationFrame(() => r())),
            new Promise((r) => setTimeout(r, 32)),
          ]);
        }
        const el = document.querySelector(selector);
        return {
          box: el ? el.getBoundingClientRect().toJSON() : null,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollHeight: document.documentElement.scrollHeight,
        };
      },
      { selector, fontCap: Math.min(150, remaining()) },
    );
    state = { ...state, ...after };
  }
  return state;
}

async function settleFull(page, selector, remaining) {
  const initial = await page.evaluate(() => ({
    initialScrollX: window.scrollX,
    initialScrollY: window.scrollY,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
  }));
  if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout: remaining() });
  else if (
    await page.evaluate(
      () => !document.body.innerText.trim() || /^(loading|加载中|please wait)/i.test(document.body.innerText),
    )
  )
    await page.waitForLoadState("networkidle", { timeout: Math.min(600, remaining()) }).catch(() => {});
  const settled = await page.evaluate(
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
      const box = selector ? (document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null) : null;
      return {
        box,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        scrollHeight: document.documentElement.scrollHeight,
        brokeOnChurn,
      };
    },
    { selector, cap: Math.min(selector ? 250 : 600, remaining()), quiet: selector ? 50 : 100 },
  );
  return { ...initial, ...settled };
}

async function measure(page, band, fullPage, request, remaining, timings) {
  const { originX: x, originY: y, capW: width, capH: height } = band;
  const start = performance.now();
  const isFullViewport =
    !fullPage &&
    !request.selector &&
    x === 0 &&
    y === 0 &&
    width === request.viewport.width &&
    height === request.viewport.height;
  const shot = {
    fullPage,
    clip: fullPage || isFullViewport ? undefined : { x, y, width, height },
    animations: "disabled",
    caret: "hide",
  };
  const stripe = fullPage ? Math.max(1, Math.floor(245000 / width)) : height;
  // 1. Collect DOM geometry BEFORE Frame 1 / BASE_FRAME_STYLE so transition-all SVGs/images
  //    and live page layout never see temporary capture styles during DOM read.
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
  // 2. Capture Frame 1 (rendered pixels).
  band.fullPng = await page.screenshot({ ...shot, timeout: remaining() });
  const imgW = band.fullPng.readUInt32BE(16),
    imgH = band.fullPng.readUInt32BE(20);
  Object.assign(band, { imgW, imgH });
  const scale = imgH / height;
  // 3. Inject BASE_FRAME_STYLE (Playwright utility stylesheet) -> capture Frame 2 -> guaranteed cleanup.
  const base = await page.screenshot({ ...shot, style: BASE_FRAME_STYLE, timeout: remaining() });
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
        [{ ...local, imgW, nodes, imgH: a.info.height, fullRaw: a.data, baseRaw: b.data }],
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

export async function captureAttachedPage(page, request = {}, remaining) {
  const deadline = request.deadline ?? Date.now() + (request.budgetMs ?? 20000);
  const getRemaining =
    remaining ??
    (() => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw Error("Inspection deadline exceeded");
      return ms;
    });
  const selector = request.selector || undefined;
  const attached = request.attached !== false;
  const start = performance.now();
  const state = attached
    ? await settleAttached(page, selector, getRemaining)
    : await settleFull(page, selector, getRemaining);
  const { box, scrollX, scrollY, initialScrollX, initialScrollY, innerWidth, innerHeight, scrollHeight, brokeOnChurn } =
    state;
  const pageVp = page.viewportSize?.();
  const viewport = request.viewport ?? pageVp ?? { width: innerWidth, height: innerHeight };
  const effectiveRequest = {
    ...request,
    url: request.url ?? page.url(),
    selector,
    viewport,
  };
  const timings = { settleMs: performance.now() - start, dualCaptureMs: 0, measureMs: 0, brokeOnChurn };
  let maskedFixedHandle = null;
  let didScroll = scrollX !== initialScrollX || scrollY !== initialScrollY;
  try {
    if (effectiveRequest.fullPage && !selector) {
      const single = scrollHeight <= 8000;
      const bands = [];
      let snapshot;
      const height = single
        ? scrollHeight
        : Math.min(viewport.height, Math.max(1, Math.floor(460000 / viewport.width)));
      const step = height - Math.min(64, Math.floor(height / 4));
      for (let top = 0; ; top += step) {
        getRemaining();
        const y = Math.min(top, scrollHeight - height);
        let scroll = 0;
        if (!single) {
          didScroll = true;
          if (bands.length === 1 && !maskedFixedHandle) {
            maskedFixedHandle = await page.evaluateHandle(() => {
              const saved = [];
              for (const el of document.querySelectorAll("*")) {
                if (["fixed", "sticky"].includes(getComputedStyle(el).position)) {
                  saved.push([
                    el,
                    el.style.getPropertyValue("visibility"),
                    el.style.getPropertyPriority("visibility"),
                  ]);
                  el.style.setProperty("visibility", "hidden", "important");
                }
              }
              return saved;
            });
          }
          scroll = await page.evaluate(async (targetY) => {
            window.scrollTo({ top: targetY, left: 0, behavior: "instant" });
            if (document.visibilityState === "visible") {
              await Promise.race([
                new Promise((r) => requestAnimationFrame(() => r())),
                new Promise((r) => setTimeout(r, 32)),
              ]);
            }
            return window.scrollY;
          }, y);
        }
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
            ...effectiveRequest,
            scrollHeight,
            scanHeight: scrollHeight,
            captureMode: single ? "full-page" : "full-page-banded",
          },
          getRemaining,
          timings,
        );
        if (snapshot) {
          snapshot.meta.bands.push(part.meta.bands[0]);
          snapshot.measurements.push(...part.measurements);
        } else snapshot = part;
        if (!part.measurements.length && !(effectiveRequest.mode === "full" && !bands.length)) delete band.fullPng;
        bands.push(band);
        if (!single) global.gc?.();
        if (y + height >= scrollHeight) break;
      }
      return { snapshot, bands, timings, viewport };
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
      { ...effectiveRequest, scrollHeight, captureMode: box ? "selector" : "viewport" },
      getRemaining,
      timings,
    );
    return { snapshot, bands: [band], timings, viewport };
  } finally {
    if (maskedFixedHandle) {
      await page
        .evaluate((saved) => {
          for (const [el, prevVal, prevPrio] of saved) {
            if (prevVal) el.style.setProperty("visibility", prevVal, prevPrio);
            else el.style.removeProperty("visibility");
          }
        }, maskedFixedHandle)
        .catch(() => {});
      await maskedFixedHandle.dispose().catch(() => {});
    }
    if (attached && didScroll) {
      await page
        .evaluate(
          ({ x, y }) => window.scrollTo({ left: x, top: y, behavior: "instant" }),
          { x: initialScrollX, y: initialScrollY },
        )
        .catch(() => {});
    }
  }
}

export async function capturePage(page, request, remaining) {
  return captureAttachedPage(page, { ...request, attached: false }, remaining);
}
