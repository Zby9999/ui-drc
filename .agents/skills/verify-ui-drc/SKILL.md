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

### 3. Loopback `--cdp` Live-Tab Attach & `auditPage(page)` SDK

Launch an isolated headless Chromium with `--remote-debugging-port=0` and a fresh `--user-data-dir`, open an interactive client-only state on a local `:0` fixture, and verify both CLI and SDK paths:

```sh
node bin/ui-drc.mjs inspect --cdp "http://127.0.0.1:<cdp-port>" --no-crops
node bin/ui-drc.mjs inspect --cdp "http://127.0.0.1:<cdp-port>" --tab-url "*/workspace*" --selector "#live-popover" --profile full --no-crops
```

Verify:
- `schemaVersion === 2`, `metrics.apiCalls === 0`, default `--profile geometry` vs `--profile a11y|full` routing matches calibration rules, and `auditPage(page, opts)` (`import { auditPage } from "ui-drc"`) produces identical findings without navigating or closing the tab.
- Attached inspection stays `<= 400ms` full-viewport (`<= 250ms` with `--selector`), leaves zero leftover `<style>` tags, restores scroll position, and does not spawn the UDS daemon.
- Non-loopback `--cdp` endpoints (e.g. `http://192.168.1.25:9222`, `http://0.0.0.0:9222`) exit `1` by default without connecting or echoing credentials.

### 4. Concurrent Whole-Site `ui-drc sweep`, `--storage-state` & Zero-CDN HTML Inspector

Drive `bin/ui-drc.mjs sweep` against an isolated multi-page local `:0` fixture (including clean, DRC, DFM, duplicate `/blog/post-*` template routes, a `/logout` trap link, and a cookie-authenticated `/dashboard` route):

```sh
node bin/ui-drc.mjs sweep "http://127.0.0.1:<port>" \
  --max-pages 24 --max-per-template 2 --concurrency 6 \
  --storage-state "$TMP_DIR/auth.json" \
  --html "$TMP_DIR/sweep-report"
node bin/ui-drc.mjs sweep --help
```

Verify:
- `sweep --help` and `--help` stay `<= 50ms` with zero third-party top-level imports in `bin/ui-drc.mjs`.
- 16 local screens at `--concurrency 6` finish in `<= 6,000ms` with `metrics.apiCalls === 0`, `schemaVersion === 2`, `kind === "sweep"`, and `screens[]` sorted by DRC severity descending.
- Template dedup collapses `/blog/post-*` to `<= 2`, `/logout` is never requested, `--storage-state` accesses `/dashboard` without leaking cookies or URL query/hash into stdout, `data.json`, or `index.html`.
- `$TMP_DIR/sweep-report/index.html` opens cleanly over `file://` with zero external CDN requests, interactive status/viewport filters, toggleable red DRC / amber DFM bounding boxes, 2× crops/`LoupeStrip`, and Triage-by-Exception (only flagged screens written to `shots/` and `crops/`).

### 5. Multi-Host Hook Schema, Shadow Mode (`--shadow`) & Field Telemetry (`ui-drc stats`)

```sh
node bin/ui-drc.mjs init-hook --target all --dry-run
node bin/ui-drc.mjs init-hook --target all --shadow --dry-run
node bin/ui-drc.mjs stats --help
```

Verify JSON/TS templates render cleanly for `agy`, `claude`, `codex`, and `pi` without modifying the repo. When verifying hook logic changes, pipe a synthetic `Stop` payload to `node bin/ui-drc.mjs hook --host agy --event stop` (and `--shadow`) in an isolated temp git repo with `UI_DRC_URL` pinned to the local `:0` fixture and confirm:
- Real DRC page (enforce mode) emits camelCase `{"decision":"continue","reason":"..."}` (`<= 1,600` chars) and exits `0`.
- Real DRC page (`--shadow` or `.ui-drc.json` `"hook": { "shadow": true }`) emits empty stdout, exits `0`, writes v2 `last-inspect.json`, appends one privacy-safe JSONL line to `<repo>/.ui-drc/telemetry.jsonl` (URL query/hash/tokens stripped, `.ui-drc/` gitignored, `wouldBlock: true`), and `node bin/ui-drc.mjs stats --dir <repo> --json` reports `wouldBlock: 1` accurately in `< 40ms`.
- DFM-only page emits empty stdout, writes v2 `last-inspect.json` (`drcViolationCount: 0, dfmReviewCount >= 1`), and exits `0` (with `UI_DRC_DEBUG=1` logging `no_drc_violations` on stderr).

### 6. Off-Happy-Path Probes (Pick Relevant Adjacents)

- Unknown flag: `node bin/ui-drc.mjs inspect <url> --unknown-flag` -> exit `1` naming the unknown option.
- Bad viewport: `node bin/ui-drc.mjs inspect <url> --viewport abc` -> exit `1` (`Invalid viewport`).
- Empty selector: `node bin/ui-drc.mjs inspect <url> --selector ""` -> note current behavior (treated as unset; check if changed).
- Malformed hook stdin: `echo '{bad' | node bin/ui-drc.mjs hook --host agy --event stop` -> fail-open exit `0`, empty stdout.

### 7. Passive samples and labels (v1.2.1)

Use an isolated `UI_DRC_RUNTIME_DIR`. For routine checks redirect `UI_DRC_SAMPLES_DIR` to a private temporary directory. To verify actual user defaults, inventory the configured pool first, unset both sampling environment variables and omit CLI recording flags. Run the same dirty inspect twice. Check row counts, SHA-256 filenames, unchanged mtimes, 2× crop identity, 1× context dimensions and absence of sentinel copy, selectors, cookie and query values in JSONL. Pass a regular file as `--samples-dir` and confirm the same verdict.

In a temporary Git repo, send agy turn-start before each edit, then stop with `--shadow` after each edit. Use one conversation, distinct turn IDs, invocationNum 0 and terminationReason NO_TOOL_CALL. Change dirty to clean and check `stats --dir <repo> --json` for resolved > 0 and implicitFixRate 1. In Chromium open the sweep report via file://, click all three labels across both tracks, reload, download Export Labels JSONL and inspect the actual rows and console. Remove only probe records and unshared probe images.

## Cleanup

Always run `node bin/ui-drc.mjs daemon stop`, close the temp HTTP server, and remove `$TMP_DIR`.
