import { mkdirSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
