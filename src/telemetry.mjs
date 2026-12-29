import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PROFILES } from "./calibrate.mjs";

export const MAX_TELEMETRY_BYTES = 5 * 1024 * 1024;
export const MAX_TELEMETRY_LINES = 5000;

export function telemetryPath(dir = process.cwd()) {
  return join(resolve(dir), ".ui-drc", "telemetry.jsonl");
}

export function sanitizeUrlPath(urlOrPath) {
  if (typeof urlOrPath !== "string" || !urlOrPath.trim()) return "/";
  const raw = urlOrPath.trim();
  try {
    const parsed = new URL(raw);
    return parsed.pathname || "/";
  } catch {
    const stripped = raw
      .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "")
      .replace(/[?#].*$/, "");
    if (!stripped) return "/";
    return stripped.startsWith("/") ? stripped : "/" + stripped;
  }
}

const MIN_BYTES_PER_TELEMETRY_LINE = 40;

function ensureGitignored(dir) {
  mkdirSync(dir, { recursive: true });
  const ignoreFile = join(dir, ".gitignore");
  if (!existsSync(ignoreFile)) {
    try {
      writeFileSync(ignoreFile, "*\n", { flag: "wx", mode: 0o644 });
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const existing = readFileSync(ignoreFile, "utf8");
  const lines = existing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (!lines.includes("*") && !lines.includes("telemetry.jsonl") && !lines.includes("/telemetry.jsonl")) {
    const prefix = existing.length && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(ignoreFile, `${prefix}telemetry.jsonl\n`, { encoding: "utf8", mode: 0o644 });
  }
}

function atomicWriteText(file, content) {
  const tmp = file + "." + crypto.randomUUID();
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function rotateIfNeeded(file, maxLines, maxBytes) {
  const raw = readFileSync(file, "utf8");
  const lines = raw.split("\n").filter((l) => l.length > 0);
  const rawBytes = Buffer.byteLength(raw, "utf8");
  if (lines.length <= maxLines && rawBytes <= maxBytes) return;

  let kept = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  let totalBytes = kept.reduce((sum, l) => sum + Buffer.byteLength(l, "utf8") + 1, 0);
  let start = 0;
  while (totalBytes > maxBytes && start < kept.length - 1) {
    totalBytes -= Buffer.byteLength(kept[start], "utf8") + 1;
    start++;
  }
  kept = start > 0 ? kept.slice(start) : kept;
  atomicWriteText(file, kept.length ? kept.join("\n") + "\n" : "");
}

export function appendTelemetry(repoDir, entry, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_TELEMETRY_BYTES;
  const maxLines = Number.isFinite(options.maxLines) && options.maxLines > 0 ? options.maxLines : MAX_TELEMETRY_LINES;
  const file = telemetryPath(repoDir);
  ensureGitignored(dirname(file));
  const record = {
    ts: Number.isFinite(entry?.ts) ? Math.trunc(entry.ts) : Date.now(),
    path: sanitizeUrlPath(entry?.path ?? entry?.url),
    mode: entry?.mode === "shadow" ? "shadow" : "enforce",
    profile: PROFILES.includes(entry?.profile) ? entry.profile : "geometry",
    outcome: typeof entry?.outcome === "string" && entry.outcome ? entry.outcome : "clean",
    drcCategories: Array.isArray(entry?.drcCategories)
      ? entry.drcCategories.filter((c) => typeof c === "string")
      : [],
    dfmCategories: Array.isArray(entry?.dfmCategories)
      ? entry.dfmCategories.filter((c) => typeof c === "string")
      : [],
    waivedCount: Number.isFinite(entry?.waivedCount) ? Math.max(0, Math.trunc(entry.waivedCount)) : 0,
    durationMs: Number.isFinite(entry?.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : 0,
    wouldBlock: Boolean(entry?.wouldBlock),
  };
  if (Array.isArray(entry.findingFingerprints)) {
    record.findingFingerprints = [...new Set(entry.findingFingerprints.filter(
      value => typeof value === "string" && /^[a-f0-9]{12}$/.test(value),
    ))];
  }
  appendFileSync(file, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  if (statSync(file).size > maxBytes || statSync(file).size > maxLines * MIN_BYTES_PER_TELEMETRY_LINE) {
    rotateIfNeeded(file, maxLines, maxBytes);
  }
  return record;
}

function findTelemetryFile(dir) {
  let current = resolve(dir);
  const direct = join(current, ".ui-drc", "telemetry.jsonl");
  if (existsSync(direct)) return direct;
  for (let i = 0; i < 32; i++) {
    const candidate = join(current, ".ui-drc", "telemetry.jsonl");
    if (existsSync(candidate)) return candidate;
    if (existsSync(join(current, ".git"))) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return direct;
}

function parseTimestamp(ts) {
  if (typeof ts === "number" && Number.isFinite(ts)) return ts;
  if (typeof ts === "string") {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function sortCounts(map) {
  return Object.fromEntries(
    Object.entries(map).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );
}

export function computeStats({ dir = process.cwd(), days, now = Date.now() } = {}) {
  if (days !== undefined && (!Number.isFinite(days) || days <= 0)) {
    throw Error("Invalid --days value: expected a positive number");
  }
  const absDir = resolve(dir);
  const file = findTelemetryFile(absDir);
  const cutoff = days !== undefined ? now - days * 86_400_000 : null;
  const entries = [];
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== "object") continue;
      const ts = parseTimestamp(row.ts);
      if (cutoff !== null && (ts === null || ts < cutoff)) continue;
      entries.push(row);
    }
  }

  let shadowScans = 0;
  let enforceScans = 0;
  let wouldBlock = 0;
  let blocked = 0;
  let drcTotal = 0;
  let dfmTotal = 0;
  let waivedTotal = 0;
  const drcCounts = Object.create(null);
  const dfmCounts = Object.create(null);
  const profileCounts = Object.create(null);
  const durations = [];

  const previous = new Map();
  let resolved = 0, persisted = 0;
  for (const row of entries) {
    const ts = parseTimestamp(row.ts);
    const prior = previous.get(row.path);
    if (ts !== null && Array.isArray(row.findingFingerprints)) {
      const ids = new Set(row.findingFingerprints);
      if (prior && ts >= prior.ts && ts - prior.ts <= 86_400_000) {
        for (const id of prior.ids) {
          if (ids.has(id)) persisted++;
          else resolved++;
        }
      }
      previous.set(row.path, { ts, ids });
    } else previous.delete(row.path);
    if (row.mode === "shadow") shadowScans++;
    else enforceScans++;
    const prof = PROFILES.includes(row.profile) ? row.profile : "unknown";
    profileCounts[prof] = (profileCounts[prof] ?? 0) + 1;
    if (row.wouldBlock === true) wouldBlock++;
    if (row.outcome === "blocked") blocked++;
    if (Array.isArray(row.drcCategories)) {
      for (const cat of row.drcCategories) {
        if (typeof cat !== "string" || !cat) continue;
        drcCounts[cat] = (drcCounts[cat] ?? 0) + 1;
        drcTotal++;
      }
    }
    if (Array.isArray(row.dfmCategories)) {
      for (const cat of row.dfmCategories) {
        if (typeof cat !== "string" || !cat) continue;
        dfmCounts[cat] = (dfmCounts[cat] ?? 0) + 1;
        dfmTotal++;
      }
    }
    if (Number.isFinite(row.waivedCount) && row.waivedCount > 0) {
      waivedTotal += Math.trunc(row.waivedCount);
    }
    if (Number.isFinite(row.durationMs) && row.durationMs >= 0) {
      durations.push(Math.round(row.durationMs));
    }
  }

  durations.sort((a, b) => a - b);
  const totalScans = entries.length;
  const wouldBlockRate = shadowScans > 0 ? Number((wouldBlock / shadowScans).toFixed(4)) : 0;
  const drcByRule = sortCounts(drcCounts);
  const dfmByRule = sortCounts(dfmCounts);
  const byProfile = sortCounts(profileCounts);
  const latencyMs = {
    p50: percentile(durations, 0.5),
    p95: percentile(durations, 0.95),
  };

  let readiness;
  if (totalScans === 0) {
    readiness = {
      status: "insufficient data",
      reason: "No hook scans recorded yet. Run with --shadow during normal UI edits to collect baseline telemetry.",
      noisyRules: [],
    };
  } else {
    const triggerRate = shadowScans > 0 ? wouldBlock / shadowScans : blocked / enforceScans;
    const waiverRate = waivedTotal / totalScans;
    const noisyRules = Object.keys(drcByRule).slice(0, 3);
    if (triggerRate > 0.2 || waiverRate > 0.25) {
      const reasons = [];
      if (triggerRate > 0.2) {
        reasons.push(
          `${shadowScans > 0 ? "shadow wouldBlock" : "block"} rate ${(triggerRate * 100).toFixed(1)}% (> 20%)`,
        );
      }
      if (waiverRate > 0.25) {
        reasons.push(`waiver churn ${(waiverRate * 100).toFixed(1)}% (> 25%)`);
      }
      readiness = {
        status: "review noisy rules",
        reason: `High noise detected: ${reasons.join("; ")}.`,
        noisyRules,
      };
    } else {
      readiness = {
        status: "ready to enforce",
        reason: `Low trigger rate (${(triggerRate * 100).toFixed(1)}%) and waiver churn (${(waiverRate * 100).toFixed(1)}%) across ${totalScans} scan(s).`,
        noisyRules: [],
      };
    }
  }

  return {
    schemaVersion: 1,
    dir: absDir,
    telemetryPath: file,
    days: days ?? null,
    totalScans,
    shadowScans,
    enforceScans,
    wouldBlock,
    wouldBlockRate,
    blocked,
    drcTotal,
    dfmTotal,
    waivedTotal,
    drcByRule,
    dfmByRule,
    byProfile,
    resolution: { resolved, persisted, implicitFixRate: resolved / (resolved + persisted || 1) },
    latencyMs,
    readiness,
  };
}

export function formatStatsText(stats) {
  const pct = (n) => `${(n * 100).toFixed(1)}%`;
  const lines = [
    `ui-drc field telemetry${stats.days ? ` (last ${stats.days}d)` : ""}`,
    `  Ledger:               ${stats.telemetryPath}`,
    `  Total UI turns scanned: ${stats.totalScans} (shadow: ${stats.shadowScans}, enforce: ${stats.enforceScans})`,
    `  Shadow wouldBlock:    ${stats.wouldBlock}/${stats.shadowScans} (${pct(stats.wouldBlockRate)})`,
    `  Enforce blocked:      ${stats.blocked}/${stats.enforceScans}`,
    `  Implicit fix rate:    ${pct(stats.resolution.implicitFixRate)} (${stats.resolution.resolved} resolved, ${stats.resolution.persisted} persisted)`,
    `  Waivers recorded:     ${stats.waivedTotal}`,
    `  Hook latency (ms):    p50=${stats.latencyMs.p50}ms  p95=${stats.latencyMs.p95}ms`,
    `  Readiness:            ${stats.readiness.status} — ${stats.readiness.reason}`,
  ];
  const profileEntries = Object.entries(stats.byProfile ?? {});
  if (profileEntries.length) {
    lines.push(`  By profile:           ${profileEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  const drcEntries = Object.entries(stats.drcByRule);
  if (drcEntries.length) {
    lines.push("  DRC hits by rule:");
    for (const [rule, count] of drcEntries) lines.push(`    - ${rule}: ${count}`);
  }
  const dfmEntries = Object.entries(stats.dfmByRule);
  if (dfmEntries.length) {
    lines.push("  DFM hits by rule:");
    for (const [rule, count] of dfmEntries) lines.push(`    - ${rule}: ${count}`);
  }
  return lines.join("\n");
}
