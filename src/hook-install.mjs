import { mkdirSync, readFileSync, existsSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const paths = {
  agy: ".agents/hooks.json",
  claude: ".claude/settings.json",
  codex: ".codex/hooks.json",
  pi: ".pi/extensions/ui-drc-hook.ts",
};
function update(target, original, remove) {
  if (target === "pi") {
    const template = readFileSync(new URL("./pi-hook.ts", import.meta.url), "utf8");
    if (original !== undefined && original !== template)
      throw Error("Refusing to replace a customized Pi extension");
    return remove ? null : template;
  }
  const cfg = JSON.parse(original ?? "{}");
  const object = (value) => value && typeof value === "object" && !Array.isArray(value);
  if (!object(cfg)) throw Error("Expected a settings object");
  const command = (event, timeout) => ({
    type: "command",
    command: "ui-drc hook --host " + target + " --event " + event,
    timeout,
  });
  const start = command("turn-start", 5),
    stop = command("stop", 10);
  if (target === "agy") {
    const value = { enabled: true, PreInvocation: [start], Stop: [stop] };
    if (Object.hasOwn(cfg, "ui-drc") && !isDeepStrictEqual(cfg["ui-drc"], value))
      throw Error("Existing ui-drc hook has custom settings");
    if (remove) delete cfg["ui-drc"];
    else cfg["ui-drc"] = value;
  } else {
    if (!Object.hasOwn(cfg, "hooks")) cfg.hooks = {};
    if (!object(cfg.hooks)) throw Error("Expected a hooks object");
    for (const [event, entry] of [
      ["UserPromptSubmit", start],
      ["Stop", stop],
    ]) {
      const handlers = cfg.hooks[event] ?? [];
      const group = { hooks: [entry] };
      const keep = handlers.filter((item) => !isDeepStrictEqual(item, group));
      if (!remove) keep.push(group);
      if (keep.length) cfg.hooks[event] = keep;
      else delete cfg.hooks[event];
    }
    if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  }
  if (remove && isDeepStrictEqual(cfg, JSON.parse(original ?? "{}"))) return original;
  return JSON.stringify(cfg, null, 2) + "\n";
}

export function initHooks({ target = "all", dir = process.cwd(), dryRun = false, remove = false } = {}) {
  if (target !== "all" && !Object.hasOwn(paths, target)) throw Error("Unknown host: " + target);
  const files = (target === "all" ? Object.keys(paths) : [target]).map((target) => {
    const path = resolve(dir, paths[target]);
    const original = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const content = update(target, original, remove);
    return { target, path, content, changed: content !== original && !(remove && original === undefined) };
  });
  if (!dryRun)
    for (const { path, content, changed } of files) {
      if (!changed) continue;
      if (content === null) {
        rmSync(path);
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, content, { flag: "wx", mode: existsSync(path) ? statSync(path).mode : 0o600 });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    }
  return {
    dryRun,
    files: dryRun ? files : files.map(({ target, path, changed }) => ({ target, path, changed })),
  };
}
