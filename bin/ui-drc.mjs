#!/usr/bin/env node

const help = `ui-drc inspect <url> | --url <url> | --cdp <endpoint>
  [--tab-url <glob>] [--allow-remote-cdp]
  [--viewport WxH] [--selector <css> | --full-page] [--mode fast|escalate|full]
  [--profile geometry|a11y|full]  (default: geometry = layout/geometry rules + APCA |Lc| < 10 & WCAG < 1.85 invisible-text circuit breaker)
  [--config <path>] [--dump-snapshot <path>] [--no-crops] [--out-dir <dir>]
  [--record-samples] [--samples-dir <dir>] [--no-daemon] [--json]
ui-drc sweep [<originUrl>] [--urls <u1,u2,...> | --urls-file <file>]
  [--max-pages <N>] [--max-per-template <N>] [--concurrency <1..12>]
  [--viewports <WxH,...> | --viewport <WxH>] [--profile geometry|a11y|full]
  [--include <glob>] [--exclude <glob>] [--storage-state <path>]
  [--html <dir>] [--out-dir <dir>] [--save-all-shots] [--no-crops]
  [--record-samples] [--samples-dir <dir>]
  [--full-page] [--config <path>] [--budget-ms <ms>] [--json]
ui-drc daemon start|stop|status
ui-drc init-hook [--target agy|codex|claude|pi|all] [--dir <dir>] [--shadow] [--dry-run] [--remove]
ui-drc hook --host agy|codex|claude|generic --event turn-start|stop [--shadow]
ui-drc stats [--dir <dir>] [--days <N>] [--json]`;

const statsHelp = `ui-drc stats [options]
  Summarize local field telemetry from .ui-drc/telemetry.jsonl (zero third-party deps).

Options:
  --dir <path>    Repository directory containing .ui-drc/telemetry.jsonl (default: cwd)
  --days <N>      Only include scans from the last N days
  --json          Emit machine-readable JSON summary to stdout`;

const sweepHelp = `ui-drc sweep [<originUrl>] [options]
  Zero-token concurrent whole-site visual QA scanner with built-in HTML inspector.

Options:
  --urls <u1,u2,...>          Comma-separated URLs or paths to scan explicitly
  --urls-file <file>          Newline-separated file of URLs or paths to scan
  --max-pages <N>             Maximum pages to scan (default: 20)
  --max-per-template <N>      Maximum pages per collapsed route template (default: 2)
  --concurrency <1..12>       Concurrent pages on one shared Chromium (default: 6)
  --viewports <WxH,...>       Comma-separated viewports (default: 1280x800)
  --viewport <WxH>            Single viewport shorthand (compat alias)
  --profile geometry|a11y|full  Rule profile (default: geometry = layout/geometry rules + APCA |Lc| < 10 & WCAG < 1.85 invisible-text circuit breaker)
  --include <glob>            Include route glob (repeatable or comma-separated)
  --exclude <glob>            Exclude route glob (repeatable or comma-separated)
  --storage-state <path>      Playwright storageState JSON for authenticated routes
  --html <dir>                Write self-contained HTML inspector + data.json + shots/crops
  --out-dir <dir>             Write flagged screen shots/crops without HTML report
  --save-all-shots            Also save full viewport PNGs for clean screens
  --no-crops                  Skip writing crop/screenshot PNGs to disk
  --full-page                 Inspect full scrollable document height
  --record-samples            Save verifier samples locally (off by default)
  --samples-dir <dir>         Override local sample directory
  --config <path>             Path to .ui-drc.json policy/waivers config
  --budget-ms <ms>            Per-screen inspection budget in ms (default: 15000)
  --json                      Emit JSON summary to stdout (default)`;

const [command, ...args] = process.argv.slice(2);
if (command === "sweep" && (args.includes("--help") || args.includes("-h"))) {
  console.log(sweepHelp);
  process.exit(0);
}
if (command === "stats" && (args.includes("--help") || args.includes("-h"))) {
  console.log(statsHelp);
  process.exit(0);
}
if (!command || command === "--help" || (command !== "hook" && args.includes("--help")) || command === "-h") {
  console.log(help);
  process.exit(0);
}
const str = { type: "string" },
  flag = { type: "boolean" };
const sampleFlags = { "record-samples": flag, "samples-dir": str };
const sampling = (v, sampleConfig) => ({
  recordSamples: v["record-samples"], samplesDir: v["samples-dir"], sampleConfig,
});
async function main() {
  const [{ parseArgs }, { readFileSync }, { resolve }] = await Promise.all([
    import("node:util"),
    import("node:fs"),
    import("node:path"),
  ]);
  if (command === "hook") {
    const { values } = parseArgs({ args, options: { host: str, event: str, shadow: flag, ...sampleFlags } });
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      input += chunk;
      if (input.length > 1048576) return;
    }
    const payload = JSON.parse(input);
    if (values.host === "agy" && values.event === "turn-start" && payload.invocationNum !== 0) return;
    const { evaluateStopHook } = await import("../src/hooks.mjs");
    return evaluateStopHook({ ...values, ...sampling(values), payload });
  }
  if (command === "init-hook") {
    const { initHooks } = await import("../src/hook-install.mjs");
    const { values: v } = parseArgs({
      args,
      options: { target: str, dir: str, shadow: flag, "dry-run": flag, remove: flag },
    });
    return initHooks({
      target: v.target,
      dir: v.dir,
      shadow: v.shadow,
      dryRun: v["dry-run"],
      remove: v.remove,
    });
  }
  if (command === "daemon" && ["start", "stop", "status"].includes(args[0]))
    return (await import("../src/daemon-client.mjs")).daemonRequest(args[0]);
  if (command === "stats") {
    const { values: v } = parseArgs({
      args,
      options: { dir: str, days: str, json: flag },
    });
    const { computeStats, formatStatsText } = await import("../src/telemetry.mjs");
    const summary = computeStats({
      dir: v.dir ? resolve(v.dir) : process.cwd(),
      days: v.days !== undefined ? Number(v.days) : undefined,
    });
    if (v.json) return summary;
    console.log(formatStatsText(summary));
    return;
  }
  if (command === "sweep") {
    const multiStr = { type: "string", multiple: true };
    const { values: v, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        urls: str,
        "urls-file": str,
        "max-pages": str,
        "max-per-template": str,
        concurrency: str,
        viewport: str,
        viewports: str,
        profile: str,
        include: multiStr,
        exclude: multiStr,
        "storage-state": str,
        html: str,
        "out-dir": str,
        "save-all-shots": flag,
        "no-crops": flag,
        "full-page": flag,
        ...sampleFlags,
        config: str,
        "budget-ms": str,
        json: flag,
      },
    });
    let config = {};
    try {
      config = JSON.parse(readFileSync(v.config ?? ".ui-drc.json", "utf8"));
    } catch (e) {
      if (v.config || e.code !== "ENOENT") throw e;
    }
    const [{ sweepSite }, { PROFILES }] = await Promise.all([
      import("../src/sweep.mjs"),
      import("../src/calibrate.mjs"),
    ]);
    const profile = v.profile ?? config.profile;
    if (profile !== undefined && !PROFILES.includes(profile)) throw Error("Invalid profile");
    return sweepSite(positionals[0], {
      ...sampling(v, config),
      urls: v.urls,
      urlsFile: v["urls-file"],
      maxPages: v["max-pages"] !== undefined ? Number(v["max-pages"]) : undefined,
      maxPerTemplate: v["max-per-template"] !== undefined ? Number(v["max-per-template"]) : undefined,
      concurrency: v.concurrency !== undefined ? Number(v.concurrency) : undefined,
      viewport: v.viewport,
      viewports: v.viewports,
      profile,
      include: v.include,
      exclude: v.exclude,
      storageState: v["storage-state"],
      htmlDir: v.html ? resolve(v.html) : undefined,
      outDir: v["out-dir"] ? resolve(v["out-dir"]) : undefined,
      saveAllShots: v["save-all-shots"],
      noCrops: v["no-crops"],
      fullPage: v["full-page"],
      budgetMs: v["budget-ms"] !== undefined ? Number(v["budget-ms"]) : undefined,
      policy: config.policy,
      waivers: config.waivers,
    });
  }
  if (command !== "inspect") throw Error(help);
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: str,
      cdp: str,
      "tab-url": str,
      "allow-remote-cdp": flag,
      viewport: str,
      selector: str,
      mode: str,
      profile: str,
      ...sampleFlags,
      config: str,
      "out-dir": str,
      "dump-snapshot": str,
      "no-crops": flag,
      "no-daemon": flag,
      "full-page": flag,
      json: flag,
    },
  });
  let config = {};
  try {
    config = JSON.parse(readFileSync(v.config ?? ".ui-drc.json", "utf8"));
  } catch (e) {
    if (v.config || e.code !== "ENOENT") throw e;
  }
  const profile = v.profile ?? config.profile;
  if (profile !== undefined) {
    const { PROFILES } = await import("../src/calibrate.mjs");
    if (!PROFILES.includes(profile)) throw Error("Invalid profile");
  }
  if (v.cdp) {
    const { inspectCdp } = await import("../src/index.mjs");
    return inspectCdp(v.cdp, {
      ...sampling(v, config),
      url: v.url ?? positionals[0],
      tabUrl: v["tab-url"],
      allowRemoteCdp: v["allow-remote-cdp"],
      viewport: v.viewport,
      mode: v.mode,
      profile,
      selector: v.selector,
      fullPage: v["full-page"],
      noCrops: v["no-crops"],
      dumpSnapshotPath: v["dump-snapshot"],
      outDir: resolve(v["out-dir"] ?? ".ui-drc"),
      policy: config.policy,
      waivers: config.waivers,
    });
  }
  if (v["no-daemon"]) (await import("node:v8")).setFlagsFromString("--optimize-for-size");
  const { inspectUrl } = await import("../src/index.mjs");
  return inspectUrl(v.url ?? positionals[0], {
    ...sampling(v, config),
    viewport: v.viewport,
    mode: v.mode,
    profile,
    selector: v.selector,
    fullPage: v["full-page"],
    noCrops: v["no-crops"],
    useDaemon: !v["no-daemon"],
    dumpSnapshot: v["dump-snapshot"],
    outDir: resolve(v["out-dir"] ?? ".ui-drc"),
    policy: config.policy,
    waivers: config.waivers,
  });
}
try {
  if (command === "hook") {
    process.stdout.on("error", () => process.exit(0));
    process.stderr.on("error", () => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  }
  const result = await main();
  if (result !== undefined) console.log(JSON.stringify(result));
} catch (e) {
  console.error(e.message);
  process.exitCode = command === "hook" ? 0 : 1;
}
