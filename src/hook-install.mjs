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

function renderPiTemplate(base, shadow) {
  if (!shadow) return base;
  return base.replace(
    '["hook", "--host", "generic", "--event", "stop"]',
    '["hook", "--host", "generic", "--event", "stop", "--shadow"]',
  );
}

function update(target, original, remove, shadow) {
  if (target === "pi") {
    const base = readFileSync(new URL("./pi-hook.ts", import.meta.url), "utf8");
    const enforceTpl = renderPiTemplate(base, false);
    const shadowTpl = renderPiTemplate(base, true);
    if (original !== undefined && original !== enforceTpl && original !== shadowTpl)
      throw Error("Refusing to replace a customized Pi extension");
    return remove ? null : shadow ? shadowTpl : enforceTpl;
  }
  const cfg = JSON.parse(original ?? "{}");
  const object = (value) => value && typeof value === "object" && !Array.isArray(value);
  if (!object(cfg)) throw Error("Expected a settings object");
  const command = (event, timeout, isShadow = false) => ({
    type: "command",
    command: "ui-drc hook --host " + target + " --event " + event + (isShadow ? " --shadow" : ""),
    timeout,
  });
  const start = command("turn-start", 5, false);
  const stopEnforce = command("stop", 10, false);
  const stopShadow = command("stop", 10, true);
  const stop = shadow ? stopShadow : stopEnforce;
  if (target === "agy") {
    const enforceVal = { enabled: true, PreInvocation: [start], Stop: [stopEnforce] };
    const shadowVal = { enabled: true, PreInvocation: [start], Stop: [stopShadow] };
    const value = shadow ? shadowVal : enforceVal;
    if (
      Object.hasOwn(cfg, "ui-drc") &&
      !isDeepStrictEqual(cfg["ui-drc"], enforceVal) &&
      !isDeepStrictEqual(cfg["ui-drc"], shadowVal)
    )
      throw Error("Existing ui-drc hook has custom settings");
    if (remove) delete cfg["ui-drc"];
    else cfg["ui-drc"] = value;
  } else {
    if (!Object.hasOwn(cfg, "hooks")) cfg.hooks = {};
    if (!object(cfg.hooks)) throw Error("Expected a hooks object");
    for (const [event, entry, managed] of [
      ["UserPromptSubmit", start, [{ hooks: [start] }]],
      ["Stop", stop, [{ hooks: [stopEnforce] }, { hooks: [stopShadow] }]],
    ]) {
      const handlers = cfg.hooks[event] ?? [];
      const group = { hooks: [entry] };
      const keep = handlers.filter((item) => !managed.some((m) => isDeepStrictEqual(item, m)));
      if (!remove) keep.push(group);
      if (keep.length) cfg.hooks[event] = keep;
      else delete cfg.hooks[event];
    }
    if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  }
  if (remove && isDeepStrictEqual(cfg, JSON.parse(original ?? "{}"))) return original;
  return JSON.stringify(cfg, null, 2) + "\n";
}

export function initHooks({
  target = "all",
  dir = process.cwd(),
  shadow = false,
  dryRun = false,
  remove = false,
} = {}) {
  if (target !== "all" && !Object.hasOwn(paths, target)) throw Error("Unknown host: " + target);
  const files = (target === "all" ? Object.keys(paths) : [target]).map((target) => {
    const path = resolve(dir, paths[target]);
    const original = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const content = update(target, original, remove, Boolean(shadow));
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
