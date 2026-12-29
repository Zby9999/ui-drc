import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isUnsafeUrl, sweepSite } from "../src/sweep.mjs";
import { writeSweepHtmlReport } from "../src/report-html.mjs";

const execFileAsync = promisify(execFile);
const bin = "bin/ui-drc.mjs";
const cliEnv = { ...process.env, UI_DRC_RUNTIME_DIR: "/tmp/ui-drc-crater/runtime" };

const CLEAN_CSS = `* { box-sizing: border-box; margin: 0; }
body { width: 1280px; min-height: 760px; background: #ffffff; color: #0f172a; font: 400 15px/1.5 Arial, sans-serif; padding: 32px; }
nav { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 24px; }
nav a { color: #1d4ed8; text-decoration: none; padding: 6px 10px; border-radius: 6px; }
h1 { font: 700 26px/1.3 Arial, sans-serif; margin-bottom: 12px; }
p { max-width: 640px; color: #334155; }`;

function cleanPage(title, bodyExtra = "") {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title><style>${CLEAN_CSS}</style></head>
<body>
  <main>
    <h1>${title}</h1>
    <p>Clean layout reference page with balanced typography and spacing.</p>
    ${bodyExtra}
  </main>
</body>
</html>`;
}

function createFixtureSite() {
  const hits = new Map();
  const cleanRoutes = [
    "/",
    "/about",
    "/pricing",
    "/features",
    "/docs",
    "/team",
    "/faq",
    "/contact",
    "/careers",
    "/security",
    "/changelog",
    "/status",
  ];
  const blogRoutes = Array.from({ length: 6 }, (_, i) => `/blog/post-${i + 1}`);
  const drcRoutes = ["/drc-clip", "/drc-overlap"];
  const dfmRoutes = ["/dfm-center", "/dfm-sibling"];

  const homeLinks = [
    ...cleanRoutes.filter((r) => r !== "/"),
    ...drcRoutes,
    ...dfmRoutes,
    ...blogRoutes,
    "/dashboard",
    "/logout",
    "/signout",
    "/sign-out",
    "/account/delete",
    "/item/remove",
    "/downloads/brochure.pdf",
    "/archive/export.zip",
    "#hero-section",
    "mailto:support@example.com",
    "tel:+15551234567",
    "javascript:void(0)",
    "https://external.example.invalid/offsite",
  ]
    .map((href) => `<a href="${href}">${href}</a>`)
    .join("\n");

  const homeExtra = `
    <nav aria-label="Primary">${homeLinks}</nav>
    <button id="danger-btn" type="button" onclick="fetch('/danger-button-clicked')">Dangerous Action</button>
  `;

  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const pathname = u.pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);

    if (pathname === "/sitemap.xml") {
      const origin = `http://${req.headers.host}`;
      const urls = ["/", "/about", "/pricing", "/blog/post-1", "/blog/post-2", "/blog/post-3", "/logout", "/downloads/spec.pdf"];
      res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><urlset>${urls.map((p) => `<url><loc>${origin}${p}</loc></url>`).join("")}</urlset>`,
      );
      return;
    }

    if (pathname === "/dashboard") {
      const cookie = req.headers.cookie ?? "";
      if (!cookie.includes("rv_session=TOP_SECRET_SESSION_COOKIE_999")) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
        res.end(cleanPage("Unauthorized"));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        cleanPage(
          "Authenticated Dashboard",
          `<section id="dash-panel" style="margin-top:16px;padding:16px;border:1px solid #cbd5e1;border-radius:8px">
            <div id="auth-clip" style="width:220px;height:14px;overflow:hidden;font:600 22px/28px Arial,sans-serif;color:#0f172a;background:#fef2f2">Authenticated quota clipped</div>
          </section>`,
        ),
      );
      return;
    }

    if (pathname === "/drc-clip") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        cleanPage(
          "DRC Vertical Clip",
          `<div id="clip-defect" style="margin-top:20px;width:240px;height:14px;overflow:hidden;font:600 22px/28px Arial,sans-serif;color:#0f172a;background:#fef2f2">Truncated heading value clipped</div>`,
        ),
      );
      return;
    }

    if (pathname === "/drc-overlap") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        cleanPage(
          "DRC Layout Overlap",
          `<div style="position:relative;margin-top:20px;width:400px;height:80px;background:#f8fafc;border:1px solid #cbd5e1">
            <span id="overlap-a" style="position:absolute;left:16px;top:24px;font:600 18px/24px Arial,sans-serif;color:#0f172a">Primary Label Text</span>
            <span id="overlap-b" style="position:absolute;left:84px;top:24px;font:600 18px/24px Arial,sans-serif;color:#b91c1c">Colliding Badge Text</span>
          </div>`,
        ),
      );
      return;
    }

    if (pathname === "/dfm-center") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        cleanPage(
          "DFM Optical Centering",
          `<button id="dfm-skew-btn" type="button" style="margin-top:20px;display:inline-flex;align-items:center;justify-content:center;width:168px;height:44px;padding:16px 16px 2px 16px;border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;color:#0f172a;font:500 14px/16px Arial,sans-serif">Save changes</button>`,
        ),
      );
      return;
    }

    if (pathname === "/dfm-sibling") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        cleanPage(
          "DFM Sibling Alignment",
          `<div role="toolbar" style="margin-top:20px;display:flex;align-items:flex-start;gap:12px;padding:12px;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc">
            <button id="tb-1" type="button" style="height:36px;padding:0 14px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#0f172a;font:500 14px/36px Arial,sans-serif">Overview</button>
            <button id="tb-2" type="button" style="margin-top:10px;height:36px;padding:0 14px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#0f172a;font:500 14px/36px Arial,sans-serif">Metrics</button>
            <button id="tb-3" type="button" style="height:36px;padding:0 14px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#0f172a;font:500 14px/36px Arial,sans-serif">Settings</button>
          </div>`,
        ),
      );
      return;
    }

    if (pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(cleanPage("Fixture Home", homeExtra));
      return;
    }

    if (cleanRoutes.includes(pathname) || blogRoutes.includes(pathname)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(cleanPage(`Page ${pathname}`));
      return;
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  return { server, hits };
}

function writeAuthState(dir, mode = 0o600) {
  const statePath = join(dir, "auth-state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      cookies: [
        {
          name: "rv_session",
          value: "TOP_SECRET_SESSION_COOKIE_999",
          domain: "127.0.0.1",
          path: "/",
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [],
    }),
    "utf8",
  );
  chmodSync(statePath, mode);
  return statePath;
}

test("CLI --help and sweep --help stay <= 50ms with zero third-party top-level imports", (t) => {
  const binSrc = readFileSync(bin, "utf8");
  const topImports = [...binSrc.matchAll(/^import\s+.*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(
    topImports.every((spec) => spec.startsWith("node:")),
    `Expected only node:* top-level imports in bin/ui-drc.mjs, got ${JSON.stringify(topImports)}`,
  );

  const t1 = performance.now();
  const rootHelp = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  const rootMs = performance.now() - t1;

  const t2 = performance.now();
  const sweepHelp = execFileSync(process.execPath, [bin, "sweep", "--help"], { encoding: "utf8" });
  const sweepMs = performance.now() - t2;

  t.diagnostic(`root --help: ${rootMs.toFixed(1)}ms, sweep --help: ${sweepMs.toFixed(1)}ms`);
  assert.ok(rootMs <= 50, `Expected --help <= 50ms, got ${rootMs.toFixed(1)}ms`);
  assert.ok(sweepMs <= 50, `Expected sweep --help <= 50ms, got ${sweepMs.toFixed(1)}ms`);
  assert.match(rootHelp, /\bsweep\b/);
  assert.match(sweepHelp, /--storage-state/);
  assert.match(sweepHelp, /--html/);
  assert.match(sweepHelp, /--concurrency/);
  assert.match(sweepHelp, /--max-per-template/);
  assert.match(sweepHelp, /--viewports/);
});

test("writeSweepHtmlReport escapes HTML and script-breakout XSS payloads safely", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-xss-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const xss = `</script><img src=x onerror="window.__xss=1"><svg onload="window.__xss=2">`;
  const fakeSummary = {
    schemaVersion: 2,
    kind: "sweep",
    origin: "http://127.0.0.1:9999",
    profile: "geometry",
    concurrency: 6,
    viewports: ["1280x800"],
    discovery: { mode: "explicit", discoveredUrls: 1, selectedUrls: 1, collapsedByTemplate: 0, skippedUrls: 0, sitemapUsed: false },
    totalScreens: 1,
    cleanScreens: 0,
    drcScreens: 1,
    dfmScreens: 0,
    errorScreens: 0,
    totalDrcViolations: 1,
    totalDfmReviews: 0,
    durationMs: 42,
    metrics: { apiCalls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, peakRssMB: 100 },
    screens: [
      {
        id: "s-01-xss",
        url: "http://127.0.0.1:9999/xss",
        pathname: "/xss",
        template: "/xss",
        viewport: { width: 1280, height: 800 },
        viewportLabel: "1280x800",
        status: "drc",
        hasViolations: true,
        hasReviewItems: false,
        drcCount: 1,
        dfmCount: 0,
        waivedCount: 0,
        durationMs: 40,
        shotPath: null,
        shotRelPath: null,
        drc: {
          violations: [
            {
              id: "drc-1",
              category: "vertical-clipping",
              summary: `Clipped ${xss}`,
              suggestedFix: `Fix ${xss}`,
              geometry: { selector: xss, viewportBbox: { x: 10, y: 20, width: 100, height: 30 } },
              measurements: { clipPx: 14 },
              cropPath: null,
              cropRelPath: null,
            },
          ],
        },
        dfm: { needs_review: [], loupeStrip: null },
        waived: [],
        error: null,
      },
    ],
  };

  await writeSweepHtmlReport(fakeSummary, dir);
  const html = readFileSync(join(dir, "index.html"), "utf8");
  assert.doesNotMatch(html, /<\/script><img/i);
  assert.match(html, /\\u003c\/script\\u003e/);
  const data = JSON.parse(readFileSync(join(dir, "data.json"), "utf8"));
  assert.equal(data.screens[0].drc.violations[0].geometry.selector, xss);
});

test("sweep supports --save-all-shots, --include/--exclude globs, concurrency clamping, and public package exports", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sweep-opts-"));
  const { server } = createFixtureSite();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const htmlDir = join(dir, "all-shots");

  const summary = await sweepSite(origin, {
    include: "/blog/*",
    exclude: "/blog/post-1",
    maxPerTemplate: 2,
    concurrency: 99, // clamped to 12
    htmlDir,
    saveAllShots: true,
  });
  assert.equal(summary.concurrency, 12);
  assert.equal(summary.totalScreens, 2);
  assert.equal(summary.cleanScreens, 2);
  assert.ok(summary.screens.every((s) => s.pathname.startsWith("/blog/post-") && s.pathname !== "/blog/post-1"));
  assert.equal(readdirSync(join(htmlDir, "shots")).length, 2);
  assert.equal(existsSync(join(htmlDir, "crops")), false);

  const pkgApi = await import("ui-drc");
  assert.equal(typeof pkgApi.sweepSite, "function");
  assert.equal(typeof pkgApi.writeSweepHtmlReport, "function");
});

test("CLI sweep warns on world-readable --storage-state, supports multi-viewport --viewports, and redacts query/hash secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sweep-auth-"));
  const { server } = createFixtureSite();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const statePath = writeAuthState(dir, 0o644);
  const secretUrl = `${origin}/dashboard?token=SUPER_SECRET_QUERY_TOKEN#secret-fragment`;
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      bin,
      "sweep",
      "--urls",
      `${secretUrl},${origin}/about?api_key=ANOTHER_SECRET`,
      "--storage-state",
      statePath,
      "--viewports",
      "1280x800,375x812",
      "--json",
    ],
    { env: cliEnv },
  );

  assert.match(stderr, /world-readable/i);
  assert.doesNotMatch(stderr, /TOP_SECRET_SESSION_COOKIE_999|SUPER_SECRET_QUERY_TOKEN|ANOTHER_SECRET|secret-fragment|rv_session/);
  assert.doesNotMatch(stdout, /TOP_SECRET_SESSION_COOKIE_999|SUPER_SECRET_QUERY_TOKEN|ANOTHER_SECRET|secret-fragment|rv_session/);

  const summary = JSON.parse(stdout);
  assert.equal(summary.totalScreens, 4);
  assert.deepEqual(summary.viewports, ["1280x800", "375x812"]);
  const dashScreens = summary.screens.filter((s) => s.pathname === "/dashboard");
  assert.equal(dashScreens.length, 2);
  for (const s of dashScreens) {
    assert.equal(s.url, `${origin}/dashboard`);
    assert.equal(s.status, "drc");
  }
});

test("16-screen concurrent sweep completes in <= 6,000ms with 0 tokens, DRC severity ordering, and Triage-by-Exception artifacts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sweep-16-"));
  const { server } = createFixtureSite();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const routes16 = [
    "/",
    "/about",
    "/pricing",
    "/features",
    "/docs",
    "/team",
    "/faq",
    "/contact",
    "/careers",
    "/security",
    "/changelog",
    "/status",
    "/drc-clip",
    "/drc-overlap",
    "/dfm-center",
    "/dfm-sibling",
  ];
  const urlsFile = join(dir, "routes.txt");
  writeFileSync(urlsFile, `# 16 local routes\n\n${routes16.join("\n")}\n`, "utf8");
  const outDir = join(dir, "triage-out");

  const wallStart = performance.now();
  const summary = await sweepSite(origin, {
    urlsFile,
    concurrency: 6,
    viewport: "1280x800",
    outDir,
  });
  const wallMs = performance.now() - wallStart;
  t.diagnostic(`16-screen sweep wall time: ${wallMs.toFixed(1)}ms (reported ${summary.durationMs.toFixed(1)}ms)`);

  assert.equal(summary.schemaVersion, 2);
  assert.equal(summary.kind, "sweep");
  assert.equal(summary.profile, "geometry");
  assert.equal(summary.totalScreens, 16);
  assert.equal(summary.cleanScreens, 12);
  assert.equal(summary.drcScreens, 2);
  assert.equal(summary.dfmScreens, 2);
  assert.equal(summary.errorScreens, 0);
  assert.ok(summary.totalDrcViolations >= 2);
  assert.ok(summary.totalDfmReviews >= 2);
  assert.equal(summary.metrics.apiCalls, 0);
  assert.equal(summary.metrics.inputTokens, 0);
  assert.equal(summary.metrics.outputTokens, 0);
  assert.equal(summary.metrics.estimatedCostUsd, 0);
  assert.ok(wallMs <= 6000, `Expected 16-screen sweep <= 6000ms, got ${wallMs.toFixed(1)}ms`);

  // Sorted by DRC severity descending: DRC first, then DFM, then clean
  assert.equal(summary.screens[0].status, "drc");
  assert.equal(summary.screens[1].status, "drc");
  assert.equal(summary.screens[2].status, "dfm");
  assert.equal(summary.screens[3].status, "dfm");
  assert.ok(summary.screens.slice(4).every((s) => s.status === "clean"));

  // Triage-by-Exception: only the 4 flagged screens get shots & crops on disk
  assert.equal(readdirSync(join(outDir, "shots")).length, 4);
  assert.equal(readdirSync(join(outDir, "crops")).length, 4);
  for (const s of summary.screens) {
    if (s.status === "clean") {
      assert.equal(s.shotPath, null);
      assert.equal(s.shotRelPath, null);
    } else {
      assert.ok(s.shotPath && existsSync(s.shotPath), `Missing shot for ${s.pathname}`);
    }
  }
});

test("CLI sweep auto-discovery collapses /blog/post-1..6 to <= 2, skips /logout & buttons, accesses /dashboard via --storage-state, and renders self-contained zero-CDN HTML over file://", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sweep-html-"));
  const htmlDir = join(dir, "report");
  const { server, hits } = createFixtureSite();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close().catch(() => {});
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const statePath = writeAuthState(dir, 0o600);

  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      bin,
      "sweep",
      `${origin}/?token=SECRET_HTML_QUERY#frag`,
      "--max-pages",
      "24",
      "--max-per-template",
      "2",
      "--concurrency",
      "6",
      "--storage-state",
      statePath,
      "--html",
      htmlDir,
    ],
    { env: cliEnv },
  );
  assert.doesNotMatch(stderr, /world-readable/i);

  const summary = JSON.parse(stdout);
  assert.equal(summary.schemaVersion, 2);
  assert.equal(summary.kind, "sweep");
  assert.equal(summary.discovery.sitemapUsed, true);
  assert.equal(summary.htmlReportPath, join(htmlDir, "index.html"));

  // (a) Template dedup collapses /blog/post-1..6 to <= 2
  const paths = summary.screens.map((s) => s.pathname);
  const blogScanned = paths.filter((p) => p.startsWith("/blog/post-"));
  assert.ok(blogScanned.length >= 1 && blogScanned.length <= 2, `Expected 1..2 blog posts, got ${blogScanned}`);
  assert.ok(summary.discovery.collapsedByTemplate >= 4);

  // (b) /logout, delete/remove, binary downloads, and button click target are NEVER hit
  for (const forbidden of [
    "/logout",
    "/signout",
    "/sign-out",
    "/account/delete",
    "/item/remove",
    "/downloads/brochure.pdf",
    "/downloads/spec.pdf",
    "/archive/export.zip",
    "/danger-button-clicked",
  ]) {
    assert.equal(hits.get(forbidden) ?? 0, 0, `Forbidden route ${forbidden} was hit`);
  }

  // (c) /dashboard authenticated cleanly via --storage-state with zero cookie/query leakage
  const dash = summary.screens.find((s) => s.pathname === "/dashboard");
  assert.ok(dash && dash.status === "drc");
  assert.ok(dash.drc.violations.some((v) => v.geometry.selector === "#auth-clip"));

  assert.ok(existsSync(join(htmlDir, "index.html")));
  assert.ok(existsSync(join(htmlDir, "data.json")));
  const htmlText = readFileSync(join(htmlDir, "index.html"), "utf8");
  const dataText = readFileSync(join(htmlDir, "data.json"), "utf8");
  assert.equal(JSON.parse(dataText).totalScreens, summary.totalScreens);

  const htmlWithoutEmbeddedData = htmlText.replace(/<script id="sweep-data"[\s\S]*?<\/script>/, "");
  assert.doesNotMatch(htmlWithoutEmbeddedData, /https?:\/\/|cdn\.|googleapis\.com|unpkg\.com|jsdelivr/i);
  assert.doesNotMatch(htmlText, /TOP_SECRET_SESSION_COOKIE_999|SECRET_HTML_QUERY|rv_session/);
  assert.doesNotMatch(dataText, /TOP_SECRET_SESSION_COOKIE_999|SECRET_HTML_QUERY|rv_session/);

  // (e) Only flagged screens (3 DRC + 2 DFM = 5) get shots & crops
  const flaggedCount = summary.drcScreens + summary.dfmScreens;
  assert.equal(flaggedCount, 5);
  assert.equal(readdirSync(join(htmlDir, "shots")).length, flaggedCount);
  assert.equal(readdirSync(join(htmlDir, "crops")).length, flaggedCount);

  // Render index.html directly via file:// with zero external network requests
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  const externalRequests = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (req) => {
    if (/^https?:\/\//i.test(req.url())) externalRequests.push(req.url());
  });
  await page.goto(pathToFileURL(join(htmlDir, "index.html")).href, { waitUntil: "load" });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(externalRequests, []);

  const kpiText = await page.locator("#kpi-bar").innerText();
  assert.match(kpiText, /0 tokens/i);
  assert.match(kpiText, new RegExp(String(summary.totalScreens)));

  await page.click('[data-filter="drc"]');
  assert.equal(await page.locator(".screen-item").count(), summary.drcScreens);
  assert.ok((await page.locator(".bbox-drc").count()) >= 1);
  assert.ok((await page.locator(".crop-img").count()) >= 1);
  assert.ok((await page.locator(".copy-selector-btn").count()) >= 1);
  const card = page.locator(".finding-card.drc").first();
  assert.equal(await card.getByRole("button", { name: "FIX", exact: true }).count(), 1);
  await card.getByText("FIX", { exact: true }).click();
  await card.getByText("WAIVE (Not useful)", { exact: true }).click();
  await page.reload();
  await page.click('[data-filter="drc"]');
  assert.equal(await card.locator('[aria-pressed="true"]').innerText(), "WAIVE (Not useful)");
  await page.uncheck("#toggle-drc");
  assert.equal(await page.locator(".bbox-drc:visible").count(), 0);

  await page.click('[data-filter="dfm"]');
  assert.equal(await page.locator(".screen-item").count(), summary.dfmScreens);
  await page.locator(".screen-item").first().click();
  assert.ok((await page.locator(".bbox-dfm").count()) >= 1);
  assert.ok((await page.locator(".loupe-img").count()) >= 1);
  await page.locator(".finding-card.dfm").first().getByText("BORDERLINE", { exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByText("Export Labels JSONL").click();
  const labels = readFileSync(await (await download).path(), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(labels.map(r => [r.track, r.label]), [["drc", "WAIVE"], ["dfm", "BORDERLINE"]]);
  assert.deepEqual(Object.keys(labels[0]).sort(), ["category", "findingId", "label", "screenId", "selector", "track", "ts"]);
  assert.deepEqual(pageErrors, []);
  await page.uncheck("#toggle-dfm");
  assert.equal(await page.locator(".bbox-dfm:visible").count(), 0);

  await page.click('[data-filter="clean"]');
  assert.equal(await page.locator(".screen-item").count(), summary.cleanScreens);
  await page.locator(".screen-item").first().click();
  assert.match(await page.locator("#workspace").innerText(), /Triage-by-Exception|All clear/i);

  // Also verify live browser XSS non-execution on the already-open browser instance
  const xssDir = join(dir, "xss-live");
  const xssPayload = `</script><img src=x onerror="window.__xss=1">`;
  const xssSummary = structuredClone(summary);
  xssSummary.screens[0].drc.violations[0].geometry.selector = xssPayload;
  await writeSweepHtmlReport(xssSummary, xssDir);
  const xssPage = await browser.newPage();
  await xssPage.goto(pathToFileURL(join(xssDir, "index.html")).href, { waitUntil: "load" });
  assert.equal(await xssPage.evaluate(() => Boolean(window.__xss)), false);
  assert.equal(await xssPage.locator(".selector-code").first().textContent(), xssPayload);
});

test("sweep blocks URL-encoded destructive actions, redacts malformed storage-state errors, and blocks redirect to /logout", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sweep-sec-"));
  let logoutHit = false;
  let adminCookieOnAdministrator = false;
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/logout") {
      logoutHit = true;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("logged out");
      return;
    }
    if (u.pathname === "/trap-redirect") {
      res.writeHead(302, { location: "/logout" });
      res.end();
      return;
    }
    if (u.pathname === "/administrator") {
      if ((req.headers.cookie || "").includes("admin_only=1")) adminCookieOnAdministrator = true;
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><body><main>OK</main></body>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><body><a href="/administrator">Admin</a><a href="/trap-redirect">Trap</a></body>');
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  // Encoded destructive paths & queries are rejected
  assert.equal(isUnsafeUrl(new URL(`${origin}/?action=%64elete`)), true);
  assert.equal(isUnsafeUrl(new URL(`${origin}/%6cogout`)), true);

  // Malformed storage-state JSON does not leak secret excerpts into error output
  const badAuth = join(dir, "bad-auth.json");
  writeFileSync(badAuth, '{"cookies":[{"value":"SUPER_SECRET_LEAK_XYZ"', { mode: 0o600 });
  await assert.rejects(
    () => sweepSite(origin, { storageState: badAuth, noCrops: true }),
    (err) => {
      assert.match(err.message, /Invalid storageState JSON file/);
      assert.doesNotMatch(err.message, /SUPER_SECRET_LEAK_XYZ/);
      return true;
    },
  );

  // Cookie path /admin must not leak to /administrator during discovery, and redirect to /logout is aborted
  const authPath = join(dir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      cookies: [{ name: "admin_only", value: "1", domain: "127.0.0.1", path: "/admin" }],
      origins: [],
    }),
    { mode: 0o600 },
  );
  const summary = await sweepSite(origin, {
    storageState: authPath,
    noCrops: true,
    concurrency: 2,
  });
  assert.equal(adminCookieOnAdministrator, false);
  assert.equal(logoutHit, false);
  assert.ok(summary.totalScreens >= 2);
});
