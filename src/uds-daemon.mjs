import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { runtimePaths } from "./daemon-client.mjs";
import { launchBrowser, inspectWithBrowser } from "./index.mjs";

const { sockPath, lock } = runtimePaths();
const idleTimeoutMs = Number(process.env.UI_DRC_IDLE_MS) || 60000;
const sockets = new Set();
const queue = new Set();
let activeRequests = 0,
  contextsServed = 0,
  idle,
  stopping = false;
const start = performance.now();
const browser = await launchBrowser();
let launchMs = performance.now() - start;

async function acquire(signal) {
  if (activeRequests < 4) {
    activeRequests++;
    return;
  }
  await new Promise((resolve, reject) => {
    const cancel = () => {
      queue.delete(grant);
      reject(signal.reason);
    };
    function grant() {
      queue.delete(grant);
      signal.removeEventListener("abort", cancel);
      resolve();
    }
    queue.add(grant);
    signal.addEventListener("abort", cancel, { once: true });
  });
}
function release() {
  const next = queue.values().next().value;
  if (next) next();
  else activeRequests--;
}
function arm() {
  clearTimeout(idle);
  if (!stopping && !sockets.size && !activeRequests) idle = setTimeout(stop, idleTimeoutMs);
}
async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(idle);
  server.close();
  for (const socket of sockets) socket.destroy();
  await browser.close();
}
async function dispatch({ v, op, payload, apiKey }, controller) {
  if (v !== 1) throw Error("Invalid protocol version");
  if (op === "status")
    return {
      running: true,
      pid: process.pid,
      sockPath,
      activeRequests,
      queuedRequests: queue.size,
      contextsServed,
      openContexts: browser.contexts().length,
      idleTimeoutMs,
    };
  if (op === "stop") return { stopping: true };
  if (op !== "inspect") throw Error("Invalid request");
  await acquire(controller.signal);
  try {
    controller.signal.throwIfAborted();
    const cold = launchMs;
    launchMs = 0;
    contextsServed++;
    return await inspectWithBrowser(browser, { ...payload, apiKey }, controller, cold);
  } finally {
    release();
    arm();
  }
}

const server = createServer((socket) => {
  clearTimeout(idle);
  sockets.add(socket);
  const controller = new AbortController();
  socket.on("close", () => {
    controller.abort();
    sockets.delete(socket);
    arm();
  });
  socket.on("error", () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  socket.setEncoding("utf8");
  let data = "";
  socket.on("data", async (chunk) => {
    data += chunk;
    if (data.length > 1048576) return socket.destroy();
    if (!data.includes("\n")) return;
    socket.removeAllListeners("data");
    socket.setTimeout(0);
    try {
      const frame = JSON.parse(data);
      const result = await dispatch(frame, controller);
      socket.end(JSON.stringify({ ok: true, result }) + "\n", frame.op === "stop" ? stop : undefined);
    } catch (e) {
      if (!socket.destroyed) socket.end(JSON.stringify({ ok: false, message: e.message }) + "\n");
    }
  });
});
browser.on("disconnected", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
server.on("error", stop);
server.listen(sockPath, () => {
  rmSync(lock, { force: true });
  arm();
});
