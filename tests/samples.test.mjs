import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sampleOptions } from "../src/config.mjs";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "ui-drc-samples-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("sampling defaults off and merges user, project, environment and explicit options", t => {
  const cwd = temp(t);
  const env = { HOME: cwd };
  assert.equal(sampleOptions({ cwd }, env).recordSamples, false);
  mkdirSync(join(cwd, ".config/ui-drc"), { recursive: true });
  writeFileSync(join(cwd, ".config/ui-drc/config.json"), '{"recordSamples":true,"samplesDir":"user"}');
  assert.equal(sampleOptions({ cwd }, env).recordSamples, true);
  writeFileSync(join(cwd, ".ui-drc.json"), '{"recordSamples":false,"samplesDir":"repo"}');
  assert.deepEqual(sampleOptions({ cwd }, env), { recordSamples: false, samplesDir: join(cwd, "repo") });
  Object.assign(env, { UI_DRC_RECORD_SAMPLES: "1", UI_DRC_SAMPLES_DIR: "env" });
  assert.deepEqual(sampleOptions({ cwd }, env), { recordSamples: true, samplesDir: join(cwd, "env") });
  assert.deepEqual(sampleOptions({ cwd, recordSamples: false, samplesDir: "cli" }, env),
    { recordSamples: false, samplesDir: join(cwd, "cli") });
});

test("auditPage records private numeric samples and reuses both PNGs across scans", async t => {
  const { chromium } = await import("playwright");
  const { auditPage } = await import("ui-drc");
  const samplesDir = temp(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  await page.setContent('<div class="privateClass" style="margin:100px;width:240px;height:14px;overflow:hidden;font:600 22px/28px Arial">SecretCopy</div>');
  const options = { samplesDir, url: "https://private.invalid/a?secret=1#privateHash", recordSamples: true };
  for (let i = 0; i < 2; i++) {
    const report = await auditPage(page, { ...options, outDir: samplesDir });
    assert.ok(report.hasViolations);
  }
  const raw = readFileSync(join(samplesDir, "samples.jsonl"), "utf8");
  assert.doesNotMatch(raw, /private|SecretCopy|secret|selector|waiveReason/);
  const rows = raw.trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 2);
  const [row] = rows;
  assert.equal(row.source, "auditPage");
  assert.match(row.domainHash, /^[a-f0-9]{16}$/);
  assert.ok(Object.keys(row.rawMeasurement.metrics).length);
  assert.deepEqual(readdirSync(join(samplesDir, "crops")), [row.cropSha256 + ".png"]);
  assert.deepEqual(readdirSync(join(samplesDir, "contexts")), [row.contextSha256 + ".png"]);
  assert.deepEqual(readFileSync(join(samplesDir, row.cropPath)), readFileSync(join(samplesDir, "drc-1.png")));
  const png = readFileSync(join(samplesDir, row.contextPath));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 384]);
  const ledger = join(samplesDir, "samples.jsonl");
  writeFileSync(ledger, '{"old":true}\n'.repeat(20000));
  await auditPage(page, options);
  const rotated = readFileSync(ledger, "utf8").trim().split("\n");
  assert.ok(rotated.length <= 20000);
  assert.equal(JSON.parse(rotated.at(-1)).cropSha256, row.cropSha256);
  assert.ok((await auditPage(page, { ...options, samplesDir: join(samplesDir, "drc-1.png") })).hasViolations);
});
