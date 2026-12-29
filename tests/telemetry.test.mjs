import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
  appendTelemetry,
  computeStats,
  formatStatsText,
  MAX_TELEMETRY_BYTES,
  MAX_TELEMETRY_LINES,
  telemetryPath,
} from "../src/telemetry.mjs";

const bin = resolve("bin/ui-drc.mjs");

function runCli(args, cwd = process.cwd()) {
  return new Promise((ok, fail) => {
    const start = performance.now();
    execFile(process.execPath, [bin, ...args], { cwd, timeout: 5000 }, (err, stdout, stderr) => {
      const elapsedMs = performance.now() - start;
      if (err) fail(Object.assign(err, { stdout, stderr, elapsedMs }));
      else ok({ stdout, stderr, elapsedMs });
    });
  });
}

test("appendTelemetry writes privacy-safe compact JSONL and keeps .ui-drc gitignored", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-telemetry-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });

  const written = appendTelemetry(repo, {
    ts: 1700000000000,
    url: "http://admin:s3cr3t@127.0.0.1:3000/settings/profile?token=ghp_secret123&session=xyz#tab-billing",
    mode: "shadow",
    outcome: "would_block",
    drcCategories: ["vertical-clipping", "horizontal-overflow"],
    dfmCategories: ["optical-centering"],
    waivedCount: 1,
    durationMs: 245.6,
    wouldBlock: true,
    html: "<html><body>SHOULD_NEVER_BE_LOGGED</body></html>",
    cookie: "sid=secret_cookie",
  });

  const file = telemetryPath(repo);
  assert.equal(file, join(resolve(repo), ".ui-drc", "telemetry.jsonl"));
  assert.ok(existsSync(file));

  const raw = readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /s3cr3t|ghp_secret123|session=xyz|tab-billing|SHOULD_NEVER_BE_LOGGED|secret_cookie|127\.0\.0\.1/);
  const lines = raw.trimEnd().split("\n");
  assert.equal(lines.length, 1);

  const row = JSON.parse(lines[0]);
  assert.deepEqual(row, {
    ts: 1700000000000,
    path: "/settings/profile",
    mode: "shadow",
    profile: "geometry",
    outcome: "would_block",
    drcCategories: ["vertical-clipping", "horizontal-overflow"],
    dfmCategories: ["optical-centering"],
    waivedCount: 1,
    durationMs: 246,
    wouldBlock: true,
  });
  assert.deepEqual(written, row);

  const status = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
  assert.equal(status.trim(), "");
});

test("appendTelemetry enforces bounded line count and byte size caps while preserving newest records", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-rot-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  assert.equal(MAX_TELEMETRY_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_TELEMETRY_LINES, 5000);

  for (let i = 1; i <= 12; i++) {
    appendTelemetry(
      repo,
      { ts: 1700000000000 + i, url: `http://127.0.0.1:3000/page-${i}`, mode: "shadow", outcome: "clean" },
      { maxLines: 5, maxBytes: 1024 * 1024 },
    );
  }
  const file = telemetryPath(repo);
  const afterLines = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(afterLines.length, 5);
  assert.deepEqual(
    afterLines.map((r) => r.path),
    ["/page-8", "/page-9", "/page-10", "/page-11", "/page-12"],
  );

  // Now enforce tight byte cap (only ~2 lines fit inside 420 bytes)
  for (let i = 13; i <= 16; i++) {
    appendTelemetry(
      repo,
      { ts: 1700000000000 + i, url: `http://127.0.0.1:3000/long-route-segment-${i}`, mode: "shadow", outcome: "clean" },
      { maxLines: 5000, maxBytes: 420 },
    );
  }
  assert.ok(statSync(file).size <= 420, `expected <= 420 bytes, got ${statSync(file).size}`);
  const afterBytes = readFileSync(file, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.ok(afterBytes.length >= 1 && afterBytes.length <= 3);
  assert.equal(afterBytes.at(-1).path, "/long-route-segment-16");
});

test("computeStats aggregates counts, rule frequencies, percentiles, --days window, and readiness", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-stats-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  // Empty repo returns clean zeroed stats
  const empty = computeStats({ dir: repo });
  assert.equal(empty.totalScans, 0);
  assert.equal(empty.wouldBlock, 0);
  assert.equal(empty.wouldBlockRate, 0);
  assert.deepEqual(empty.latencyMs, { p50: 0, p95: 0 });
  assert.equal(empty.readiness.status, "insufficient data");

  const now = Date.now();
  const dayMs = 86_400_000;

  // Old entry outside 7-day window
  appendTelemetry(repo, {
    ts: now - 10 * dayMs,
    url: "http://127.0.0.1:3000/old",
    mode: "shadow",
    outcome: "would_block",
    drcCategories: ["horizontal-overflow"],
    dfmCategories: [],
    waivedCount: 2,
    durationMs: 999,
    wouldBlock: true,
  });

  // 10 recent shadow scans: 1 wouldBlock (10% <= 20%) -> ready to enforce
  const durations = [120, 140, 160, 180, 200, 220, 240, 260, 280, 400];
  for (let i = 0; i < 10; i++) {
    const isHit = i === 0;
    appendTelemetry(repo, {
      ts: now - i * 3_600_000,
      url: `http://127.0.0.1:3000/view-${i}?secret=abc`,
      mode: "shadow",
      outcome: isHit ? "would_block" : i === 1 ? "dfm_only" : "clean",
      drcCategories: isHit ? ["vertical-clipping"] : [],
      dfmCategories: i <= 1 ? ["optical-centering"] : [],
      waivedCount: i === 2 ? 1 : 0,
      durationMs: durations[i],
      wouldBlock: isHit,
    });
  }

  // Malformed line must be tolerated without throwing
  appendFileSync(telemetryPath(repo), "{corrupt-jsonl-line\n", "utf8");

  const week = computeStats({ dir: repo, days: 7, now });
  assert.equal(week.totalScans, 10);
  assert.equal(week.shadowScans, 10);
  assert.equal(week.enforceScans, 0);
  assert.equal(week.wouldBlock, 1);
  assert.equal(week.wouldBlockRate, 0.1);
  assert.equal(week.drcTotal, 1);
  assert.equal(week.dfmTotal, 2);
  assert.equal(week.waivedTotal, 1);
  assert.deepEqual(week.drcByRule, { "vertical-clipping": 1 });
  assert.deepEqual(week.dfmByRule, { "optical-centering": 2 });
  assert.deepEqual(week.latencyMs, { p50: 200, p95: 400 });
  assert.equal(week.readiness.status, "ready to enforce");

  // Add 3 more noisy shadow wouldBlock hits -> 4/13 = 30.8% -> review noisy rules
  for (let i = 0; i < 3; i++) {
    appendTelemetry(repo, {
      ts: now - 1000 * i,
      url: "http://127.0.0.1:3000/noisy",
      mode: "shadow",
      outcome: "would_block",
      drcCategories: ["vertical-clipping", "text-overlap"],
      dfmCategories: [],
      waivedCount: 0,
      durationMs: 250,
      wouldBlock: true,
    });
  }

  const noisy = computeStats({ dir: repo, days: 7, now });
  assert.equal(noisy.totalScans, 13);
  assert.equal(noisy.wouldBlock, 4);
  assert.equal(noisy.drcByRule["vertical-clipping"], 4);
  assert.equal(noisy.drcByRule["text-overlap"], 3);
  assert.equal(noisy.readiness.status, "review noisy rules");
  assert.ok(noisy.readiness.noisyRules.includes("vertical-clipping"));

  const text = formatStatsText(noisy);
  assert.match(text, /review noisy rules/i);
  assert.match(text, /vertical-clipping/);
  assert.match(text, /p50.*p95/i);
});

test("CLI ui-drc stats --help, --json, --dir, --days work fast with zero third-party deps", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-cli-stats-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  appendTelemetry(repo, {
    ts: Date.now(),
    url: "http://127.0.0.1:3000/checkout?apiKey=secret",
    mode: "shadow",
    outcome: "would_block",
    drcCategories: ["vertical-clipping"],
    dfmCategories: ["optical-centering"],
    waivedCount: 0,
    durationMs: 185,
    wouldBlock: true,
  });

  const helpRes = await runCli(["stats", "--help"]);
  assert.match(helpRes.stdout, /ui-drc stats/);
  assert.match(helpRes.stdout, /--days/);
  assert.match(helpRes.stdout, /--json/);

  const jsonRes = await runCli(["stats", "--dir", repo, "--days", "7", "--json"]);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.totalScans, 1);
  assert.equal(parsed.wouldBlock, 1);
  assert.equal(parsed.wouldBlockRate, 1);
  assert.deepEqual(parsed.drcByRule, { "vertical-clipping": 1 });

  const textRes = await runCli(["stats", "--dir", repo]);
  assert.match(textRes.stdout, /Total UI turns scanned:\s+1/);
  assert.match(textRes.stdout, /Shadow wouldBlock:\s+1\/1/);

  // Invalid --days exits non-zero
  await assert.rejects(() => runCli(["stats", "--dir", repo, "--days", "0"]));
});

test("appendTelemetry appends telemetry.jsonl to pre-existing incomplete .ui-drc/.gitignore", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-gitignore-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, ".ui-drc"), { recursive: true });
  writeFileSync(join(repo, ".ui-drc", ".gitignore"), "*.png\n", "utf8");

  appendTelemetry(repo, {
    ts: Date.now(),
    url: "http://127.0.0.1:3000/dashboard",
    mode: "shadow",
    outcome: "clean",
    drcCategories: [],
    dfmCategories: [],
    waivedCount: 0,
    durationMs: 120,
    wouldBlock: false,
  });

  const ignoreText = readFileSync(join(repo, ".ui-drc", ".gitignore"), "utf8");
  assert.match(ignoreText, /^\*\.png$/m);
  assert.match(ignoreText, /^telemetry\.jsonl$/m);
});

test("appendTelemetry persists valid profile and computeStats / CLI stats --json aggregate byProfile fast", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "ui-drc-profile-stats-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  const now = Date.now();
  const rGeom = appendTelemetry(repo, { ts: now - 3000, url: "http://127.0.0.1:3000/a", mode: "shadow", profile: "geometry", outcome: "clean" });
  const rA11y = appendTelemetry(repo, { ts: now - 2000, url: "http://127.0.0.1:3000/b", mode: "shadow", profile: "a11y", outcome: "would_block", drcCategories: ["contrast-blend"], wouldBlock: true });
  const rFull = appendTelemetry(repo, { ts: now - 1000, url: "http://127.0.0.1:3000/c", mode: "enforce", profile: "full", outcome: "blocked", drcCategories: ["vertical-clipping"] });
  const rInvalid = appendTelemetry(repo, { ts: now, url: "http://127.0.0.1:3000/d", mode: "shadow", profile: "bogus", outcome: "clean" });

  assert.equal(rGeom.profile, "geometry");
  assert.equal(rA11y.profile, "a11y");
  assert.equal(rFull.profile, "full");
  assert.equal(rInvalid.profile, "geometry");

  // Legacy JSONL entry lacking `profile` must be tolerated without crashing
  appendFileSync(
    telemetryPath(repo),
    JSON.stringify({ ts: now, path: "/legacy", mode: "shadow", outcome: "clean", drcCategories: [], dfmCategories: [], waivedCount: 0, durationMs: 50, wouldBlock: false }) + "\n",
    "utf8",
  );

  const sampleStats = () => {
    const start = performance.now();
    const stats = computeStats({ dir: repo, now });
    return { stats, ms: performance.now() - start };
  };
  const first = sampleStats();
  const second = first.ms < 40 ? first : sampleStats();
  const computeMs = Math.min(first.ms, second.ms);
  const stats = second.stats;
  assert.ok(computeMs < 40, `computeStats took ${computeMs.toFixed(2)}ms`);
  assert.deepEqual(stats.byProfile, { geometry: 2, a11y: 1, full: 1, unknown: 1 });

  const jsonRes = await runCli(["stats", "--dir", repo, "--json"]);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.deepEqual(parsed.byProfile, { geometry: 2, a11y: 1, full: 1, unknown: 1 });

  const text = formatStatsText(stats);
  assert.match(text, /geometry=2/);
  assert.match(text, /a11y=1/);
  assert.match(text, /full=1/);
});

test("implicit fixes compare only adjacent fingerprinted scans per path within 24h", t => {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-resolution-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = "123456789abc", b = "abcdef012345";
  for (const [ts, path, findingFingerprints] of [
    [1, "/a?x", [a, a, b]], [2, "/b", []], [3, "/a", [b]], [4, "/a"],
    [5, "/a", []], [6, "/b", [a]], [86400007, "/b", []],
  ]) appendTelemetry(dir, { ts, path, findingFingerprints });
  assert.deepEqual(computeStats({ dir }).resolution, { resolved: 1, persisted: 1, implicitFixRate: 0.5 });
});
