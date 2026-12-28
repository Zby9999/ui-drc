import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function inspectUrl(url, options = {}) {
  const started = performance.now();
  new URL(url);
  let { viewport = "1280x800", mode = "fast", budgetMs = options.timeoutMs ?? 20000 } = options;
  if (typeof viewport === "string") {
    const [, w, h] = /^(\d+)x(\d+)$/i.exec(viewport) ?? [];
    viewport = { width: Number(w), height: Number(h) };
  }
  if (![viewport.width, viewport.height].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid viewport");
  if (!["fast", "escalate", "full"].includes(mode)) throw Error("Invalid mode");
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw Error("Invalid budget");
  const request = {
    ...options,
    url,
    viewport,
    mode,
    deadline: Date.now() + budgetMs,
    outDir: options.outDir && resolve(options.outDir),
    dumpSnapshot: options.dumpSnapshot && resolve(options.dumpSnapshot),
  };
  let response;
  if (options.useDaemon !== false && !options.noDaemon && !options.judge && !options.fetcher) {
    const { daemonRequest } = await import("./daemon-client.mjs");
    response = await daemonRequest("inspect", request);
  } else response = await inspectLocal(request);
  response.metrics.durationMs = performance.now() - started;
  return response;
}

export function childEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(PATH|HOME|USER|LANG|TMPDIR|DISPLAY|XDG_RUNTIME_DIR|PLAYWRIGHT_BROWSERS_PATH|UI_DRC_IDLE_MS|UI_DRC_RUNTIME_DIR)$/.test(
        k,
      ),
    ),
  );
}
export async function launchBrowser(timeout = 30000) {
  const { chromium } = await import("playwright");
  return chromium.launch({ env: childEnv(), timeout });
}
export async function inspectLocal(request) {
  const start = performance.now();
  const browser = await launchBrowser(Math.max(1, request.deadline - Date.now()));
  try {
    return await inspectWithBrowser(browser, request, new AbortController(), performance.now() - start);
  } finally {
    await browser.close();
  }
}
export async function inspectWithBrowser(browser, request, controller, launchMs = 0) {
  const { url, viewport, mode, policy, waivers, dumpSnapshot, deadline } = request;
  const { signal } = controller;
  const start = performance.now();
  const remaining = () => {
    signal.throwIfAborted();
    const ms = deadline - Date.now();
    if (ms <= 0) throw Error("Inspection deadline exceeded");
    return ms;
  };
  const timer = setTimeout(() => controller.abort(Error("Inspection deadline exceeded")), remaining());
  let context, closing;
  const close = () => {
    if (context) closing ??= context.close().catch(() => {});
    return closing;
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    const [{ capturePage }, { calibrateSnapshot, validateWaivers }, { createCropStore }] = await Promise.all([
      import("./capture.mjs"),
      import("./calibrate.mjs"),
      import("./crops.mjs"),
    ]);
    validateWaivers(waivers ?? []);
    remaining();
    context = await browser.newContext({ viewport, deviceScaleFactor: 2, bypassCSP: true });
    remaining();
    const page = await context.newPage();
    const nav = performance.now();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: remaining() });
    const navMs = performance.now() - nav;
    const { snapshot, bands, timings } = await capturePage(page, request, remaining);
    await close();
    remaining();
    if (dumpSnapshot) await writeFile(dumpSnapshot, JSON.stringify(snapshot));
    let report = calibrateSnapshot(snapshot, policy, waivers);
    const opts = {
      outDir: request.outDir,
      noCrops: request.noCrops,
      maxLoupeTokens: policy?.dfm?.maxLoupeTokens,
      loupeOuterTicks: policy?.optical?.loupeOuterTicks,
    };
    let store = await createCropStore(bands, report, mode === "fast" ? opts : { ...opts, noCrops: true });
    let cropMs = store.cropMs;
    const usage = { apiCalls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    if (mode !== "fast") {
      const { runEscalation, applyEscalation } = await import("./escalate.mjs");
      remaining();
      const patch = await runEscalation(report, store, { ...request, primaryBand: bands[0], signal });
      Object.assign(usage, patch.usage);
      report = applyEscalation(report, patch);
      store = await createCropStore(bands, report, opts);
      cropMs += store.cropMs;
    }
    remaining();
    const { pngBuffer, ...strip } = store.loupeStrip ?? {};
    return {
      ...report,
      url,
      viewport,
      dfm: { ...report.dfm, loupeStrip: pngBuffer ? strip : null },
      metrics: {
        peakRssMB: process.resourceUsage().maxRSS / 1024,
        ...timings,
        navMs,
        launchMs,
        cropMs,
        ...usage,
        durationMs: performance.now() - start + launchMs,
      },
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    await close();
  }
}
