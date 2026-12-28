import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { runtimePaths } from "./runtime.mjs";

export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const receiptPath = (cwd) => join(runtimePaths().dir, "workspaces", hash(cwd), "last-inspect.json");

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}
export function atomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
export function recordInspection(report, dir) {
  const cwd = realpathSync(dir);
  atomic(receiptPath(cwd), {
    schemaVersion: 2,
    ts: Date.now(),
    url: report.url,
    cwd,
    drcViolationCount: report.drc.violations.length,
    dfmReviewCount: report.dfm.needs_review.length,
    waivedCount: report.waived.length,
  });
}

export function acquire(lock) {
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lock);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const owner = readJson(join(lock, "owner"));
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age < 15000) {
      if (!owner) return;
      try {
        process.kill(owner.pid, 0);
        return;
      } catch (err) {
        if (err.code !== "ESRCH") return;
      }
    }
    const stale = lock + "." + randomUUID();
    renameSync(lock, stale);
    rmSync(stale, { recursive: true });
    mkdirSync(lock);
  }
  const path = join(lock, "owner"),
    id = randomUUID();
  atomic(path, { id, pid: process.pid, createdAt: Date.now() });
  return () => {
    if (readJson(path)?.id === id) rmSync(lock, { recursive: true });
  };
}
