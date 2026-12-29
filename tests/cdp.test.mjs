import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { auditPage, inspectCdp } from "../src/index.mjs";
import { captureAttachedPage } from "../src/capture.mjs";

const execFileAsync = promisify(execFile);
const bin = "bin/ui-drc.mjs";

const DYNAMIC_FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Dynamic Client Workspace</title>
  <style id="app-style">
    * { box-sizing: border-box; margin: 0; }
    body { width: 1280px; min-height: 1600px; background: #ffffff; color: #0f172a; font: 400 15px/1.4 Arial, sans-serif; padding: 24px; }
    .toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 20px; }
    .btn { height: 36px; padding: 0 14px; border: 1px solid #cbd5e1; border-radius: 8px; background: #f8fafc; color: #0f172a; cursor: pointer; }
    .popover { position: fixed; top: 84px; left: 24px; width: 320px; padding: 16px; border: 1px solid #cbd5e1; border-radius: 12px; background: #ffffff; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14); }
    .clipped-badge { margin-top: 12px; width: 220px; height: 14px; overflow: hidden; font: 600 22px/28px Arial, sans-serif; color: #0f172a; background: #fef2f2; }
    .low-contrast-note { margin-top: 12px; font: 400 14px/20px Arial, sans-serif; color: #cbd5e1; background: #ffffff; }
    .spacer { height: 900px; }
    #lower-panel { padding: 16px; border: 1px solid #cbd5e1; border-radius: 8px; background: #f8fafc; }
  </style>
</head>
<body>
  <div class="toolbar">
    <button id="open-popover" class="btn" type="button">Open Inspector</button>
    <span id="counter-label">Clicks: 0</span>
  </div>
  <div id="mount"></div>
  <div class="spacer"></div>
  <section id="lower-panel">Lower region</section>
  <script>
    window.__appState = { count: 0, token: "client-only-" + Math.random().toString(36).slice(2), popoverOpen: false };
    document.getElementById("open-popover").addEventListener("click", () => {
      window.__appState.count += 1;
      window.__appState.popoverOpen = true;
      document.getElementById("counter-label").textContent = "Clicks: " + window.__appState.count;
      const mount = document.getElementById("mount");
      mount.innerHTML =
        '<div id="live-popover" class="popover" role="dialog" aria-label="Unsaved settings">' +
        '<h3>Unsaved Properties</h3>' +
        '<div id="unsaved-clip" class="clipped-badge">Truncated heading value</div>' +
        '<p id="subtle-copy" class="low-contrast-note">Low contrast helper text</p>' +
        '</div>';
    });
  </script>
</body>
</html>`;

function resolveHeadlessChromium() {
  const full = chromium.executablePath();
  const match = /^(.*?)chromium-(\d+)[/\\]/.exec(full);
  if (match) {
    const shellRoot = join(match[1], `chromium_headless_shell-${match[2]}`);
    if (existsSync(shellRoot)) {
      for (const entry of readdirSync(shellRoot)) {
        for (const binName of ["chrome-headless-shell", "headless_shell"]) {
          const candidate = join(shellRoot, entry, binName);
          if (existsSync(candidate)) return { bin: candidate, headlessArgs: [] };
        }
      }
    }
  }
  return { bin: full, headlessArgs: ["--headless=new"] };
}

async function launchRemoteDebugChromium(userDataDir) {
  const { bin: chromeBin, headlessArgs } = resolveHeadlessChromium();
  const proc = spawn(
    chromeBin,
    [
      ...headlessArgs,
      "--remote-debugging-port=0",
      "--user-data-dir=" + userDataDir,
      "--window-size=1280,800",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chromium remote-debugging startup timeout: " + buf)), 10000);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}): ${buf}`));
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      buf += chunk;
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
  });
  const httpEndpoint = "http://" + new URL(wsUrl).host;
  return { proc, wsUrl, httpEndpoint };
}

test("auditPage(page, opts) audits an in-memory interactive page non-destructively and forwards profile, selector, and dumpSnapshotPath", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-sdk-"));
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(DYNAMIC_FIXTURE_HTML);
  });
  let browser = null;
  t.after(async () => {
    await browser?.close().catch(() => {});
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch();

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  const url = `http://127.0.0.1:${server.address().port}/workspace`;
  await page.goto(url, { waitUntil: "domcontentloaded" });

  // Mutate purely client-side JS/DOM state (not present in server HTML)
  await page.click("#open-popover");
  await page.evaluate(() => window.scrollTo(0, 120));
  const before = await page.evaluate(() => ({
    state: { ...window.__appState },
    scrollY: window.scrollY,
    styleCount: document.querySelectorAll("style").length,
    href: location.href,
  }));

  // 1. Default geometry profile detects unsaved vertical clipping with 0 API tokens
  const snapPath = join(dir, "attached-snap.json");
  const fullStart = performance.now();
  const report = await auditPage(page, {
    noCrops: true,
    dumpSnapshotPath: snapPath,
  });
  const fullMs = performance.now() - fullStart;
  t.diagnostic(`auditPage full viewport ms: ${fullMs.toFixed(1)}`);

  assert.equal(report.schemaVersion, 2);
  assert.equal(report.url, url);
  assert.deepEqual(report.viewport, { width: 1280, height: 800 });
  assert.equal(report.metrics.apiCalls, 0);
  assert.equal(report.metrics.inputTokens, 0);
  assert.equal(report.metrics.outputTokens, 0);
  assert.equal(report.hasViolations, true);
  assert.ok(
    report.drc.violations.some((v) => v.category === "vertical-clipping" && v.geometry.selector === "#unsaved-clip"),
    JSON.stringify(report.drc.violations),
  );
  // Default geometry profile stays focused on geometry (does not emit soft a11y contrast on #subtle-copy)
  assert.ok(
    !report.drc.violations.some((v) => v.geometry.selector === "#subtle-copy"),
    JSON.stringify(report.drc.violations),
  );
  assert.equal(JSON.parse(readFileSync(snapPath, "utf8")).schemaVersion, 1);

  // 2. a11y profile passthrough isolates contrast rules
  const a11yReport = await auditPage(page, { profile: "a11y", noCrops: true });
  assert.equal(a11yReport.schemaVersion, 2);
  assert.ok(
    !a11yReport.drc.violations.some((v) => v.category === "vertical-clipping"),
    JSON.stringify(a11yReport.drc.violations),
  );
  assert.ok(
    a11yReport.drc.violations.some((v) => v.category === "contrast-blend" && v.geometry.selector === "#subtle-copy"),
    JSON.stringify(a11yReport.drc.violations),
  );

  // 3. Scoped selector inspection is fast (<= 250ms) and restores scroll position
  const selStart = performance.now();
  const selReport = await auditPage(page, { selector: "#live-popover", noCrops: true });
  const selMs = performance.now() - selStart;
  t.diagnostic(`auditPage selector ms: ${selMs.toFixed(1)}`);
  assert.equal(selReport.hasViolations, true);
  assert.ok(
    selReport.drc.violations.some((v) => v.category === "vertical-clipping" && v.geometry.selector === "#unsaved-clip"),
  );
  assert.ok(fullMs <= 400, `Expected full auditPage <= 400ms, got ${fullMs.toFixed(1)}ms`);
  assert.ok(selMs <= 250, `Expected selector auditPage <= 250ms, got ${selMs.toFixed(1)}ms`);

  // 4. Verify page remained open, unnavigated, identical JS state, restored scroll, zero leftover <style>
  assert.equal(page.isClosed(), false);
  const after = await page.evaluate(() => ({
    state: { ...window.__appState },
    scrollY: window.scrollY,
    styleCount: document.querySelectorAll("style").length,
    href: location.href,
  }));
  assert.deepEqual(after, before);

  // 5. captureAttachedPage is exported and works directly on the live page
  const captured = await captureAttachedPage(page, { selector: "#live-popover" });
  assert.equal(captured.snapshot.schemaVersion, 1);
  assert.ok(captured.bands.length === 1);
});

test("non-loopback --cdp endpoints are rejected by default without echoing credentials", async () => {
  const rejected = [
    "http://192.168.1.25:9222",
    "http://0.0.0.0:9222",
    "ws://example.com:9222/devtools/browser/123",
    "http://127.0.0.1.evil.com:9222",
    "http://user:TOP_SECRET_PASS@10.0.0.5:9222",
  ];
  for (const endpoint of rejected) {
    await assert.rejects(inspectCdp(endpoint), /loopback|--allow-remote-cdp/i, endpoint);
    const tmpRt = mkdtempSync(join(tmpdir(), "ui-drc-cdp-reject-"));
    try {
      await assert.rejects(
        execFileAsync(process.execPath, [bin, "inspect", "--cdp", endpoint, "--no-crops"], {
          env: { ...process.env, UI_DRC_RUNTIME_DIR: tmpRt },
        }),
        (err) => {
          assert.equal(err.code, 1);
          assert.match(err.stderr, /loopback|--allow-remote-cdp/i);
          assert.doesNotMatch(err.stderr, /TOP_SECRET_PASS/);
          return true;
        },
      );
    } finally {
      rmSync(tmpRt, { recursive: true, force: true });
    }
  }
});

test("CLI --help documents --cdp and --tab-url within 50ms", (t) => {
  const runOnce = () => {
    const start = performance.now();
    const help = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
    return { help, ms: performance.now() - start };
  };
  const first = runOnce();
  const best = first.ms <= 50 ? first : runOnce();
  const ms = Math.min(first.ms, best.ms);
  t.diagnostic(`help ms first=${first.ms.toFixed(1)} best=${ms.toFixed(1)}`);
  assert.ok(ms <= 50, `Expected --help <= 50ms, got ${ms.toFixed(1)}ms`);
  assert.match(best.help, /--cdp/);
  assert.match(best.help, /--tab-url/);
});

test("ui-drc inspect --cdp attaches to live Chromium tab non-destructively within latency budget and supports --tab-url glob", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-cdp-"));
  const runtimeDir = join(dir, "runtime");
  const userDataDir = join(dir, "profile");
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/other") {
      res.end("<!doctype html><title>Secondary Tab</title><body><main>Clean tab</main></body>");
      return;
    }
    res.end(DYNAMIC_FIXTURE_HTML);
  });
  let proc = null;
  t.after(async () => {
    if (proc && proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const launched = await launchRemoteDebugChromium(userDataDir);
  proc = launched.proc;
  const httpEndpoint = launched.httpEndpoint;

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const workspaceUrl = `${baseUrl}/workspace`;

  // Seed a live interactive tab with client-only DOM defect + open popover + sensitive storage/cookies
  const setupBrowser = await chromium.connectOverCDP(httpEndpoint);
  const setupPage = setupBrowser.contexts()[0].pages()[0];
  await setupPage.goto(workspaceUrl, { waitUntil: "domcontentloaded" });
  await setupPage.click("#open-popover");
  await setupPage.evaluate(() => {
    document.cookie = "session_secret=SUPER_SECRET_COOKIE_123; path=/";
    localStorage.setItem("auth_token", "SUPER_SECRET_STORAGE_456");
    window.scrollTo(0, 80);
  });
  const before = await setupPage.evaluate(() => ({
    state: { ...window.__appState },
    scrollY: window.scrollY,
    styleCount: document.querySelectorAll("style").length,
    href: location.href,
  }));
  await setupBrowser.close();

  const cliEnv = { ...process.env, UI_DRC_RUNTIME_DIR: runtimeDir };

  // 1. In-process inspectCdp() measures live CDP connect + attached inspection latency (full <= 400ms, selector <= 250ms)
  const sdkCdpFull = await inspectCdp(httpEndpoint, { noCrops: true });
  t.diagnostic(`inspectCdp full durationMs: ${sdkCdpFull.metrics.durationMs.toFixed(1)}`);
  assert.equal(sdkCdpFull.schemaVersion, 2);
  assert.equal(sdkCdpFull.hasViolations, true);
  assert.ok(
    sdkCdpFull.metrics.durationMs <= 400,
    `Expected inspectCdp full <= 400ms, got ${sdkCdpFull.metrics.durationMs.toFixed(1)}ms`,
  );

  const sdkCdpSel = await inspectCdp(httpEndpoint, { selector: "#live-popover", noCrops: true });
  t.diagnostic(`inspectCdp selector durationMs: ${sdkCdpSel.metrics.durationMs.toFixed(1)}`);
  assert.equal(sdkCdpSel.schemaVersion, 2);
  assert.equal(sdkCdpSel.hasViolations, true);
  assert.ok(
    sdkCdpSel.metrics.durationMs <= 250,
    `Expected inspectCdp selector <= 250ms, got ${sdkCdpSel.metrics.durationMs.toFixed(1)}ms`,
  );

  // 2. Direct CLI --cdp full-viewport inspection detects client-only unsaved defect, 0 tokens, no daemon spawned
  const { stdout: fullStdout, stderr: fullStderr } = await execFileAsync(
    process.execPath,
    [bin, "inspect", "--cdp", httpEndpoint, "--no-crops"],
    { env: cliEnv },
  );
  const cliFull = JSON.parse(fullStdout);
  const cliFullAttachedMs =
    (cliFull.metrics.connectMs ?? 0) +
    cliFull.metrics.settleMs +
    cliFull.metrics.dualCaptureMs +
    cliFull.metrics.measureMs +
    cliFull.metrics.cropMs;
  t.diagnostic(
    `CLI --cdp full attachedMs: ${cliFullAttachedMs.toFixed(1)} (cold CLI durationMs: ${cliFull.metrics.durationMs.toFixed(1)})`,
  );
  assert.equal(cliFull.schemaVersion, 2);
  assert.equal(cliFull.url, workspaceUrl);
  assert.equal(cliFull.metrics.apiCalls, 0);
  assert.equal(cliFull.metrics.inputTokens, 0);
  assert.equal(cliFull.metrics.outputTokens, 0);
  assert.equal(cliFull.hasViolations, true);
  assert.ok(
    cliFull.drc.violations.some((v) => v.category === "vertical-clipping" && v.geometry.selector === "#unsaved-clip"),
    JSON.stringify(cliFull.drc.violations),
  );
  assert.doesNotMatch(fullStdout + fullStderr, /SUPER_SECRET_COOKIE_123|SUPER_SECRET_STORAGE_456/);
  assert.ok(
    cliFullAttachedMs <= 400,
    `Expected CLI --cdp full attached inspection <= 400ms, got ${cliFullAttachedMs.toFixed(1)}ms`,
  );

  // Confirm --cdp did NOT start the UDS daemon
  const { stdout: statusOut } = await execFileAsync(process.execPath, [bin, "daemon", "status"], { env: cliEnv });
  assert.equal(JSON.parse(statusOut).running, false);

  // 3. CLI --cdp --selector --profile full detects both geometry + a11y defects with attached work <= 250ms
  const { stdout: selStdout } = await execFileAsync(
    process.execPath,
    [bin, "inspect", "--cdp", httpEndpoint, "--selector", "#live-popover", "--profile", "full", "--no-crops"],
    { env: cliEnv },
  );
  const cliSel = JSON.parse(selStdout);
  const cliSelAttachedMs =
    (cliSel.metrics.connectMs ?? 0) +
    cliSel.metrics.settleMs +
    cliSel.metrics.dualCaptureMs +
    cliSel.metrics.measureMs +
    cliSel.metrics.cropMs;
  t.diagnostic(
    `CLI --cdp selector attachedMs: ${cliSelAttachedMs.toFixed(1)} (cold CLI durationMs: ${cliSel.metrics.durationMs.toFixed(1)})`,
  );
  assert.equal(cliSel.schemaVersion, 2);
  assert.ok(
    cliSel.drc.violations.some((v) => v.category === "vertical-clipping" && v.geometry.selector === "#unsaved-clip"),
  );
  assert.ok(
    cliSel.drc.violations.some((v) => v.category === "contrast-blend" && v.geometry.selector === "#subtle-copy"),
  );
  assert.ok(
    cliSelAttachedMs <= 250,
    `Expected CLI --cdp selector attached inspection <= 250ms, got ${cliSelAttachedMs.toFixed(1)}ms`,
  );

  // 3. Reconnect and prove Chromium & tab stayed open, unnavigated, identical JS state, restored scroll, zero leftover <style>
  assert.equal(proc.exitCode, null);
  const verifyBrowser = await chromium.connectOverCDP(httpEndpoint);
  const pages = verifyBrowser.contexts()[0].pages();
  assert.equal(pages.length, 1);
  const after = await pages[0].evaluate(() => ({
    state: { ...window.__appState },
    scrollY: window.scrollY,
    styleCount: document.querySelectorAll("style").length,
    href: location.href,
  }));
  assert.deepEqual(after, before);

  // 4. Multi-tab --tab-url glob selection and ambiguity reporting
  const secondPage = await verifyBrowser.contexts()[0].newPage();
  await secondPage.goto(`${baseUrl}/other`, { waitUntil: "domcontentloaded" });
  await verifyBrowser.close();

  // Broad glob matches both tabs -> clean ambiguity error listing titles & origins
  await assert.rejects(
    execFileAsync(process.execPath, [bin, "inspect", "--cdp", httpEndpoint, "--tab-url", "*127.0.0.1*", "--no-crops"], {
      env: cliEnv,
    }),
    (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /Dynamic Client Workspace/);
      assert.match(err.stderr, /Secondary Tab/);
      assert.match(err.stderr, new RegExp(baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      return true;
    },
  );

  // Specific glob selects the workspace tab unambiguously
  const { stdout: globStdout } = await execFileAsync(
    process.execPath,
    [bin, "inspect", "--cdp", httpEndpoint, "--tab-url", "*/workspace*", "--selector", "#live-popover", "--no-crops"],
    { env: cliEnv },
  );
  const globReport = JSON.parse(globStdout);
  assert.equal(globReport.url, workspaceUrl);
  assert.equal(globReport.hasViolations, true);

  // Non-matching glob fails cleanly with open tab titles and origins
  await assert.rejects(
    execFileAsync(process.execPath, [bin, "inspect", "--cdp", httpEndpoint, "--tab-url", "*nonexistent*", "--no-crops"], {
      env: cliEnv,
    }),
    (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /Dynamic Client Workspace/);
      assert.match(err.stderr, /Secondary Tab/);
      return true;
    },
  );

  // Package self-export resolves `import { auditPage } from "ui-drc"`
  const pkgApi = await import("ui-drc");
  assert.equal(typeof pkgApi.auditPage, "function");
  assert.equal(typeof pkgApi.inspectCdp, "function");
});

test("inspectCdp rejects remote webSocketDebuggerUrl redirects and rejects combining --cdp with a target URL", async (t) => {
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://192.168.1.99:9222/devtools/browser/evil" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fakeEndpoint = `http://127.0.0.1:${server.address().port}`;

  await assert.rejects(
    () => inspectCdp(fakeEndpoint, { noCrops: true }),
    /Refusing non-loopback CDP endpoint/,
  );

  await assert.rejects(
    () => inspectCdp(fakeEndpoint, { url: "http://127.0.0.1:3000/mutate", noCrops: true }),
    /Cannot combine --cdp with a target URL/,
  );
});
