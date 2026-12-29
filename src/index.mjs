import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sampleOptions } from "./config.mjs";
import { PROFILES } from "./calibrate.mjs";

export async function sweepSite(originUrl, options) {
  const { sweepSite: run } = await import("./sweep.mjs");
  return run(originUrl, options);
}

export async function writeSweepHtmlReport(summary, outDir) {
  const { writeSweepHtmlReport: run } = await import("./report-html.mjs");
  return run(summary, outDir);
}

function parseViewport(viewport) {
  if (viewport === undefined) return undefined;
  if (typeof viewport === "string") {
    const [, w, h] = /^(\d+)x(\d+)$/i.exec(viewport) ?? [];
    viewport = { width: Number(w), height: Number(h) };
  }
  if (![viewport?.width, viewport?.height].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid viewport");
  return viewport;
}

function validateCommonOptions(options = {}) {
  const mode = options.mode ?? "fast";
  const profile = options.profile ?? options.policy?.profile ?? "geometry";
  const budgetMs = options.budgetMs ?? options.timeoutMs ?? 20000;
  if (!["fast", "escalate", "full"].includes(mode)) throw Error("Invalid mode");
  if (!PROFILES.includes(profile)) throw Error("Invalid profile");
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw Error("Invalid budget");
  return { mode, profile, budgetMs };
}

function validateCdpEndpoint(endpoint, allowRemoteCdp = false) {
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw Error("Invalid CDP endpoint URL");
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol))
    throw Error(`Unsupported CDP endpoint protocol: ${parsed.protocol}`);
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  if (!isLoopback && !allowRemoteCdp) {
    throw Error(
      `Refusing non-loopback CDP endpoint "${parsed.origin}" (only 127.0.0.1, localhost, and [::1] are allowed by default; pass --allow-remote-cdp to override)`,
    );
  }
  return parsed;
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp("^" + escaped + "$");
}

async function formatTabList(pages) {
  const rows = await Promise.all(
    pages.map(async (p) => {
      const title = await p.title().catch(() => "");
      let origin = "";
      try {
        origin = new URL(p.url()).origin;
      } catch {
        origin = "(unknown origin)";
      }
      return `  - "${title || "(untitled)"}" (${origin})`;
    }),
  );
  return rows.join("\n");
}

async function selectCdpPage(browser, tabUrl) {
  const candidates = browser
    .contexts()
    .flatMap((ctx) => ctx.pages())
    .filter((p) => {
      if (p.isClosed()) return false;
      const u = p.url();
      return /^https?:\/\//i.test(u) && !/^devtools:|^chrome-extension:|^chrome:/i.test(u);
    });
  if (!candidates.length) throw Error("No open http(s):// tabs found on CDP endpoint");
  if (tabUrl) {
    const matcher = globToRegExp(tabUrl);
    const matched = candidates.filter((p) => matcher.test(p.url()));
    if (matched.length === 1) return matched[0];
    if (!matched.length)
      throw Error(`No open tab matched --tab-url "${tabUrl}". Open tabs:\n${await formatTabList(candidates)}`);
    throw Error(
      `Multiple tabs matched --tab-url "${tabUrl}". Narrow the glob:\n${await formatTabList(matched)}`,
    );
  }
  if (candidates.length === 1) return candidates[0];
  const vis = await Promise.all(
    candidates.map(async (p) => ({
      page: p,
      visible: await p.evaluate(() => document.visibilityState === "visible").catch(() => false),
    })),
  );
  const visible = vis.filter((v) => v.visible).map((v) => v.page);
  if (visible.length === 1) return visible[0];
  throw Error(
    `Multiple open tabs found on CDP endpoint. Pass --tab-url <glob> to select one:\n${await formatTabList(candidates)}`,
  );
}

async function detachCdpBrowser(browser) {
  // Playwright's CDP Browser does not expose disconnect(); close() on connectOverCDP tears down
  // only the WebSocket transport without closing the remote browser process or any open tabs.
  if (typeof browser?.disconnect === "function") await browser.disconnect();
  else if (typeof browser?.close === "function") await browser.close();
}

async function resolveValidatedCdpEndpoint(endpoint, allowRemoteCdp, remaining) {
  const parsed = validateCdpEndpoint(endpoint, allowRemoteCdp);
  if (allowRemoteCdp || parsed.protocol === "ws:" || parsed.protocol === "wss:") return endpoint;
  const versionUrl = new URL("/json/version", parsed.origin);
  const res = await fetch(versionUrl, {
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(100, remaining())),
  });
  if (!res.ok) throw Error(`CDP endpoint discovery failed with HTTP ${res.status}`);
  const meta = await res.json();
  if (typeof meta?.webSocketDebuggerUrl !== "string" || !meta.webSocketDebuggerUrl)
    throw Error("CDP endpoint /json/version did not return webSocketDebuggerUrl");
  validateCdpEndpoint(meta.webSocketDebuggerUrl, false);
  return meta.webSocketDebuggerUrl;
}

export async function inspectCdp(endpoint, options = {}) {
  const started = performance.now();
  validateCdpEndpoint(endpoint, Boolean(options.allowRemoteCdp));
  const { mode, profile, budgetMs } = validateCommonOptions(options);
  if (options.url) {
    throw Error(
      "Cannot combine --cdp with a target URL; --cdp attaches non-destructively to an open tab (use --tab-url <glob> to select a tab)",
    );
  }
  const deadline = Date.now() + budgetMs;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw Error("Inspection deadline exceeded");
    return ms;
  };
  const preload = Promise.all([import("./capture.mjs"), import("./calibrate.mjs"), import("./crops.mjs")]);
  const { chromium } = await import("playwright");
  const connectStart = performance.now();
  const targetEndpoint = await resolveValidatedCdpEndpoint(endpoint, Boolean(options.allowRemoteCdp), remaining);
  const browser = await chromium.connectOverCDP(targetEndpoint, { timeout: remaining() });
  await preload;
  try {
    const page = await selectCdpPage(browser, options.tabUrl);
    const connectMs = performance.now() - connectStart;
    const response = await auditPage(page, {
      ...options,
      cdpScan: true,
      url: page.url(),
      mode,
      profile,
      deadline,
      attached: true,
      navMs: 0,
    });
    response.metrics.connectMs = connectMs;
    response.metrics.durationMs = performance.now() - started;
    try {
      const { recordInspection } = await import("./hook-state.mjs");
      const safeUrl = (() => {
        try {
          const u = new URL(response.url);
          return u.origin + u.pathname;
        } catch {
          return response.url;
        }
      })();
      recordInspection({ ...response, url: safeUrl }, options.cwd ?? process.cwd());
    } catch {
      // An unavailable state directory must not invalidate a completed measurement.
    }
    return response;
  } finally {
    await detachCdpBrowser(browser).catch(() => {});
  }
}

export async function auditPage(page, options = {}) {
  if (!page || typeof page.evaluate !== "function" || typeof page.screenshot !== "function")
    throw TypeError("auditPage requires a Playwright Page instance");
  const start = performance.now();
  const { mode, profile, budgetMs } = validateCommonOptions(options);
  const viewportOpt = parseViewport(options.viewport);
  const deadline = options.deadline ?? Date.now() + budgetMs;
  const controller = options.signal ? null : new AbortController();
  const signal = options.signal ?? controller.signal;
  const remaining = () => {
    signal.throwIfAborted();
    const ms = deadline - Date.now();
    if (ms <= 0) throw Error("Inspection deadline exceeded");
    return ms;
  };
  const timer = controller
    ? setTimeout(() => controller.abort(Error("Inspection deadline exceeded")), remaining())
    : null;
  try {
    const [{ captureAttachedPage }, { calibrateSnapshot, validateWaivers }, { createCropStore }] =
      await Promise.all([import("./capture.mjs"), import("./calibrate.mjs"), import("./crops.mjs")]);
    const { policy, waivers } = options;
    validateWaivers(waivers ?? []);
    remaining();
    const url = options.url ?? page.url();
    const { snapshot, bands, timings, viewport } = await captureAttachedPage(
      page,
      {
        ...options,
        url,
        viewport: viewportOpt,
        mode,
        profile,
        deadline,
        attached: options.attached !== false,
      },
      remaining,
    );
    if (options.onCaptured) await options.onCaptured({ page, snapshot, bands, timings, viewport });
    remaining();
    const dumpPath = options.dumpSnapshotPath ?? options.dumpSnapshot;
    if (dumpPath) await writeFile(resolve(dumpPath), JSON.stringify(snapshot));
    const effectivePolicy = profile ? { ...(policy ?? {}), profile } : policy;
    let report = calibrateSnapshot(snapshot, effectivePolicy, waivers);
    const cropOpts = {
      outDir: options.outDir && resolve(options.outDir),
      noCrops: options.noCrops,
      maxLoupeTokens: policy?.dfm?.maxLoupeTokens,
      loupeOuterTicks: policy?.optical?.loupeOuterTicks,
    };
    let store = await createCropStore(bands, report, mode === "fast" ? cropOpts : { ...cropOpts, noCrops: true });

    let cropMs = store.cropMs;
    const usage = { apiCalls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    if (mode !== "fast") {
      const { runEscalation, applyEscalation } = await import("./escalate.mjs");
      remaining();
      const patch = await runEscalation(report, store, {
        ...options,
        url,
        viewport,
        mode,
        profile,
        deadline,
        primaryBand: bands[0],
        signal,
      });
      Object.assign(usage, patch.usage);
      report = applyEscalation(report, patch);
      store = await createCropStore(bands, report, cropOpts);
      cropMs += store.cropMs;
    }
    remaining();
    for (const item of report.drc.violations) {
      const path = store.getDrcCrop(item.id)?.cropPath;
      if (path) item.cropPath = path;
    }
    if (report.drc.violations.length || report.dfm.needs_review.length) {
      try {
        const sampling = options.sampling ?? sampleOptions(options);
        if (sampling.recordSamples) {
          const { recordSamples } = await import("./samples.mjs");
          const source = options.hookScan ? "hook" : options.cdpScan ? "cdp" :
            options.sweepScan ? "sweep" : options.attached === false ? "inspect" : "auditPage";
          await recordSamples({ dir: sampling.samplesDir, source, profile, url, viewport, bands, snapshot, report, store });
        }
      } catch {
        // Optional local evidence must never change the inspection verdict.
      }
    }
    for (const band of bands) delete band.fullPng;
    const { pngBuffer, ...strip } = store.loupeStrip ?? {};
    const launchMs = options.launchMs ?? 0;
    const navMs = options.navMs ?? 0;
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
        durationMs: performance.now() - start + launchMs + navMs,
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function inspectUrl(url, options = {}) {
  const started = performance.now();
  new URL(url);
  const viewport = parseViewport(options.viewport ?? "1280x800");
  const { mode, profile, budgetMs } = validateCommonOptions(options);
  const dumpPath = options.dumpSnapshotPath ?? options.dumpSnapshot;
  const request = {
    ...options,
    sampling: sampleOptions(options),
    sampleConfig: undefined,
    url,
    viewport,
    mode,
    profile,
    deadline: Date.now() + budgetMs,
    outDir: options.outDir && resolve(options.outDir),
    dumpSnapshot: dumpPath && resolve(dumpPath),
  };
  let response;
  if (options.useDaemon !== false && !options.noDaemon && !options.judge && !options.fetcher) {
    const { daemonRequest } = await import("./daemon-client.mjs");
    response = await daemonRequest("inspect", request);
  } else response = await inspectLocal(request);
  try {
    const { recordInspection } = await import("./hook-state.mjs");
    recordInspection(response, options.cwd ?? process.cwd());
  } catch {
    // An unavailable state directory must not invalidate a completed measurement.
  }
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
  const { url, viewport, deadline } = request;
  const { signal } = controller;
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
    const { validateWaivers } = await import("./calibrate.mjs");
    validateWaivers(request.waivers ?? []);
    remaining();
    context = await browser.newContext({
      viewport,
      deviceScaleFactor: 2,
      bypassCSP: true,
      serviceWorkers: request.hookScan ? "block" : "allow",
    });
    if (request.hookScan) {
      // The dev server may respond differently to Chromium than to the HTML probe.
      // Playwright's route.continue follows redirects without re-running the handler.
      await context.route("**/*", async (route) => {
        try {
          const req = route.request();
          if (!req.isNavigationRequest()) return await route.continue();
          const target = new URL(req.url());
          if (target.origin !== new URL(url).origin || /^\/(login|signin|oauth)(\/|$)/i.test(target.pathname))
            return await route.abort();
          const response = await route.fetch({ maxRedirects: 0, timeout: remaining() });
          if (!response.ok() || !/^text\/html(?:;|$)/i.test(response.headers()["content-type"] ?? ""))
            return await route.abort();
          await route.fulfill({ response });
        } catch {
          await route.abort().catch(() => {});
        }
      });
    }
    remaining();
    const page = await context.newPage();
    const nav = performance.now();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: remaining() });
    const navMs = performance.now() - nav;
    return await auditPage(page, {
      ...request,
      url,
      viewport,
      attached: false,
      signal,
      launchMs,
      navMs,
      onCaptured: async ({ page: capturedPage }) => {
        if (request.hookScan && new URL(capturedPage.url()).pathname !== new URL(url).pathname)
          throw Error("Unexpected hook navigation");
        await close();
      },
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", close);
    await close();
  }
}
