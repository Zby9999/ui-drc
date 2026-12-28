import { connect } from "node:net";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { mkdirSync, lstatSync, writeFileSync, rmSync } from "node:fs";
import { childEnv, inspectLocal } from "./index.mjs";

export function runtimePaths() {
  const uid = process.getuid();
  const name = "ui-drc-" + uid;
  let dir = resolve(process.env.UI_DRC_RUNTIME_DIR || join(process.env.XDG_RUNTIME_DIR || tmpdir(), name));
  if (Buffer.byteLength(join(dir, "d.sock")) >= 100) dir = join("/tmp", name);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 511) !== 0o700)
    throw Error("Unsafe daemon runtime directory");
  return { dir, sockPath: join(dir, "d.sock"), lock: join(dir, "spawn.lock") };
}

function exchange(path, frame, deadline) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const timer = setTimeout(
      () => socket.destroy(Error("Client deadline exceeded")),
      Math.max(1, deadline - Date.now()),
    );
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk) => {
      data += chunk;
      if (!data.includes("\n")) return;
      try {
        const reply = JSON.parse(data);
        if (reply.ok) resolve(reply.result);
        else reject(Error(reply.message));
      } catch (e) {
        reject(e);
      }
      socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      reject(Error("Worker disconnected"));
    });
  });
}

function elect({ lock, sockPath, dir }) {
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      if (Date.now() - lstatSync(lock).mtimeMs > 8000) rmSync(lock, { force: true });
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    return;
  }
  try {
    // Probe again while holding the exclusive lock. A previous winner may just have bound.
    const probe = connect(sockPath);
    probe.on("connect", () => {
      probe.destroy();
      rmSync(lock, { force: true });
    });
    probe.on("error", (e) => {
      if (!["ENOENT", "ECONNREFUSED"].includes(e.code)) {
        rmSync(lock, { force: true });
        return;
      }
      rmSync(sockPath, { force: true });
      // macOS retains freed RGB allocations in medium magazines across captures.
      const worker = spawn(
        process.execPath,
        ["--expose-gc", "--optimize-for-size", fileURLToPath(new URL("./uds-daemon.mjs", import.meta.url))],
        {
          detached: true,
          stdio: "ignore",
          env: {
            ...childEnv(),
            ...(process.platform === "darwin" ? { MallocMediumZone: "0" } : {}),
            UI_DRC_RUNTIME_DIR: dir,
          },
        },
      );
      worker.on("error", () => rmSync(lock, { force: true }));
      worker.unref();
    });
  } catch (e) {
    rmSync(lock, { force: true });
    throw e;
  }
}

export async function daemonRequest(op, payload = {}) {
  let paths;
  try {
    paths = runtimePaths();
  } catch (e) {
    if (op === "inspect" && ["EACCES", "EROFS", "ENOENT"].includes(e.code)) return inspectLocal(payload);
    throw e;
  }
  const deadline = payload.deadline ?? Date.now() + 8000;
  const spawnUntil = Date.now() + Math.min(4000, (deadline - Date.now()) / 2);
  const frame = { v: 1, op: op === "start" ? "status" : op, payload };
  if (op === "inspect" && payload.mode !== "fast")
    frame.apiKey = payload.apiKey ?? process.env.OPENAI_API_KEY;
  const wire = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(wire) > 1048576) throw Error("Request exceeds 1 MiB");
  for (;;) {
    try {
      return await exchange(paths.sockPath, wire, deadline);
    } catch (e) {
      if (!["ENOENT", "ECONNREFUSED"].includes(e.code)) throw e;
      if (op === "status" || op === "stop") return { running: false };
      if (Date.now() >= spawnUntil) {
        if (op === "inspect" && Date.now() < deadline) return inspectLocal(payload);
        throw Error("Daemon startup deadline exceeded");
      }
      elect(paths);
      await delay(25 + Math.random() * 15);
    }
  }
}
