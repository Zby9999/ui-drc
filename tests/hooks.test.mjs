import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const bin = resolve("bin/ui-drc.mjs");
const base = resolve(mkdtempSync(".hooks-"));
const env = { ...process.env, UI_DRC_RUNTIME_DIR: base, UI_DRC_DEBUG: "1" };
delete env.UI_DRC_URL;
after(() => {
  try {
    execFileSync(process.execPath, [bin, "daemon", "stop"], { env });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function cli(cwd, args, input = "", extra = {}) {
  return new Promise((ok, fail) => {
    const child = execFile(
      process.execPath,
      [bin, ...args],
      { cwd, env: { ...env, ...extra }, timeout: 9000 },
      (err, stdout, stderr) => {
        if (err) fail(err);
        else ok({ stdout: stdout.trim(), stderr });
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function server(t, cwd) {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    require("node:http").createServer((req,res)=>{
      require("node:fs").appendFileSync("hits",req.url+"\\n");
      if(req.url==="/hang")return;
      if(req.url==="/redirect" || (req.url==="/switch" && req.headers["user-agent"].includes("Chrome")))res.writeHead(302,{Location:"/login"});
      else res.setHeader("Content-Type",req.url==="/api"?"application/json":"text/html");
      if(req.url.split("?")[0]==="/subtle"){
        res.end('<!doctype html><body style="margin:0;background:#fff;padding:16px"><span id="cap" style="color:#e0e0df;font:12px Arial">@caption</span></body>');
        return;
      }
      res.end('<!doctype html><button id="save" style="display:block;width:180px;height:64px;padding-top:25px">Save</button>'+
        (req.url.split("?")[0]==="/review"?"":'<div id="clip" style="height:12px;overflow:hidden;font:24px/32px sans-serif">Clipped text</div>'));
    }).listen(0,"127.0.0.1",function(){process.send(this.address().port)});
  `,
    ],
    { cwd, stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  t.after(async () => {
    if (child.kill()) await once(child, "exit");
  });
  return "http://127.0.0.1:" + (await once(child, "message"))[0];
}

function fixture(host = "codex") {
  const cwd = mkdtempSync(join(base, "repo-"));
  execFileSync("git", ["init", "-q"], { cwd });
  const edit = (file = "view.css", value = "a{}") => writeFileSync(join(cwd, file), value);
  const payload = {
    cwd,
    session_id: cwd,
    turn_id: "one",
    conversationId: cwd,
    invocationNum: 0,
    terminationReason: "NO_TOOL_CALL",
    editedUiFiles: ["view.css"],
  };
  if (host === "agy") {
    delete payload.cwd;
    payload.workspacePaths = [cwd];
  }
  const run = (event, data = {}, url) =>
    cli(
      base,
      ["hook", "--host", host, "--event", event],
      typeof data === "string" ? data : JSON.stringify({ ...payload, ...data }),
      url ? { UI_DRC_URL: url } : {},
    );
  const start = async () => {
    if (host !== "generic") assert.equal((await run("turn-start")).stdout, "");
  };
  const stop = (url, data) => run("stop", data, url);
  const receipt = join(
    base,
    "workspaces",
    createHash("sha256").update(cwd).digest("hex"),
    "last-inspect.json",
  );
  return { cwd, edit, start, stop, run, receipt };
}
function skip(result, why) {
  assert.equal(result.stdout, "");
  if (why) assert.match(result.stderr, new RegExp(why));
}
for (const host of ["agy", "claude", "codex", "generic"]) {
  test(host + " malformed stdin and unknown flag", async () => {
    const f = fixture(host);
    skip(await f.stop(null, "{"));
    skip(await cli(base, ["hook", "--bad"]));
  });
  test(host + " native continuation and abnormal completion", async () => {
    const f = fixture(host);
    for (const data of host === "agy"
      ? [
          { continuationActive: true },
          { executionNum: 1 },
          { fullyIdle: false },
          { terminationReason: "ERROR" },
        ]
      : host === "generic"
        ? [{ nudgedThisRun: true }]
        : [{ stop_hook_active: true }])
      skip(
        await f.stop(null, data),
        /fullyIdle|terminationReason/.test(JSON.stringify(data))
          ? "abnormal_termination"
          : "host_continuation_active",
      );
  });
  test(host + " historical dirty UI and backend edit", async () => {
    const f = fixture(host);
    f.edit();
    await f.start();
    f.edit("server.ts");
    skip(await f.stop(null, { editedUiFiles: ["server.ts"] }), "no_ui_edits_in_turn");
  });
  test(host + " bad URL, redirect, JSON and hung probe", async (t) => {
    const f = fixture(host),
      url = await server(t, f.cwd);
    await f.start();
    f.edit();
    skip(await f.stop("http://example.invalid"), "url_blocked_by_allowlist");
    for (const path of ["/redirect", "/api", "/hang"])
      skip(await f.stop(url + path), "auth_wall_or_http_error");
    assert.doesNotMatch(readFileSync(join(f.cwd, "hits"), "utf8"), /login/);
  });
  test(host + " DFM alone silently passes with v2 receipt", async (t) => {
    const f = fixture(host),
      url = (await server(t, f.cwd)) + "/review";
    await f.start();
    f.edit();
    skip(await f.stop(url), "no_drc_violations");
    const r = JSON.parse(readFileSync(f.receipt));
    assert.deepEqual(r, {
      schemaVersion: 2,
      cwd: f.cwd,
      url,
      ts: r.ts,
      drcViolationCount: 0,
      dfmReviewCount: 1,
      waivedCount: 0,
    });
    assert.ok(r.ts > 0 && r.ts <= Date.now());
    skip(await f.stop(url), "already_inspected_after_edit");
    t.diagnostic(JSON.stringify(r));
  });
  test(host + " concurrent Stop, real clipping, repeated turn", async (t) => {
    const f = fixture(host),
      url = await server(t, f.cwd);
    f.edit();
    await f.start();
    f.edit("view.css", "button{}");
    const results = await Promise.all([f.stop(url), f.stop(url)]);
    const baton = results.find((x) => x.stdout);
    assert.ok(baton, JSON.stringify(results));
    skip(
      results.find((x) => !x.stdout),
      "concurrent_lock_busy",
    );
    const msg = JSON.parse(baton.stdout);
    assert.deepEqual(
      msg,
      host === "generic"
        ? { action: "continue", reason: msg.reason }
        : { decision: host === "agy" ? "continue" : "block", reason: msg.reason },
    );
    assert.ok(msg.reason.length <= 1600);
    assert.match(msg.reason, /\d+px/);
    assert.match(msg.reason, /--selector "#clip"/);
    assert.match(msg.reason, /loupe\.png/);
    assert.ok(existsSync(msg.reason.match(/cropPath: (.*\.png)/)[1]));
    f.edit("view.css", "again{}");
    skip(await f.stop(url), "turn_already_continued");
    t.diagnostic(msg.reason);
  });
}

test("only owned listeners are probed and ambiguity skips", async (t) => {
  const f = fixture(),
    other = fixture();
  await server(t, other.cwd);
  await server(t, f.cwd);
  await server(t, f.cwd);
  await f.start();
  f.edit();
  skip(await f.stop(), "ambiguous_local_urls");
  assert.ok(!existsSync(join(other.cwd, "hits")));
});
test("route map wins for an owned server", async (t) => {
  const f = fixture();
  await server(t, f.cwd);
  f.edit(".ui-drc.json", JSON.stringify({ hook: { routeMap: { "**/*.css": "/review" } } }));
  await f.start();
  f.edit();
  skip(await f.stop(), "no_drc_violations");
  assert.equal(new URL(JSON.parse(readFileSync(f.receipt)).url).pathname, "/review");
});
test("manual inspect suppresses Stop, edit reuses receipt route", async (t) => {
  const f = fixture(),
    url = (await server(t, f.cwd)) + "/review";
  await f.start();
  f.edit();
  await cli(f.cwd, ["inspect", url]);
  skip(await f.stop(), "already_inspected_after_edit");
  f.edit("view.css", "main{}");
  skip(await f.stop(), "no_drc_violations");
});
test("install, dry-run, preserve unrelated handlers, remove and check static Pi syntax", async () => {
  const { cwd } = fixture();
  const init = async (...args) =>
    JSON.parse((await cli(cwd, ["init-hook", "--target", "all", ...args])).stdout);
  mkdirSync(join(cwd, ".claude"));
  const settings = join(cwd, ".claude/settings.json");
  const existing = { hooks: { Stop: [{ hooks: [{ command: "other" }] }] } };
  writeFileSync(settings, JSON.stringify(existing));
  const { files } = await init("--dry-run");
  assert.equal(files.length, 4);
  assert.ok(!existsSync(join(cwd, ".agents")));
  for (const { target, content } of files) {
    assert.doesNotMatch(content, /PostToolUse/);
    if (target === "pi") {
      for (const part of [
        "before_agent_start",
        "tool_result",
        "agent_before_settle",
        "nudgedThisRun",
        "custom_message",
        "--host",
        "generic",
      ])
        assert.ok(content.includes(part));
      await cliCheck(content);
    } else {
      const cfg = JSON.parse(content);
      const group = target === "agy" ? cfg["ui-drc"] : cfg.hooks;
      for (const event of [target === "agy" ? "PreInvocation" : "UserPromptSubmit", "Stop"]) {
        const last = group[event].at(-1);
        assert.equal(
          (target === "agy" ? last : last.hooks[0]).command,
          "ui-drc hook --host " + target + " --event " + (event === "Stop" ? "stop" : "turn-start"),
        );
      }
    }
  }
  await init();
  await init();
  for (const file of files) assert.equal(readFileSync(file.path, "utf8"), file.content);
  await init("--remove");
  assert.deepEqual(JSON.parse(readFileSync(settings)), existing);
  assert.ok(!existsSync(join(cwd, ".pi/extensions/ui-drc-hook.ts")));
});
test("init-hook --shadow installs non-blocking Stop commands, graduates cleanly, and removes cleanly", async () => {
  const { cwd } = fixture();
  const init = async (...args) =>
    JSON.parse((await cli(cwd, ["init-hook", "--target", "all", ...args])).stdout);
  mkdirSync(join(cwd, ".claude"));
  const settings = join(cwd, ".claude/settings.json");
  const existing = { hooks: { Stop: [{ hooks: [{ command: "other" }] }] } };
  writeFileSync(settings, JSON.stringify(existing));

  const { files } = await init("--shadow", "--dry-run");
  assert.equal(files.length, 4);
  for (const { target, content } of files) {
    if (target === "pi") {
      assert.match(content, /"--host",\s*"generic",\s*"--event",\s*"stop",\s*"--shadow"/);
      await cliCheck(content);
    } else {
      const cfg = JSON.parse(content);
      const group = target === "agy" ? cfg["ui-drc"] : cfg.hooks;
      const startEntry = group[target === "agy" ? "PreInvocation" : "UserPromptSubmit"].at(-1);
      const stopEntry = group.Stop.at(-1);
      assert.equal(
        (target === "agy" ? startEntry : startEntry.hooks[0]).command,
        "ui-drc hook --host " + target + " --event turn-start",
      );
      assert.equal(
        (target === "agy" ? stopEntry : stopEntry.hooks[0]).command,
        "ui-drc hook --host " + target + " --event stop --shadow",
      );
    }
  }

  // Install shadow, re-install idempotently, graduate to enforce, then remove
  await init("--shadow");
  const repeat = await init("--shadow");
  assert.ok(repeat.files.every((f) => f.changed === false));
  const graduate = await init();
  assert.ok(graduate.files.every((f) => f.changed === true));
  await init("--shadow");
  await init("--remove");
  assert.deepEqual(JSON.parse(readFileSync(settings)), existing);
  assert.ok(!existsSync(join(cwd, ".pi/extensions/ui-drc-hook.ts")));
});
test("shadow mode via --shadow never blocks on real DRC page, writes receipt, strips URL query/hash, and feeds ui-drc stats", async (t) => {
  const f = fixture("agy"),
    baseUrl = await server(t, f.cwd),
    urlWithSecrets = baseUrl + "/checkout?token=secret_tok_999&user=alice#billing";
  await f.start();
  f.edit();
  const payload = JSON.stringify({
    workspacePaths: [f.cwd],
    conversationId: f.cwd,
    turn_id: "one",
    invocationNum: 0,
    terminationReason: "NO_TOOL_CALL",
  });
  const res = await cli(
    base,
    ["hook", "--host", "agy", "--event", "stop", "--shadow"],
    payload,
    { UI_DRC_URL: urlWithSecrets },
  );
  skip(res, "shadow_would_block");
  // Receipt was still written
  const r = JSON.parse(readFileSync(f.receipt, "utf8"));
  assert.equal(r.schemaVersion, 2);
  assert.ok(r.drcViolationCount >= 1);

  // Telemetry JSONL exists, is gitignored, and never leaks query/hash/tokens
  const ledgerPath = join(f.cwd, ".ui-drc", "telemetry.jsonl");
  assert.ok(existsSync(ledgerPath));
  const raw = readFileSync(ledgerPath, "utf8");
  assert.doesNotMatch(raw, /secret_tok_999|user=alice|#billing|127\.0\.0\.1/);
  const [entry] = raw.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(entry.path, "/checkout");
  assert.equal(entry.mode, "shadow");
  assert.equal(entry.outcome, "would_block");
  assert.equal(entry.wouldBlock, true);
  assert.ok(entry.drcCategories.includes("vertical-clipping"));
  assert.ok(entry.durationMs >= 0);

  // ui-drc stats --json reflects wouldBlock: 1 accurately
  const statsRes = await cli(f.cwd, ["stats", "--dir", f.cwd, "--json"]);
  const stats = JSON.parse(statsRes.stdout);
  assert.equal(stats.totalScans, 1);
  assert.equal(stats.shadowScans, 1);
  assert.equal(stats.wouldBlock, 1);
  assert.equal(stats.wouldBlockRate, 1);
  assert.equal(stats.drcByRule["vertical-clipping"], 1);
});

test("shadow mode via .ui-drc.json hook.shadow never blocks on real DRC page and records DFM-only shadow cleanly", async (t) => {
  const f = fixture("codex"),
    baseUrl = await server(t, f.cwd);
  f.edit(".ui-drc.json", JSON.stringify({ hook: { shadow: true } }));
  await f.start();
  f.edit("view.css", "a{color:red}");
  skip(await f.stop(baseUrl + "/broken?session=xyz"), "shadow_would_block");

  // Second turn on DFM-only route
  await f.run("turn-start", { turn_id: "two" });
  f.edit("view.css", "a{color:blue}");
  skip(await f.stop(baseUrl + "/review?token=abc", { turn_id: "two" }), "no_drc_violations");

  const stats = JSON.parse((await cli(f.cwd, ["stats", "--dir", f.cwd, "--json"])).stdout);
  assert.equal(stats.totalScans, 2);
  assert.equal(stats.shadowScans, 2);
  assert.equal(stats.wouldBlock, 1);
  assert.equal(stats.wouldBlockRate, 0.5);
  assert.ok(stats.drcByRule["vertical-clipping"] >= 1);
  assert.ok(stats.dfmByRule["optical-centering"] >= 1);

  const ledger = readFileSync(join(f.cwd, ".ui-drc", "telemetry.jsonl"), "utf8");
  assert.doesNotMatch(ledger, /session=xyz|token=abc/);
});

test("enforce mode hook records blocked telemetry with wouldBlock: false", async (t) => {
  const f = fixture("codex"),
    url = await server(t, f.cwd);
  await f.start();
  f.edit();
  const res = await f.stop(url + "/enforce?secret=123");
  assert.equal(JSON.parse(res.stdout).decision, "block");
  const ledger = readFileSync(join(f.cwd, ".ui-drc", "telemetry.jsonl"), "utf8");
  assert.doesNotMatch(ledger, /secret=123/);
  const [entry] = ledger.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.equal(entry.path, "/enforce");
  assert.equal(entry.mode, "enforce");
  assert.equal(entry.profile, "geometry");
  assert.equal(entry.outcome, "blocked");
  assert.equal(entry.wouldBlock, false);
});

test("hooks forward top-level config.profile, hook.profile, and policy.profile to inspectUrl and telemetry", async (t) => {
  const f = fixture("codex"),
    baseUrl = await server(t, f.cwd);

  // 1. Top-level config.profile: "a11y" catches #e0e0df on #fff (silent in geometry) and logs profile: "a11y"
  f.edit(".ui-drc.json", JSON.stringify({ profile: "a11y", hook: { shadow: true } }));
  await f.start();
  f.edit("view.css", "a{opacity:1}");
  skip(await f.stop(baseUrl + "/subtle"), "shadow_would_block");

  // 2. hook.profile overrides top-level config.profile: "geometry" silences #e0e0df and logs profile: "geometry"
  f.edit(".ui-drc.json", JSON.stringify({ profile: "full", hook: { profile: "geometry", shadow: true } }));
  await f.run("turn-start", { turn_id: "two" });
  f.edit("view.css", "a{opacity:0.9}");
  skip(await f.stop(baseUrl + "/subtle", { turn_id: "two" }), "no_drc_violations");

  // 3. Fallback to config.policy.profile: "full" catches #e0e0df and logs profile: "full"
  f.edit(".ui-drc.json", JSON.stringify({ policy: { profile: "full" }, hook: { shadow: true } }));
  await f.run("turn-start", { turn_id: "three" });
  f.edit("view.css", "a{opacity:0.8}");
  skip(await f.stop(baseUrl + "/subtle", { turn_id: "three" }), "shadow_would_block");

  const entries = readFileSync(join(f.cwd, ".ui-drc", "telemetry.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    entries.map((e) => [e.profile, e.outcome]),
    [
      ["a11y", "would_block"],
      ["geometry", "clean"],
      ["full", "would_block"],
    ],
  );

  const stats = JSON.parse((await cli(f.cwd, ["stats", "--dir", f.cwd, "--json"])).stdout);
  assert.deepEqual(stats.byProfile, { a11y: 1, full: 1, geometry: 1 });
});
function cliCheck(content) {
  execFileSync(process.execPath, ["--input-type=module", "--check"], { input: content });
}

test("stale lock reclaimed and missing Chromium never creates a receipt", async (t) => {
  const f = fixture(),
    url = await server(t, f.cwd);
  f.edit(".ui-drc.json", JSON.stringify({ hook: { useDaemon: false } }));
  await f.start();
  f.edit();
  const key = createHash("sha256")
    .update(JSON.stringify(["codex", f.cwd, f.cwd]))
    .digest("hex");
  const lock = join(base, "sessions", key + ".json.lock");
  mkdirSync(lock);
  utimesSync(lock, new Date(0), new Date(0));
  const result = await cli(
    f.cwd,
    ["hook", "--host", "codex", "--event", "stop"],
    JSON.stringify({ cwd: f.cwd, session_id: f.cwd, turn_id: "one" }),
    { UI_DRC_URL: url, PLAYWRIGHT_BROWSERS_PATH: join(f.cwd, "absent") },
  );
  skip(result, "timeout_or_error_fail_open");
  assert.match(result.stderr, /executable|browserType/i);
  assert.ok(!existsSync(lock) && !existsSync(f.receipt));
});
test("generic cooldown survives a new turn with identical edits", async (t) => {
  const f = fixture("generic"),
    url = await server(t, f.cwd);
  f.edit();
  assert.ok((await f.stop(url)).stdout);
  skip(await f.stop(url, { turn_id: "two" }), "cooldown");
});
test("agy mid-turn invocations do not reset the original baseline", async (t) => {
  const f = fixture("agy"),
    url = await server(t, f.cwd);
  await f.start();
  f.edit();
  skip(await f.run("turn-start", { invocationNum: 3 }));
  assert.equal(JSON.parse((await f.stop(url)).stdout).decision, "continue");
});
test("browser navigation cannot follow a redirect after a successful probe", async (t) => {
  const f = fixture(),
    url = await server(t, f.cwd);
  await f.start();
  f.edit();
  skip(await f.stop(url + "/switch"), "timeout_or_error_fail_open");
  assert.doesNotMatch(readFileSync(join(f.cwd, "hits"), "utf8"), /login/);
  assert.ok(!existsSync(f.receipt));
});
if (process.env.UI_DRC_BENCH === "1")
  test("skip-path p95 including Node startup", async (t) => {
    const f = fixture("agy");
    f.edit();
    await f.start();
    f.edit("server.ts");
    for (const [event, limit] of [
      ["turn-start", 35],
      ["stop", 100],
    ]) {
      const times = [];
      for (let i = 0; i < 30; i++) {
        const start = performance.now();
        const result = await f.run(event, { invocationNum: 2 });
        times.push(performance.now() - start);
        skip(result, event === "stop" ? "no_ui_edits_in_turn" : undefined);
      }
      const p95 = times.sort((a, b) => a - b)[28];
      t.diagnostic(event + " p95 " + p95.toFixed(2) + " ms");
      assert.ok(p95 <= limit);
    }
  });
