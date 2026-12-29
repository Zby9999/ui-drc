#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const help = `ui-drc inspect <url> | --url <url> | --cdp <endpoint>
  [--tab-url <glob>] [--allow-remote-cdp]
  [--viewport WxH] [--selector <css> | --full-page] [--mode fast|escalate|full]
  [--profile geometry|a11y|full]
  [--config <path>] [--dump-snapshot <path>] [--no-crops] [--out-dir <dir>]
  [--no-daemon] [--json]
ui-drc daemon start|stop|status
ui-drc init-hook [--target agy|codex|claude|pi|all] [--dir <dir>] [--dry-run] [--remove]
ui-drc hook --host agy|codex|claude|generic --event turn-start|stop`;

const [command, ...args] = process.argv.slice(2);
if (!command || command === "--help" || (command !== "hook" && args.includes("--help")) || command === "-h") {
  console.log(help);
  process.exit(0);
}
const str = { type: "string" },
  flag = { type: "boolean" };
async function main() {
  if (command === "hook") {
    const { values } = parseArgs({ args, options: { host: str, event: str } });
    let input = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) {
      input += chunk;
      if (input.length > 1048576) return;
    }
    const payload = JSON.parse(input);
    if (values.host === "agy" && values.event === "turn-start" && payload.invocationNum !== 0) return;
    const { evaluateStopHook } = await import("../src/hooks.mjs");
    return evaluateStopHook({ ...values, payload });
  }
  if (command === "init-hook") {
    const { initHooks } = await import("../src/hook-install.mjs");
    const { values: v } = parseArgs({
      args,
      options: { target: str, dir: str, "dry-run": flag, remove: flag },
    });
    return initHooks({ target: v.target, dir: v.dir, dryRun: v["dry-run"], remove: v.remove });
  }
  if (command === "daemon" && ["start", "stop", "status"].includes(args[0]))
    return (await import("../src/daemon-client.mjs")).daemonRequest(args[0]);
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
  if (v.cdp) {
    const { inspectCdp } = await import("../src/index.mjs");
    return inspectCdp(v.cdp, {
      url: v.url ?? positionals[0],
      tabUrl: v["tab-url"],
      allowRemoteCdp: v["allow-remote-cdp"],
      viewport: v.viewport,
      mode: v.mode,
      profile: v.profile ?? config.profile,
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
    viewport: v.viewport,
    mode: v.mode,
    profile: v.profile ?? config.profile,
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
