import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, lstatSync } from "node:fs";
import pathUtil, { join, relative, resolve, extname } from "node:path";
import { runtimePaths } from "./runtime.mjs";
import { hash, readJson, atomic, receiptPath, acquire } from "./hook-state.mjs";

function skip(skipReason) {
  if (process.env.UI_DRC_DEBUG === "1") console.error(JSON.stringify({ skipReason }));
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 700,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

function watermark(root, hook, files) {
  if (!files) {
    const rows = git(root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall").split("\0");
    files = [];
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i]) continue;
      files.push(rows[i].slice(3));
      if (/[RC]/.test(rows[i].slice(0, 2))) i++;
    }
  }
  const result = Object.create(null);
  for (const name of files.sort()) {
    const file = relative(root, resolve(root, name));
    if (
      file.startsWith("..") ||
      /(^|\/)(node_modules|dist|\.next|__snapshots__|\.ui-drc)\/|\.(test|spec)\./.test(file)
    )
      continue;
    if (
      hook.uiExtensions
        ? !hook.uiExtensions.includes(extname(file))
        : !/\.(tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|svg)$/i.test(file)
    )
      continue;
    if (hook.ignoreGlobs?.some((glob) => pathUtil.matchesGlob(file, glob))) continue;
    try {
      const st = lstatSync(join(root, file));
      if (st.isFile()) result[file] = { mtimeMs: st.mtimeMs, size: st.size };
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return result;
}

export async function evaluateStopHook({ host = "generic", event = "stop", shadow = false, recordSamples, samplesDir, payload: p }) {
  try {
    if (!["agy", "claude", "codex", "generic"].includes(host) || !["turn-start", "stop"].includes(event))
      return;
    if (process.env.UI_DRC_DISABLED === "1") return skip("disabled");
    if (p.continuationActive || p.executionNum > 0 || p.stop_hook_active || p.nudgedThisRun)
      return skip("host_continuation_active");
    if (host === "agy" && event === "turn-start" && p.invocationNum !== 0) return skip("not_turn_boundary");
    if (
      host === "agy" &&
      event === "stop" &&
      (p.terminationReason !== "NO_TOOL_CALL" || p.fullyIdle === false || p.error)
    )
      return skip("abnormal_termination");
    const cwd = realpathSync(p.cwd || p.workspacePaths?.[0]);
    const session = host === "agy" ? p.conversationId : p.session_id;
    if (!session) return;
    const file = join(runtimePaths().dir, "sessions", hash(JSON.stringify([host, session, cwd])) + ".json");
    const release = acquire(file + ".lock");
    if (!release) return skip("concurrent_lock_busy");
    try {
      return await gate({ host, event, shadow: Boolean(shadow), p, cwd, file, recordSamples, samplesDir });
    } finally {
      release();
    }
  } catch (e) {
    if (process.env.UI_DRC_DEBUG === "1") console.error(e.message);
    return skip("timeout_or_error_fail_open");
  }
}

async function gate({ host, event, shadow, p, cwd, file, recordSamples, samplesDir }) {
  const state = readJson(file, {});
  const started = Date.now();
  const startedPerf = performance.now();
  const hints = host === "generic" && Array.isArray(p.editedUiFiles);
  const turn = hints ? p.turn_id : state.currentTurnId;
  if (event === "stop") {
    if (!turn || (p.turn_id && p.turn_id !== turn)) return skip("missing_turn");
    if (state.lastContinuedTurnId === turn) return skip("turn_already_continued");
  }
  let root;
  try {
    root = git(cwd, "rev-parse", "--show-toplevel").trimEnd();
  } catch (e) {
    if (!hints) throw e;
    root = cwd;
  }
  const config = readJson(join(root, ".ui-drc.json"), {});
  const hook = config.hook ?? {};
  if (hook.enabled === false) return skip("disabled");
  const snapshot = watermark(
    root,
    hook,
    hints ? p.editedUiFiles.map((file) => resolve(cwd, file)) : undefined,
  );
  if (event === "turn-start") {
    atomic(file, {
      ...state,
      schemaVersion: 2,
      currentTurnId: p.turn_id || randomUUID(),
      baseline: snapshot,
      root,
    });
    return;
  }
  if (!hints && state.root !== root) return;
  const edits = Object.keys(snapshot).filter((path) => {
    const old = hints ? null : state.baseline[path];
    return !old || old.mtimeMs !== snapshot[path].mtimeMs || old.size !== snapshot[path].size;
  });
  if (!edits.length) return skip("no_ui_edits_in_turn");
  const fingerprint = hash(JSON.stringify(snapshot));
  if (state.lastContinuedUiHash === fingerprint && Date.now() - state.lastContinuedAt < 120000)
    return skip("cooldown");
  const receipt = readJson(receiptPath(cwd));
  const valid =
    receipt?.schemaVersion === 2 &&
    receipt.cwd === cwd &&
    Number.isFinite(receipt.ts) &&
    receipt.ts <= Date.now() &&
    Date.now() - receipt.ts <= 86400000;
  if (valid && edits.every((path) => snapshot[path].mtimeMs <= receipt.ts))
    return skip("already_inspected_after_edit");
  const { resolveUrl } = await import("./hook-url.mjs");
  const { url, skipReason } = await resolveUrl(root, edits, config, valid ? receipt.url : null);
  if (!url) return skip(skipReason);
  const outDir = join(runtimePaths().dir, "reports", randomUUID());
  const profile = hook.profile ?? config.profile ?? config.policy?.profile ?? "geometry";
  const { inspectUrl } = await import("./index.mjs");
  const report = await inspectUrl(url, {
    cwd,
    hookScan: true,
    sampleConfig: config,
    recordSamples,
    samplesDir,
    mode: "fast",
    profile,
    useDaemon: hook.useDaemon !== false,
    viewport: hook.viewport,
    budgetMs: Math.min(4600, hook.maxWallMs ?? 4600) - (Date.now() - started),
    outDir,
    policy: config.policy,
    waivers: config.waivers,
  });
  const isShadow = Boolean(shadow || hook.shadow);
  const drcCategories = report.drc.violations.map((v) => v.category);
  const dfmCategories = report.dfm.needs_review.map((v) => v.category);
  const hasDrc = drcCategories.length > 0;
  try {
    const { appendTelemetry, sanitizeUrlPath } = await import("./telemetry.mjs");
    const path = sanitizeUrlPath(report.url);
    const fingerprints = (track, items) => items.map(item =>
      hash([path, track, item.category, item.geometry?.selector ?? ""].join("|")).slice(0, 12),
    );
    appendTelemetry(root, {
      ts: Date.now(),
      url: report.url,
      mode: isShadow ? "shadow" : "enforce",
      profile,
      outcome: hasDrc
        ? isShadow
          ? "would_block"
          : "blocked"
        : dfmCategories.length > 0
          ? "dfm_only"
          : "clean",
      findingFingerprints: [
        ...fingerprints("drc", report.drc.violations),
        ...fingerprints("dfm", report.dfm.needs_review),
      ],
      drcCategories,
      dfmCategories,
      waivedCount: report.waived?.length ?? 0,
      durationMs: Math.round(performance.now() - startedPerf),
      wouldBlock: isShadow && hasDrc,
    });
  } catch (e) {
    if (process.env.UI_DRC_DEBUG === "1") console.error(e.message);
  }
  if (!hasDrc) return skip("no_drc_violations");
  if (isShadow) return skip("shadow_would_block");
  const path = join(outDir, "report.json");
  atomic(path, report);
  const reason = baton(report, path);
  atomic(file, {
    ...state,
    lastContinuedTurnId: turn,
    lastContinuedAt: Date.now(),
    lastContinuedUiHash: fingerprint,
  });
  return host === "generic"
    ? { action: "continue", reason }
    : { decision: host === "agy" ? "continue" : "block", reason };
}

function baton(report, path) {
  const top = report.drc.violations[0];
  const quote = (s) => '"' + s.replace(/["\\$`]/g, "\\$&").replace(/[\r\n]/g, " ") + '"';
  const end =
    "\nReport: " +
    path +
    "\nCheck 2× crops, fix confirmed defects only. Recheck just the affected selector:\nui-drc inspect " +
    quote(report.url) +
    " --selector " +
    quote(top.geometry.selector);
  let body = "[ui-drc] Fast scan complete. " + report.drc.violations.length + " DRC violation(s).";
  for (const v of report.drc.violations.slice(0, 3)) {
    const line =
      "\n" + v.category + " " + quote(v.geometry.selector) + ": " + v.summary +
      (v.cropPath ? " 2× cropPath: " + v.cropPath : " (outside capture band)");
    if (body.length + line.length + end.length > 1600) break;
    body += line;
  }
  const loupe = report.dfm.loupeStrip?.path;
  const pointer = loupe ? "\nOptional DFM review: " + loupe : "";
  return (body + (body.length + pointer.length + end.length <= 1600 ? pointer : "") + end).slice(0, 1600);
}
