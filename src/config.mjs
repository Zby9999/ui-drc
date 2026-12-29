import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readFileSync } from "node:fs";

function optionalConfig(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
}

// Resolve in the caller, before crossing the daemon's cwd/environment boundary.
export function sampleOptions(options = {}, env = process.env) {
  const cwd = options.cwd ?? process.cwd();
  const home = env.HOME || homedir();
  const user = optionalConfig(join(home, ".config/ui-drc/config.json"));
  const repo = options.sampleConfig ?? optionalConfig(join(cwd, ".ui-drc.json"));
  const enabled = env.UI_DRC_RECORD_SAMPLES;
  const record = options.recordSamples ?? (enabled === undefined
    ? repo.recordSamples ?? user.recordSamples
    : /^(1|true|yes|on)$/i.test(enabled));
  const dir = options.samplesDir ?? env.UI_DRC_SAMPLES_DIR ?? repo.samplesDir ?? user.samplesDir
    ?? join(home, ".local/share/ui-drc/samples");
  const valid = typeof dir === "string" && Boolean(dir.trim());
  return { recordSamples: record === true && valid, samplesDir: valid ? resolve(cwd, dir) : null };
}
