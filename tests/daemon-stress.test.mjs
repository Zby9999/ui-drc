import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

function descendants(pid) {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const ids = new Set([pid]);
  for (const p of ids) for (const [child, parent] of rows) if (parent === p) ids.add(child);
  return ids;
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("16 cold clients share one worker, 20 killed clients leave no browser or worker", async (t) => {
  const dir = resolve(mkdtempSync(".stress-"));
  const opts = { env: { ...process.env, UI_DRC_RUNTIME_DIR: dir, UI_DRC_IDLE_MS: "1600" }, timeout: 25000 };
  const bin = "bin/ui-drc.mjs";
  const cli = async (...args) =>
    JSON.parse((await promisify(execFile)(process.execPath, [bin, ...args], opts)).stdout);
  const server = createServer((req, res) => {
    if (req.url === "/hang") return;
    res.end(
      `<!doctype html><style>body{height:${req.url === "/long" ? 11000 : 400}px}</style><button id="probe">Run</button><script>if(localStorage.visited)document.querySelector("button").remove();localStorage.visited=1</script>`,
    );
  });
  const victims = [];
  t.after(async () => {
    for (const child of victims) child.kill("SIGKILL");
    await cli("daemon", "stop").catch(() => {});
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const inspect = () => cli("inspect", url, "--selector", "#probe", "--no-crops");
  assert.equal((await cli("daemon", "status")).running, false);
  const results = await Promise.allSettled(Array.from({ length: 16 }, inspect));
  const ok = results.filter((r) => r.value?.schemaVersion === 2);
  t.diagnostic("cold " + ok.length + "/16");
  assert.equal(ok.length, 16, results.find((r) => r.reason)?.reason?.message);
  const status = () => cli("daemon", "status");
  const info = await status();
  assert.equal(info.contextsServed, 16);
  assert.equal(statSync(dir).mode & 511, 0o700);
  assert.ok(Buffer.byteLength(info.sockPath) < 100);
  const times = [];
  for (let i = 0; i < 9; i++) {
    const start = performance.now();
    await inspect();
    times.push(performance.now() - start);
  }
  const median = times.sort((a, b) => a - b)[4];
  t.diagnostic("selector p50 ms " + median);
  const exits = Array.from(
    { length: 20 },
    () =>
      new Promise((resolve) => {
        const child = execFile(process.execPath, [bin, "inspect", url + "/hang"], opts);
        victims.push(child);
        child.once("exit", (_, signal) => resolve(signal));
      }),
  );
  let busy;
  for (let i = 0; i < 60; i++) {
    busy = await status();
    if (busy.queuedRequests === 16) break;
    await delay(40);
  }
  assert.equal(busy.activeRequests, 4);
  assert.equal(busy.queuedRequests, 16);
  const pids = descendants(info.pid);
  assert.ok(pids.size > 1);
  await Promise.all(
    victims.map(async (child) => {
      await delay(Math.random() * 250);
      child.kill("SIGKILL");
    }),
  );
  assert.ok((await Promise.all(exits)).every((s) => s === "SIGKILL"));
  await delay(400);
  const drained = await status();
  assert.equal(drained.activeRequests + drained.queuedRequests + drained.openContexts, 0);
  for (const pid of descendants(info.pid)) pids.add(pid);
  await delay(7000);
  const orphans = [...pids].filter(alive);
  t.diagnostic("surviving processes " + orphans.length);
  assert.deepEqual(orphans, []);
  assert.equal((await status()).running, false);
  const file = dir + "/snapshot";
  const report = await cli("inspect", url + "/long", "--full-page", "--dump-snapshot", file, "--no-crops");
  assert.ok(JSON.parse(readFileSync(file)).meta.bands.length > 1);
  t.diagnostic("long peak MiB " + report.metrics.peakRssMB);
  assert.ok(report.metrics.peakRssMB <= 200);
  assert.ok(median <= 300);
});

test("daemon start, request deadline, and explicit stop close the process tree", async (t) => {
  const dir = resolve(mkdtempSync(".lifecycle-"));
  const opts = { env: { ...process.env, UI_DRC_RUNTIME_DIR: dir } };
  const cli = async (...args) =>
    JSON.parse((await promisify(execFile)(process.execPath, ["bin/ui-drc.mjs", ...args], opts)).stdout);
  const server = createServer(() => {});
  t.after(async () => {
    await cli("daemon", "stop").catch(() => {});
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { pid } = await cli("daemon", "start");
  assert.equal((await cli("daemon", "status")).pid, pid);
  const pids = descendants(pid);
  const script =
    'import {inspectUrl} from "./src/index.mjs";await inspectUrl("http://127.0.0.1:' +
    server.address().port +
    '",{budgetMs:250})';
  await assert.rejects(
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], opts),
    /deadline|Timeout/i,
  );
  await delay(200);
  assert.equal((await cli("daemon", "status")).openContexts, 0);
  assert.ok((await cli("daemon", "stop")).stopping);
  await delay(800);
  assert.deepEqual([...pids].filter(alive), []);
});
