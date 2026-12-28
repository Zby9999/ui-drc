import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import pathUtil, { join, sep } from "node:path";

const inside = (root, path) => path === root || path.startsWith(root + sep);
function macListeners(root) {
  const lsof = (...args) =>
    execFileSync("lsof", ["-nP", ...args], {
      encoding: "utf8",
      timeout: 1200,
      stdio: ["ignore", "pipe", "ignore"],
    }).split("\n");
  const ports = new Map(),
    found = [];
  let pid;
  for (const row of lsof("-iTCP", "-sTCP:LISTEN", "-Fpn")) {
    if (row.startsWith("p")) pid = row.slice(1);
    const m = /^n(127\.0\.0\.1|\[::1\]|\*|0\.0\.0\.0|\[::\]):(\d+)$/.exec(row);
    if (!m) continue;
    if (!ports.has(pid)) ports.set(pid, []);
    ports.get(pid).push("http://" + (m[1] === "[::1]" ? "[::1]" : "127.0.0.1") + ":" + m[2]);
  }
  if (!ports.size) return [];
  for (const row of lsof("-a", "-p", [...ports.keys()].join(","), "-d", "cwd", "-Fpn")) {
    if (row.startsWith("p")) pid = row.slice(1);
    if (!row.startsWith("n") || !inside(root, row.slice(1))) continue;
    const cwd = realpathSync(row.slice(1));
    if (inside(root, cwd)) for (const url of ports.get(pid)) found.push({ cwd, url });
  }
  return found;
}

function linuxListeners(root) {
  const sockets = new Map(),
    found = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let data;
    try {
      data = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const row of data.trim().split("\n").slice(1)) {
      const cols = row.trim().split(/\s+/);
      if (cols[3] !== "0A") continue;
      const [addr, port] = cols[1].split(":");
      if (!/^(0100007F|0{8}|0{32}|0{24}01000000)$/.test(addr)) continue;
      sockets.set(
        "socket:[" + cols[9] + "]",
        "http://" + (addr.length === 32 ? "[::1]" : "127.0.0.1") + ":" + parseInt(port, 16),
      );
    }
  }
  for (const pid of readdirSync("/proc").filter((s) => /^\d+$/.test(s))) {
    try {
      const cwd = readlinkSync("/proc/" + pid + "/cwd");
      if (!inside(root, cwd)) continue;
      const dir = "/proc/" + pid + "/fd";
      for (const fd of readdirSync(dir)) {
        const url = sockets.get(readlinkSync(join(dir, fd)));
        if (url) found.push({ url, cwd });
      }
    } catch {
      /* process exited or not owned */
    }
  }
  return found;
}

function local(value) {
  try {
    const url = new URL(value);
    if (
      ["http:", "https:"].includes(url.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {}
}
async function html(url) {
  if (!url || /^\/(login|signin|oauth)(\/|$)/i.test(url.pathname)) return false;
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(250) });
    await res.body?.cancel();
    return res.ok && /^text\/html(?:;|$)/i.test(res.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

function infer(file) {
  const m = /(?:^|\/)(?:pages\/(.+)|app\/(.+)\/page)\.(tsx|jsx|vue|astro|html)$/.exec(file);
  const route = m && (m[1] || m[2]);
  if (route && /^[\w/-]+$/.test(route)) return "/" + route.replace(/(^|\/)index$/, "");
}

export async function resolveUrl(root, edits, config, prior) {
  const hook = config.hook ?? {};
  const routes = new Set(
    Object.entries(hook.routeMap ?? {})
      .filter(([glob]) => edits.some((file) => pathUtil.matchesGlob(file, glob)))
      .map(([, route]) => route),
  );
  const ambiguous = { skipReason: "ambiguous_local_urls" },
    blocked = { skipReason: "url_blocked_by_allowlist" },
    none = { skipReason: "no_local_html_url" };
  if (routes.size > 1) return ambiguous;
  const [route] = routes;
  const explicit = process.env.UI_DRC_URL || config.url || config.urls?.[0];
  const previous = local(prior);
  async function check(value, keep) {
    const base = local(value);
    if (!base) return blocked;
    const url = route ? new URL(route, base) : base;
    if (url.origin !== base.origin || !local(url)) return blocked;
    if (!route && !keep && base.pathname === "/" && !base.search && !base.hash) {
      const inferred = new Set(edits.map(infer).filter(Boolean));
      if (inferred.size > 1) return ambiguous;
      if (inferred.size) {
        const page = new URL([...inferred][0], base);
        if (await html(page)) return { url: page.href };
      }
    }
    return (await html(url)) ? { url: url.href } : { skipReason: "auth_wall_or_http_error" };
  }
  if (explicit) return check(explicit, true);
  if (previous) {
    const result = await check(prior, true);
    if (result.url || result === blocked) return result;
  }
  if (hook.routeStrategy === "configured-only" && !route) return none;
  const candidates =
    process.platform === "darwin"
      ? macListeners(root)
      : process.platform === "linux"
        ? linuxListeners(root)
        : [];
  const live = await Promise.all(
    candidates.map(async (c) => {
      if (!(await html(local(c.url)))) return;
      return { ...c, depth: edits.every((file) => inside(c.cwd, join(root, file))) ? c.cwd.length : 0 };
    }),
  );
  const depth = Math.max(...live.map((c) => c?.depth ?? -1));
  let urls = [...new Set(live.filter((c) => c?.depth === depth).map((c) => c.url))];
  if (!urls.length) return none;
  if (urls.length > 1 && edits.every((file) => /\.stories\./.test(file))) {
    const storybooks = await Promise.all(
      urls.map(async (url) => {
        try {
          const res = await fetch(url + "/index.json", {
            redirect: "manual",
            signal: AbortSignal.timeout(250),
          });
          if (
            res.ok &&
            res.headers.get("content-type")?.includes("application/json") &&
            (await res.json()).entries
          )
            return url;
        } catch {}
      }),
    );
    urls = storybooks.filter(Boolean);
  }
  if (urls.length !== 1) return ambiguous;
  return check(urls[0], false);
}
