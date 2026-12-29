import { sampleOptions } from "./config.mjs";
import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { posix, relative, resolve, sep } from "node:path";
import { PROFILES } from "./calibrate.mjs";

const DANGEROUS_PATH_RE =
  /(?:^|\/)(logout|signout|sign-out|log-out|delete|remove|destroy|revoke|unsubscribe|deactivate)(?:\/|$)/i;
const DANGEROUS_QUERY_RE =
  /(?:^|[?&])(?:action|op|cmd|do|method)?=?(?:logout|signout|sign-out|log-out|delete|remove)(?:&|$)/i;
const BINARY_EXT_RE =
  /\.(?:pdf|zip|tar|gz|tgz|bz2|xz|rar|7z|png|jpe?g|gif|webp|svg|ico|avif|bmp|tiff?|mp4|webm|mov|avi|mkv|mp3|wav|ogg|flac|m4a|woff2?|ttf|otf|eot|exe|dmg|pkg|deb|rpm|apk|msi|iso|bin|doc|docx|xls|xlsx|ppt|pptx|csv|xml|json|rss|atom|wasm|map)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_ID_RE = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{8,}$/i;

export function normalizePathname(pathname = "/") {
  const collapsed = pathname.replace(/\/{2,}/g, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) return collapsed.slice(0, -1);
  return collapsed || "/";
}

export function sanitizeUrl(rawUrl) {
  const u = new URL(rawUrl);
  return `${u.origin}${normalizePathname(u.pathname)}`;
}

export function routeTemplate(pathname = "/") {
  const norm = normalizePathname(pathname);
  if (norm === "/") return "/";
  const parts = norm.slice(1).split("/");
  const mapped = parts.map((seg, idx) => {
    if (/^\d+$/.test(seg)) return ":id";
    if (UUID_RE.test(seg) || HEX_ID_RE.test(seg)) return ":id";
    if (DATE_RE.test(seg)) return ":date";
    if (idx >= 1) {
      if ((/\d/.test(seg) && /[a-z]/i.test(seg)) || /[-_]/.test(seg) || seg.length >= 24) return ":slug";
    }
    return seg;
  });
  return "/" + mapped.join("/");
}

function isUnsafeHref(rawHref) {
  if (!rawHref) return true;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  if (/^(?:mailto|tel|javascript|data|blob|ftp|about|file):/i.test(trimmed)) return true;
  return false;
}

function safeDecodeURIComponent(str) {
  let cur = str;
  for (let i = 0; i < 2; i++) {
    try {
      const decoded = decodeURIComponent(cur);
      if (decoded === cur) break;
      cur = decoded;
    } catch {
      break;
    }
  }
  return cur;
}

export function isUnsafeUrl(urlObj) {
  if (!["http:", "https:"].includes(urlObj.protocol)) return true;
  const pathname = normalizePathname(safeDecodeURIComponent(urlObj.pathname));
  if (DANGEROUS_PATH_RE.test(pathname)) return true;
  if (urlObj.search) {
    const decodedSearch = safeDecodeURIComponent(urlObj.search);
    if (DANGEROUS_QUERY_RE.test(urlObj.search) || DANGEROUS_QUERY_RE.test(decodedSearch)) return true;
  }
  if (BINARY_EXT_RE.test(pathname)) return true;
  return false;
}

function decodeHtmlEntities(str) {
  return str
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'");
}

function extractAnchorHrefs(html) {
  const hrefs = [];
  const anchorRe = /<a\b([^>]*)>/gi;
  let match;
  while ((match = anchorRe.exec(html)) !== null) {
    const attrs = match[1];
    if (/\bdownload(?:\s*=|\s|$)/i.test(attrs)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    if (!hrefMatch) continue;
    const raw = decodeHtmlEntities(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "");
    if (!isUnsafeHref(raw)) hrefs.push(raw);
  }
  return hrefs;
}

function parseSitemapUrls(xml, origin) {
  const urls = [];
  const locRe = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m;
  while ((m = locRe.exec(xml)) !== null) {
    const raw = decodeHtmlEntities(m[1].trim());
    try {
      const u = new URL(raw, origin);
      if (u.origin !== origin) continue;
      if (isUnsafeUrl(u)) continue;
      u.hash = "";
      urls.push(u.href);
    } catch {
      // Ignore malformed sitemap <loc> entries.
    }
  }
  return urls;
}

function normalizeGlobList(input) {
  if (!input) return [];
  const arr = Array.isArray(input) ? input : [input];
  return arr
    .flatMap((item) => String(item).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesAnyGlob(pathname, sanitizedUrl, globs) {
  return globs.some((pattern) => {
    const target = /^https?:\/\//i.test(pattern) ? sanitizedUrl : pathname;
    return posix.matchesGlob(target, pattern);
  });
}

function parseViewportOne(vp) {
  if (typeof vp === "string") {
    const m = /^(\d+)x(\d+)$/i.exec(vp.trim());
    if (!m) throw Error(`Invalid viewport: ${vp}`);
    vp = { width: Number(m[1]), height: Number(m[2]) };
  }
  if (![vp?.width, vp?.height].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("Invalid viewport");
  return { width: vp.width, height: vp.height };
}

function parseViewports(opts) {
  const raw = opts.viewports ?? opts.viewport ?? "1280x800";
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [raw];
  if (!items.length) throw Error("Invalid viewport");
  const seen = new Set();
  const parsed = [];
  for (const item of items) {
    const vp = parseViewportOne(item);
    const key = `${vp.width}x${vp.height}`;
    if (seen.has(key)) continue;
    seen.add(key);
    parsed.push(vp);
  }
  return parsed;
}

function parsePositiveInt(value, fallback, name) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw Error(`Invalid ${name}`);
  return n;
}

function loadStorageState(input) {
  if (!input) return { state: undefined, cookieHeaderFor: () => undefined };
  let state;
  if (typeof input === "string") {
    const absPath = resolve(input);
    const st = statSync(absPath);
    if ((st.mode & 0o004) !== 0) {
      process.stderr.write(
        "[ui-drc] Warning: --storage-state file is world-readable (chmod 600 recommended).\n",
      );
    }
    try {
      state = JSON.parse(readFileSync(absPath, "utf8"));
    } catch {
      throw Error("Invalid storageState JSON file");
    }
  } else if (typeof input === "object") {
    state = input;
  } else {
    throw TypeError("Invalid storageState");
  }
  if (!state || typeof state !== "object" || Array.isArray(state))
    throw Error("Invalid storageState JSON object");

  const cookies = Array.isArray(state.cookies) ? state.cookies : [];
  const cookieHeaderFor = (urlObj) => {
    if (!cookies.length) return undefined;
    const nowSec = Date.now() / 1000;
    const host = urlObj.hostname.toLowerCase();
    const pathname = urlObj.pathname || "/";
    const isHttps = urlObj.protocol === "https:";
    const pairs = [];
    for (const c of cookies) {
      if (!c || typeof c.name !== "string" || typeof c.value !== "string") continue;
      if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) continue;
      if (c.secure && !isHttps) continue;
      const domain = String(c.domain ?? "").toLowerCase();
      if (!domain) continue;
      const hostMatch = domain.startsWith(".")
        ? host === domain.slice(1) || host.endsWith(domain)
        : host === domain;
      if (!hostMatch) continue;
      const cookiePath = c.path || "/";
      const pathMatch =
        cookiePath === "/" ||
        pathname === cookiePath ||
        (cookiePath.endsWith("/") ? pathname.startsWith(cookiePath) : pathname.startsWith(cookiePath + "/"));
      if (!pathMatch) continue;
      pairs.push(`${c.name}=${c.value}`);
    }
    return pairs.length ? pairs.join("; ") : undefined;
  };
  return { state, cookieHeaderFor };
}

function buildExplicitRoutes(originUrl, opts, includeGlobs, excludeGlobs, maxPages) {
  const rawEntries = [];
  if (opts.urlsFile) {
    const content = readFileSync(resolve(opts.urlsFile), "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      rawEntries.push(trimmed);
    }
  }
  if (opts.urls) {
    const items = Array.isArray(opts.urls) ? opts.urls : String(opts.urls).split(",");
    for (const item of items) {
      const trimmed = String(item).trim();
      if (trimmed) rawEntries.push(trimmed);
    }
  }
  const base = originUrl ? new URL(originUrl) : null;
  const seen = new Set();
  const selected = [];
  let skippedUrls = 0;
  for (const entry of rawEntries) {
    const u = base ? new URL(entry, base) : new URL(entry);
    if (!["http:", "https:"].includes(u.protocol)) {
      skippedUrls += 1;
      continue;
    }
    u.hash = "";
    const pathname = normalizePathname(u.pathname);
    const sanitized = `${u.origin}${pathname}`;
    if (seen.has(sanitized)) continue;
    if (includeGlobs.length && !matchesAnyGlob(pathname, sanitized, includeGlobs)) {
      skippedUrls += 1;
      continue;
    }
    if (excludeGlobs.length && matchesAnyGlob(pathname, sanitized, excludeGlobs)) {
      skippedUrls += 1;
      continue;
    }
    seen.add(sanitized);
    selected.push({
      navUrl: u.href,
      sanitizedUrl: sanitized,
      pathname,
      template: routeTemplate(pathname),
    });
    if (selected.length >= maxPages) break;
  }
  return {
    routes: selected,
    discovery: {
      mode: "explicit",
      discoveredUrls: rawEntries.length,
      selectedUrls: selected.length,
      collapsedByTemplate: 0,
      skippedUrls,
      sitemapUsed: false,
    },
  };
}

async function discoverAutoRoutes(originUrl, { maxPages, maxPerTemplate, includeGlobs, excludeGlobs, cookieHeaderFor }) {
  const startUrl = new URL(originUrl);
  if (!["http:", "https:"].includes(startUrl.protocol)) throw Error("Invalid origin URL");
  startUrl.hash = "";
  const origin = startUrl.origin;

  let sitemapUsed = false;
  const sitemapSeeds = [];
  try {
    const res = await fetch(`${origin}/sitemap.xml`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(500),
    });
    if (res.ok) {
      const text = await res.text();
      const parsed = parseSitemapUrls(text, origin);
      if (parsed.length) {
        sitemapUsed = true;
        sitemapSeeds.push(...parsed);
      }
    }
  } catch {
    // Missing or slow /sitemap.xml falls back cleanly to BFS.
  }

  // Shallow read-only same-origin BFS extracting ONLY <a href> links.
  const maxDepth = 2;
  const maxFetches = Math.max(maxPages * 3, 48);
  const visitedFetch = new Set();
  const discoveredOrder = [];
  const discoveredSet = new Set();
  let skippedUrls = 0;

  const enqueueCandidate = (rawUrl, depth, queue) => {
    let u;
    try {
      u = new URL(rawUrl, origin);
    } catch {
      skippedUrls += 1;
      return;
    }
    if (u.origin !== origin) {
      skippedUrls += 1;
      return;
    }
    if (isUnsafeUrl(u)) {
      skippedUrls += 1;
      return;
    }
    u.hash = "";
    const pathname = normalizePathname(u.pathname);
    const sanitized = `${u.origin}${pathname}`;
    if (!discoveredSet.has(sanitized)) {
      discoveredSet.add(sanitized);
      discoveredOrder.push({ navUrl: u.href, sanitizedUrl: sanitized, pathname });
    }
    if (depth < maxDepth && !visitedFetch.has(sanitized)) {
      queue.push({ navUrl: u.href, sanitizedUrl: sanitized, depth });
    }
  };

  const queue = [];
  enqueueCandidate(startUrl.href, 0, queue);
  for (const seed of sitemapSeeds) enqueueCandidate(seed, 1, queue);

  let fetchedCount = 0;
  while (queue.length && fetchedCount < maxFetches) {
    const current = queue.shift();
    if (visitedFetch.has(current.sanitizedUrl)) continue;
    visitedFetch.add(current.sanitizedUrl);
    fetchedCount += 1;
    try {
      const u = new URL(current.navUrl);
      const cookie = cookieHeaderFor(u);
      const res = await fetch(u.href, {
        method: "GET",
        redirect: "manual",
        headers: cookie ? { cookie } : undefined,
        signal: AbortSignal.timeout(1500),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (loc) {
          try {
            const dest = new URL(loc, u);
            if (dest.origin !== origin || isUnsafeUrl(dest)) {
              const idx = discoveredOrder.findIndex((r) => r.sanitizedUrl === current.sanitizedUrl);
              if (idx >= 0) discoveredOrder.splice(idx, 1);
              skippedUrls += 1;
              continue;
            }
            enqueueCandidate(dest.href, current.depth + 1, queue);
          } catch {
            skippedUrls += 1;
          }
        }
        continue;
      }
      if (!res.ok) continue;
      const ct = res.headers.get("content-type") ?? "";
      if (!/text\/html|application\/xhtml\+xml/i.test(ct)) continue;
      const html = await res.text();
      for (const href of extractAnchorHrefs(html)) {
        let resolved;
        try {
          resolved = new URL(href, u).href;
        } catch {
          skippedUrls += 1;
          continue;
        }
        enqueueCandidate(resolved, current.depth + 1, queue);
      }
    } catch {
      // Ignore transient discovery fetch errors; page still stays eligible if seeded.
    }
  }

  return selectWithTemplateBudget(discoveredOrder, {
    maxPages,
    maxPerTemplate,
    includeGlobs,
    excludeGlobs,
    sitemapUsed,
    skippedUrls,
  });
}

function selectWithTemplateBudget(candidates, { maxPages, maxPerTemplate, includeGlobs, excludeGlobs, sitemapUsed, skippedUrls }) {
  const templateCounts = new Map();
  const selected = [];
  let collapsedByTemplate = 0;
  let filteredOut = 0;

  for (const item of candidates) {
    if (includeGlobs.length && !matchesAnyGlob(item.pathname, item.sanitizedUrl, includeGlobs)) {
      filteredOut += 1;
      continue;
    }
    if (excludeGlobs.length && matchesAnyGlob(item.pathname, item.sanitizedUrl, excludeGlobs)) {
      filteredOut += 1;
      continue;
    }
    const template = routeTemplate(item.pathname);
    const count = templateCounts.get(template) ?? 0;
    if (count >= maxPerTemplate) {
      collapsedByTemplate += 1;
      continue;
    }
    templateCounts.set(template, count + 1);
    selected.push({ ...item, template });
    if (selected.length >= maxPages) break;
  }

  return {
    routes: selected,
    discovery: {
      mode: "auto",
      discoveredUrls: candidates.length,
      selectedUrls: selected.length,
      collapsedByTemplate,
      skippedUrls: skippedUrls + filteredOut,
      sitemapUsed,
    },
  };
}

class Semaphore {
  #available;
  #queue = [];
  constructor(limit) {
    this.#available = limit;
  }
  async acquire() {
    if (this.#available > 0) {
      this.#available -= 1;
      return;
    }
    await new Promise((resolve) => this.#queue.push(resolve));
  }
  release() {
    const next = this.#queue.shift();
    if (next) next();
    else this.#available += 1;
  }
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

function drcItemMagnitude(v) {
  const m = v?.measurements ?? {};
  for (const key of ["clipPx", "overlapPx", "overflowPx", "intrusionPx", "gapPx", "deltaPx"]) {
    if (typeof m[key] === "number" && Number.isFinite(m[key])) return Math.abs(m[key]);
  }
  if (typeof m.contrastRatio === "number" && m.contrastRatio > 0) return 10 / m.contrastRatio;
  return 1;
}

function screenSortOrder(a, b) {
  if (a.drcCount !== b.drcCount) return b.drcCount - a.drcCount;
  const aDrcMag = Math.max(0, ...(a.drc?.violations ?? []).map(drcItemMagnitude));
  const bDrcMag = Math.max(0, ...(b.drc?.violations ?? []).map(drcItemMagnitude));
  if (aDrcMag !== bDrcMag) return bDrcMag - aDrcMag;
  if (a.dfmCount !== b.dfmCount) return b.dfmCount - a.dfmCount;
  const aDfmScore = Math.max(0, ...(a.dfm?.needs_review ?? []).map((r) => Number(r.score) || 0));
  const bDfmScore = Math.max(0, ...(b.dfm?.needs_review ?? []).map((r) => Number(r.score) || 0));
  if (aDfmScore !== bDfmScore) return bDfmScore - aDfmScore;
  const aErr = a.status === "error" ? 1 : 0;
  const bErr = b.status === "error" ? 1 : 0;
  if (aErr !== bErr) return bErr - aErr;
  const urlCmp = a.url.localeCompare(b.url);
  if (urlCmp !== 0) return urlCmp;
  return a.viewportLabel.localeCompare(b.viewportLabel);
}

function toPosixRelative(rootDir, absPath) {
  if (!rootDir || !absPath) return null;
  const rel = relative(rootDir, absPath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}

function makeScreenId(index, pathname, viewportLabel) {
  const slug = pathname
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 28) || "home";
  return `s-${String(index + 1).padStart(2, "0")}-${slug}-${viewportLabel}`;
}

function redactErrorMessage(err) {
  const raw = String(err?.message ?? err ?? "Unknown error");
  return raw.replace(/https?:\/\/[^\s"'<>]+/gi, (matched) => {
    try {
      return sanitizeUrl(matched);
    } catch {
      return "[redacted-url]";
    }
  });
}

export async function sweepSite(originUrl, options = {}) {
  const started = performance.now();
  const profile = options.profile ?? options.policy?.profile ?? "geometry";
  if (!PROFILES.includes(profile)) throw Error("Invalid profile");
  const maxPages = parsePositiveInt(options.maxPages, 20, "max-pages");
  const maxPerTemplate = parsePositiveInt(options.maxPerTemplate, 2, "max-per-template");
  const rawConcurrency = parsePositiveInt(options.concurrency, 6, "concurrency");
  const concurrency = Math.max(1, Math.min(12, rawConcurrency));
  const sampling = sampleOptions(options);
  const perScreenBudgetMs = parsePositiveInt(options.budgetMs, 15000, "budget-ms");
  const viewports = parseViewports(options);
  const includeGlobs = normalizeGlobList(options.include);
  const excludeGlobs = normalizeGlobList(options.exclude);
  const hasExplicit = Boolean(options.urls || options.urlsFile);
  if (!hasExplicit && !originUrl) throw Error("sweep requires <originUrl> or --urls / --urls-file");

  const { state: storageState, cookieHeaderFor } = loadStorageState(options.storageState);

  const discoveryResult = hasExplicit
    ? buildExplicitRoutes(originUrl, options, includeGlobs, excludeGlobs, maxPages)
    : await discoverAutoRoutes(originUrl, {
        maxPages,
        maxPerTemplate,
        includeGlobs,
        excludeGlobs,
        cookieHeaderFor,
      });

  const htmlDir = options.htmlDir ? resolve(options.htmlDir) : null;
  const artifactsRoot = htmlDir ?? (options.outDir ? resolve(options.outDir) : null);
  const writeDiskArtifacts = Boolean(artifactsRoot && !options.noCrops);
  const shotsRoot = writeDiskArtifacts ? resolve(artifactsRoot, "shots") : null;
  const cropsRoot = writeDiskArtifacts ? resolve(artifactsRoot, "crops") : null;
  const saveAllShots = Boolean(options.saveAllShots);

  const { auditPage, launchBrowser } = await import("./index.mjs");
  const browser = await launchBrowser(30000);
  let screens = [];

  try {
    let routes = discoveryResult.routes;
    let discovery = discoveryResult.discovery;

    // CSR/SPA read-only fallback: if static HTML discovery found only the root page, inspect live <a href> once.
    if (!hasExplicit && routes.length === 1 && maxPages > 1) {
      const originObj = new URL(originUrl);
      const spaCtx = await browser.newContext({
        viewport: viewports[0],
        deviceScaleFactor: 2,
        bypassCSP: true,
        ...(storageState ? { storageState } : {}),
      });
      try {
        const spaPage = await spaCtx.newPage();
        await spaPage.goto(routes[0].navUrl, { waitUntil: "domcontentloaded", timeout: Math.min(5000, perScreenBudgetMs) });
        const domHrefs = await spaPage.evaluate(() =>
          Array.from(document.querySelectorAll("a[href]"))
            .filter((a) => !a.hasAttribute("download"))
            .map((a) => a.getAttribute("href") || ""),
        );
        if (domHrefs.length) {
          const candidates = [routes[0]];
          const seen = new Set([routes[0].sanitizedUrl]);
          let extraSkipped = 0;
          for (const rawHref of domHrefs) {
            if (isUnsafeHref(rawHref)) {
              extraSkipped += 1;
              continue;
            }
            let u;
            try {
              u = new URL(rawHref, originObj);
            } catch {
              extraSkipped += 1;
              continue;
            }
            if (u.origin !== originObj.origin || isUnsafeUrl(u)) {
              extraSkipped += 1;
              continue;
            }
            u.hash = "";
            const pathname = normalizePathname(u.pathname);
            const sanitizedUrl = `${u.origin}${pathname}`;
            if (seen.has(sanitizedUrl)) continue;
            seen.add(sanitizedUrl);
            candidates.push({ navUrl: u.href, sanitizedUrl, pathname });
          }
          const rescored = selectWithTemplateBudget(candidates, {
            maxPages,
            maxPerTemplate,
            includeGlobs,
            excludeGlobs,
            sitemapUsed: discovery.sitemapUsed,
            skippedUrls: discovery.skippedUrls + extraSkipped,
          });
          routes = rescored.routes;
          discovery = rescored.discovery;
        }
      } catch {
        // Keep initial discovery result on fallback failure.
      } finally {
        await spaCtx.close().catch(() => {});
      }
    }

    const tasks = [];
    for (const route of routes) {
      for (const viewport of viewports) {
        const viewportLabel = `${viewport.width}x${viewport.height}`;
        const id = makeScreenId(tasks.length, route.pathname, viewportLabel);
        tasks.push({ ...route, viewport, viewportLabel, id });
      }
    }

    const sem = new Semaphore(concurrency);
    screens = await Promise.all(
      tasks.map((task) =>
        sem.run(async () => {
          const taskStart = performance.now();
          let context = null;
          let closing = null;
          const closeContext = () => {
            if (context) closing ??= context.close().catch(() => {});
            return closing;
          };
          let fullPng = null;
          try {
            context = await browser.newContext({
              viewport: task.viewport,
              deviceScaleFactor: 2,
              bypassCSP: true,
              ...(storageState ? { storageState } : {}),
            });
            const page = await context.newPage();
            const taskOrigin = new URL(task.navUrl).origin;
            await page.route("**/*", async (route) => {
              const req = route.request();
              if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
                try {
                  let nextUrl = req.url();
                  for (let hop = 0; hop < 6; hop++) {
                    const target = new URL(nextUrl);
                    if (isUnsafeUrl(target) || target.origin !== taskOrigin) {
                      return route.abort("blockedbyclient");
                    }
                    const res = await route.fetch({ url: target.href, maxRedirects: 0 });
                    const status = res.status();
                    if (status >= 300 && status < 400) {
                      const loc = res.headers()["location"];
                      if (!loc) return route.fulfill({ response: res });
                      nextUrl = new URL(loc, target).href;
                      continue;
                    }
                    return route.fulfill({ response: res });
                  }
                  return route.abort("blockedbyclient");
                } catch {
                  return route.abort("blockedbyclient");
                }
              }
              return route.continue();
            });
            const navStart = performance.now();
            await page.goto(task.navUrl, {
              waitUntil: "domcontentloaded",
              timeout: perScreenBudgetMs,
            });
            const navMs = performance.now() - navStart;
            const cropDir = cropsRoot ? resolve(cropsRoot, task.id) : undefined;
            const report = await auditPage(page, {
              sampling,
              sweepScan: true,
              url: task.sanitizedUrl,
              viewport: task.viewport,
              mode: "fast",
              profile,
              fullPage: Boolean(options.fullPage),
              policy: options.policy,
              waivers: options.waivers,
              outDir: cropDir,
              noCrops: !writeDiskArtifacts,
              budgetMs: perScreenBudgetMs,
              attached: false,
              navMs,
              onCaptured: async ({ bands }) => {
                fullPng = bands[0]?.fullPng ?? null;
                await closeContext();
              },
            });

            const drcCount = report.drc.violations.length;
            const dfmCount = report.dfm.needs_review.length;
            const isFlagged = drcCount > 0 || dfmCount > 0;
            let shotPath = null;
            let shotRelPath = null;
            if (fullPng && shotsRoot && (isFlagged || saveAllShots)) {
              await mkdir(shotsRoot, { recursive: true });
              shotPath = resolve(shotsRoot, `${task.id}.png`);
              await writeFile(shotPath, fullPng);
              shotRelPath = toPosixRelative(artifactsRoot, shotPath);
            }
            fullPng = null;

            const violations = report.drc.violations.map((v) => ({
              ...v,
              cropRelPath: v.cropPath ? toPosixRelative(artifactsRoot, v.cropPath) : null,
            }));
            const loupeStrip = report.dfm.loupeStrip
              ? {
                  ...report.dfm.loupeStrip,
                  relPath: report.dfm.loupeStrip.path
                    ? toPosixRelative(artifactsRoot, report.dfm.loupeStrip.path)
                    : null,
                }
              : null;

            return {
              id: task.id,
              url: task.sanitizedUrl,
              pathname: task.pathname,
              template: task.template,
              viewport: report.viewport,
              viewportLabel: task.viewportLabel,
              status: drcCount > 0 ? "drc" : dfmCount > 0 ? "dfm" : "clean",
              hasViolations: report.hasViolations,
              hasReviewItems: report.hasReviewItems,
              drcCount,
              dfmCount,
              waivedCount: report.waived.length,
              durationMs: performance.now() - taskStart,
              shotPath,
              shotRelPath,
              drc: { violations },
              dfm: { needs_review: report.dfm.needs_review, loupeStrip },
              waived: report.waived,
              error: null,
            };
          } catch (err) {
            fullPng = null;
            return {
              id: task.id,
              url: task.sanitizedUrl,
              pathname: task.pathname,
              template: task.template,
              viewport: task.viewport,
              viewportLabel: task.viewportLabel,
              status: "error",
              hasViolations: false,
              hasReviewItems: false,
              drcCount: 0,
              dfmCount: 0,
              waivedCount: 0,
              durationMs: performance.now() - taskStart,
              shotPath: null,
              shotRelPath: null,
              drc: { violations: [] },
              dfm: { needs_review: [], loupeStrip: null },
              waived: [],
              error: redactErrorMessage(err),
            };
          } finally {
            fullPng = null;
            await closeContext();
          }
        }),
      ),
    );

    screens.sort(screenSortOrder);

    let drcScreens = 0;
    let dfmScreens = 0;
    let cleanScreens = 0;
    let errorScreens = 0;
    let totalDrcViolations = 0;
    let totalDfmReviews = 0;
    for (const s of screens) {
      totalDrcViolations += s.drcCount;
      totalDfmReviews += s.dfmCount;
      if (s.status === "drc") drcScreens += 1;
      else if (s.status === "dfm") dfmScreens += 1;
      else if (s.status === "error") errorScreens += 1;
      else cleanScreens += 1;
    }

    const summary = {
      schemaVersion: 2,
      kind: "sweep",
      origin: originUrl ? sanitizeUrl(originUrl) : screens[0]?.url ? new URL(screens[0].url).origin : null,
      profile,
      concurrency,
      viewports: viewports.map((v) => `${v.width}x${v.height}`),
      discovery,
      totalScreens: screens.length,
      cleanScreens,
      drcScreens,
      dfmScreens,
      errorScreens,
      totalDrcViolations,
      totalDfmReviews,
      durationMs: performance.now() - started,
      htmlReportPath: htmlDir ? resolve(htmlDir, "index.html") : null,
      metrics: {
        apiCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        peakRssMB: process.resourceUsage().maxRSS / 1024,
      },
      screens,
    };

    if (htmlDir) {
      const { writeSweepHtmlReport } = await import("./report-html.mjs");
      await writeSweepHtmlReport(summary, htmlDir);
    }

    return summary;
  } finally {
    await browser.close().catch(() => {});
  }
}
