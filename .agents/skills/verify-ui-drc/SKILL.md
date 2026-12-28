---
name: verify-ui-drc
description: "End-to-end runtime verification recipe for the ui-drc CLI, UDS daemon, 2x LoupeStrip artifacts, and multi-host Stop Hooks."
---

# Verify `ui-drc`

Drive the real CLI binary (`bin/ui-drc.mjs`), per-UID UDS worker daemon, PNG artifact output, and host hook entrypoints against an isolated local HTTP page. Do not substitute `npm test` or internal `import('./src/...')` calls for live runtime observation.

## Prerequisites & Isolation

- Node.js `>= 22.5` with Playwright Chromium installed (`pnpm exec playwright install chromium`).
- Always bind temporary test servers to `127.0.0.1:0` and write artifacts into a fresh `mktemp -d` directory.
- **Gotcha:** When spawning a Node HTTP fixture and calling `bin/ui-drc.mjs` from the same script, use async `execFile` (never `execFileSync`), or the event loop will deadlock and trigger `Client deadline exceeded`.
- Never touch unrelated local dev servers (such as `localhost:5175`) or sealed benchmark Holdout splits.

## Surfaces to Drive

### 1. Cold/Warm `inspect`, Snapshot Dump & `LoupeStrip` Artifacts

Serve a minimal HTML page containing one hard DRC defect (e.g., `overflow: hidden` vertically clipping text) and one DFM optical defect (e.g., an asymmetrically padded button) on `http://127.0.0.1:<port>/`:

```sh
node bin/ui-drc.mjs inspect "http://127.0.0.1:<port>/" \
  --out-dir "$TMP_DIR/out" \
  --dump-snapshot "$TMP_DIR/snap.json"
```

Verify from stdout JSON and disk:
- `schemaVersion === 2`, `hasViolations === true`, `hasReviewItems === true`, `metrics.apiCalls === 0`.
- `$TMP_DIR/snap.json` exists and is compact JSON (`<= 80 KB`).
- `drc.violations[0].cropPath` and `dfm.loupeStrip.path` exist on disk; `dfm.loupeStrip` fits `<= 768x272` and `estimatedTokens <= 300`. Open `loupe.png` visually when verifying crop/header changes to confirm unmodified interior pixels and non-clipped tile headers.

### 2. Warm `--selector` Loop & UDS Daemon Lifecycle

```sh
node bin/ui-drc.mjs inspect "http://127.0.0.1:<port>/" --selector "#skew" --no-crops
node bin/ui-drc.mjs daemon status
node bin/ui-drc.mjs daemon stop
```

Verify:
- Warm `--selector` completes in `<= 300ms` (`metrics.durationMs`) and scopes findings to the target element without writing crop files.
- `daemon status` reports `running: true` and `openContexts: 0` immediately after requests finish.
- `daemon stop` returns `{"stopping":true}` and leaves zero `uds-daemon` or orphan Chromium processes (`ps aux | grep '[u]ds-daemon'`).

### 3. Multi-Host Hook Schema & Fail-Open Runtime

```sh
node bin/ui-drc.mjs init-hook --target all --dry-run
```

Verify JSON/TS templates render cleanly for `agy`, `claude`, `codex`, and `pi` without modifying the repo. When verifying hook logic changes, pipe a synthetic `Stop` payload to `node bin/ui-drc.mjs hook --host agy --event stop` in an isolated temp git repo with `UI_DRC_URL` pinned to the local `:0` fixture and confirm:
- Real DRC page emits camelCase `{"decision":"continue","reason":"..."}` (`<= 1,600` chars) and exits `0`.
- DFM-only page emits empty stdout, writes v2 `last-inspect.json` (`drcViolationCount: 0, dfmReviewCount >= 1`), and exits `0` (with `UI_DRC_DEBUG=1` logging `no_drc_violations` on stderr).

### 4. Off-Happy-Path Probes (Pick Relevant Adjacents)

- Unknown flag: `node bin/ui-drc.mjs inspect <url> --unknown-flag` -> exit `1` naming the unknown option.
- Bad viewport: `node bin/ui-drc.mjs inspect <url> --viewport abc` -> exit `1` (`Invalid viewport`).
- Empty selector: `node bin/ui-drc.mjs inspect <url> --selector ""` -> note current behavior (treated as unset; check if changed).
- Malformed hook stdin: `echo '{bad' | node bin/ui-drc.mjs hook --host agy --event stop` -> fail-open exit `0`, empty stdout.

## Cleanup

Always run `node bin/ui-drc.mjs daemon stop`, close the temp HTTP server, and remove `$TMP_DIR`.
