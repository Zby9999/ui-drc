#!/usr/bin/env node
import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const help = `ui-drc inspect <url> | --url <url>
  [--viewport WxH] [--selector <css> | --full-page] [--mode fast|escalate|full]
  [--config <path>] [--dump-snapshot <path>] [--no-crops] [--out-dir <dir>]
  [--no-daemon] [--json]
ui-drc daemon start|stop|status
ui-drc init-hook [--target <host>] [--dir <dir>] [--dry-run]
ui-drc hook [--host <host>]`;

const [command, ...args] = process.argv.slice(2);
if (!command || process.argv.includes("--help") || command === "-h") {
  console.log(help);
  process.exit(0);
}
const str = { type: "string" },
  flag = { type: "boolean" };
async function main() {
  if (command === "hook" || command === "init-hook") {
    const { initHooks, evaluateStopHook } = await import("../src/hooks.mjs");
    const { values: v } = parseArgs({ args, options: { host: str, target: str, dir: str, "dry-run": flag } });
    if (command === "init-hook") return initHooks({ target: v.target, dir: v.dir, dryRun: v["dry-run"] });
    return evaluateStopHook({ host: v.host, payload: JSON.parse(readFileSync(0, "utf8").trim() || "{}") });
  }
  if (command === "daemon" && ["start", "stop", "status"].includes(args[0]))
    return (await import("../src/daemon-client.mjs")).daemonRequest(args[0]);
  if (command !== "inspect") throw Error(help);
  const { values: v, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: str,
      viewport: str,
      selector: str,
      mode: str,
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
  if (v["no-daemon"]) (await import("node:v8")).setFlagsFromString("--optimize-for-size");
  const { inspectUrl } = await import("../src/index.mjs");
  return inspectUrl(v.url ?? positionals[0], {
    viewport: v.viewport,
    mode: v.mode,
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
  console.log(JSON.stringify(await main()));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
