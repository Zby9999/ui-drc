# ui-drc

Measure rendered web layouts in Chromium. The default fast scan runs locally with zero model tokens. It separates measured violations from optical details that need human judgment.

## Install and inspect

Use Node.js 22.5 or newer on macOS or Linux for built-in glob matching. From this checkout, install the locked dependencies with pnpm 10, install Chromium and put the CLI on your PATH.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
npm link --ignore-scripts
```

Run from your application directory with its preview already running. Replace the example URL and selector with the page and element you changed.

```sh
ui-drc inspect http://127.0.0.1:3000/settings --viewport 1280x800
ui-drc inspect http://127.0.0.1:3000/settings --selector "#save"
ui-drc inspect http://127.0.0.1:3000/settings --viewport 390x844 --full-page
ui-drc inspect http://127.0.0.1:3000/settings --profile a11y
ui-drc inspect --cdp http://127.0.0.1:9222 --tab-url "*127.0.0.1:3000*" --selector ".prop-panel"
ui-drc sweep http://127.0.0.1:3000 --max-pages 24 --concurrency 6 --viewport 1280x800 --html .ui-drc/sweep
ui-drc sweep https://staging.example.com --storage-state ./auth.json --viewports 1280x800,375x812 --html .ui-drc/sweep
ui-drc sweep --urls-file routes.txt --concurrency 6 --json
```

Each invocation prints one JSON report. Use one viewport per invocation. For URL scans, the worker starts on demand, reuses Chromium with a fresh context per scan and stops after 60 seconds idle. Manage it with `ui-drc daemon start`, `status` or `stop`. For `--cdp`, the CLI connects directly over loopback CDP without starting the UDS daemon, inspects the open tab in place without navigating or closing it, and disconnects cleanly.

| Inspect option | Effect |
| --- | --- |
| `--url <url>` | Supply the URL as a flag instead of a positional argument. |
| `--cdp <endpoint>` | Attach non-destructively to a live Chromium tab over loopback CDP (`127.0.0.1`, `localhost`, `[::1]`). |
| `--tab-url <glob>` | Select an open `http(s)://` tab matching `<glob>` when multiple tabs are open in `--cdp` mode. |
| `--allow-remote-cdp` | Explicitly opt in to a non-loopback `--cdp` endpoint (rejected by default). |
| `--viewport WxH` | Set the viewport in CSS pixels. Default is 1280x800. |
| `--selector <css>` or `--full-page` | Focus on one component or inspect the scrollable document. |
| `--profile geometry\|a11y\|full` | Select rule profile: default `geometry` (layout/geometry rules + APCA `\|Lc\| < 10` & WCAG `< 1.85` invisible-text circuit breaker), opt-in `a11y` contrast audit, or `full` combined audit. |
| `--out-dir <dir>`, `--no-crops` | Write PNG evidence to a directory (default `.ui-drc`) or keep it in memory. |
| `--config <path>` | Read policy and scoped waivers from another file. Default is `.ui-drc.json`. |
| `--dump-snapshot <path>` | Save raw measurements for offline replay. |
| `--no-daemon`, `--json` | Launch a dedicated browser or explicitly select the default JSON output. |
| `--mode fast\|escalate\|full` | Run local measurements, request System-2 review of pending items, or request a whole-view audit. |

### Playwright SDK (`auditPage`)

Embed `ui-drc` directly inside existing Playwright E2E tests or authenticated flows without re-navigating or mutating page JS state:

```js
import { auditPage } from "ui-drc";

const report = await auditPage(page, {
  profile: "geometry", // "geometry" | "a11y" | "full"
  selector: ".prop-panel",
  noCrops: true,
});
```

`auditPage(page, opts)` accepts `profile`, `selector`, `fullPage`, `policy`, `waivers`, `outDir`, `noCrops`, `dumpSnapshotPath`, and `budgetMs`, returning the same `schemaVersion: 2` JSON report with zero API tokens in default `fast` mode.

### Whole-site concurrent sweep (`ui-drc sweep`)

Scan an entire site in seconds with **zero LLM tokens** using one shared Chromium process and isolated `BrowserContext` workers:

```sh
ui-drc sweep http://127.0.0.1:3000 --max-pages 24 --concurrency 6 --viewport 1280x800 --html .ui-drc/sweep
ui-drc sweep https://staging.example.com --storage-state ./auth.json --viewports 1280x800,375x812 --html .ui-drc/sweep
ui-drc sweep --urls-file routes.txt --concurrency 6 --json
```

| Sweep option | Effect |
| --- | --- |
| `<originUrl>` | Automatic read-only same-origin discovery (`/sitemap.xml` with 500ms timeout + shallow `<a href>` BFS; never clicks `<button>` elements and skips `logout`/`signout`/`delete`/`remove`/binary downloads). |
| `--urls <u1,u2,...>`, `--urls-file <file>` | Scan an explicit list of URLs or paths without crawling. |
| `--max-pages <N>`, `--max-per-template <N>` | Cap total pages (default `20`) and collapse dynamic templates like `/blog/:slug` or `/products/:id` to at most `N` samples (default `2`). |
| `--concurrency <1..12>` | Parallel `BrowserContext` workers sharing one Chromium process (default `6`). |
| `--viewports <WxH,...>`, `--viewport <WxH>` | One or more viewports per route (default `1280x800`). |
| `--include <glob>`, `--exclude <glob>` | Filter routes by glob (repeatable or comma-separated). |
| `--storage-state <path>` | Load Playwright `storageState` JSON for authenticated routes (`chmod 600` recommended; cookies, tokens, and URL query/hash are never written to reports or logs). |
| `--html <dir>` | Write a self-contained, zero-CDN side-by-side HTML inspector (`index.html`, `data.json`, `shots/`, `crops/`) usable offline via `file://` or static hosting. |
| `--save-all-shots`, `--out-dir <dir>`, `--no-crops` | By default, Triage-by-Exception persists PNG screenshots and 2× crops only for flagged (DRC/DFM) screens; pass `--save-all-shots` to keep clean screen PNGs too. |

Both optional model modes use `OPENAI_API_KEY` and can transmit visual evidence externally. Escalation sends review crops and measurements only when DFM items exist. Full mode sends a page image and findings. Check `metrics` for actual usage.

## Read a report

An abbreviated example of the version 2 response follows.

```json
{
  "schemaVersion": 2,
  "url": "http://127.0.0.1:3000/settings",
  "viewport": { "width": 1280, "height": 800 },
  "hasViolations": true,
  "hasReviewItems": false,
  "drc": {
    "violations": [{
      "id": "drc-1",
      "category": "vertical-clipping",
      "geometry": { "selector": "#clip" },
      "measurements": { "clipPx": 18 },
      "summary": "Text extends past the vertical clip by 18px.",
      "cropPath": "/project/.ui-drc/drc-1.png"
    }]
  },
  "dfm": { "needs_review": [], "loupeStrip": null },
  "waived": [],
  "metrics": { "apiCalls": 0, "inputTokens": 0, "outputTokens": 0 }
}
```

Open the 2× crop for each violation. For optical observations, open `dfm.loupeStrip.path` and match the unmarked tiles by `loupeIndex`. Preserve intentional design choices. See the [agent skill](skills/ui-drc/SKILL.md) for the repair loop and scoped waivers using `data-drc-waive` or project configuration.

## Optional agent hooks

Run these commands in the target repository. Ensure the host can resolve `ui-drc` on its PATH. Dry-run prints the proposed file contents without writing them.

```sh
ui-drc init-hook --target all --dry-run
ui-drc init-hook --target codex --shadow
ui-drc init-hook --target codex
ui-drc init-hook --target codex --remove
ui-drc stats --days 7
ui-drc stats --days 7 --json
```

Use `--dir <project>` to select another directory. Choose a single host or `all`. Installation preserves unrelated handlers. Pass `--shadow` to deploy in non-blocking dark-launch mode first, then re-run without `--shadow` to graduate to blocking enforcement. Review and trust Codex hooks through `/hooks`.

| Target | File | Events |
| --- | --- | --- |
| agy | `.agents/hooks.json` | First PreInvocation and Stop |
| claude | `.claude/settings.json` | UserPromptSubmit and Stop |
| codex | `.codex/hooks.json` | UserPromptSubmit and Stop |
| pi | `.pi/extensions/ui-drc-hook.ts` | before_agent_start, tool_result and agent_before_settle |

The first three compare Git dirty files by modification time and size at turn boundaries. No per-tool hook is installed. Use separate worktrees for concurrent writers. Files restored to a clean Git state or deleted are outside this check. Pi tracks successful UI edit/write events in memory, so shell-only changes are outside its scope. Use `/ui-drc on|off|status` in Pi.

Set `UI_DRC_URL` to pin a loopback preview or configure `.ui-drc.json` at the repository root.

```json
{
  "urls": ["http://127.0.0.1:3000"],
  "hook": {
    "enabled": true,
    "shadow": false,
    "viewport": "1280x800",
    "routeMap": { "src/pages/settings/**": "/settings" }
  }
}
```

Without an explicit URL, the hook tries the same working directory's last inspection URL for up to 24 hours, then loopback listeners owned by processes working inside this repository. It probes for HTML with a 250ms timeout. A route map can select a path, otherwise automatic discovery can infer static pages or use the root. Ambiguous candidates, failed probes and unavailable browsers silently pass. The hook never starts a preview server.

Successful inspections atomically replace a per-directory `last-inspect.json` in the private runtime directory. Hooks skip edits covered by its timestamp. Only `drc.violations` can request one continuation. A DFM-only scan passes silently. The CLI exits 0 on hook errors and has a five-second watchdog. Use `UI_DRC_DEBUG=1` for skip reasons on stderr or `UI_DRC_DISABLED=1` to disable hooks. Reports, crops and receipts can contain page data and URLs. Avoid credentials in preview URLs.

### Local verifier samples and triage (v1.2.1)

Sampling defaults to off. Enable it for one scan with `ui-drc inspect <url> --record-samples`, or set `{"recordSamples":true}` in `~/.config/ui-drc/config.json`. The default directory is `~/.local/share/ui-drc/samples`. Each setting resolves independently, from lowest to highest priority:

1. User configuration
2. Project `.ui-drc.json` or the CLI's explicit `--config` file
3. `UI_DRC_RECORD_SAMPLES=1|0` and `UI_DRC_SAMPLES_DIR`
4. `--record-samples` and `--samples-dir <dir>`, or SDK `recordSamples` and `samplesDir`

URL, CDP, `auditPage`, sweep and hook scans append one `verifier-sample/v1` row per emitted DRC or DFM finding to `samples.jsonl`. Paths are relative to the sample directory. The ledger rotates at 20 MiB or 20,000 rows. Content-addressed PNGs are separate and retained across rotations. The recorder reuses unmarked 2× crops and extracts up to 512×384 CSS pixels at 1× for context. Off-band findings have null image fields. Recording failures leave the verdict unchanged.

Rows contain numeric and boolean measurements, geometry, category and the first 16 hex digits of SHA-256(hostname). **PNG pixels can contain sensitive text.** Recording is local and independent of `--no-crops`, which controls report artifacts. Set `UI_DRC_RECORD_SAMPLES=0` for private sessions or synthetic benchmarks. The test script disables ambient recording.

Open a sweep's `index.html` and choose **FIX**, **WAIVE (Not useful)** or **BORDERLINE** on a card. Click again to clear. Choices are saved per report in browser storage when available. **Export Labels JSONL** downloads current choices with screen and finding IDs, track, category, selector, label and timestamp. Review selectors before sharing. Labels do not change detection or apply waivers.

### Shadow mode (`--shadow`) & field telemetry (`ui-drc stats`)

To evaluate `ui-drc` on real daily edits before enabling blocking enforcement, install hooks with `--shadow` (`ui-drc init-hook --target <host> --shadow`), pass `--shadow` to `ui-drc hook`, or set `"hook": { "shadow": true }` in `.ui-drc.json`. Shadow mode runs the same Turn-Boundary Watermark Gate and `fast` local scan and updates `last-inspect.json`, but **never blocks `Stop`** (empty stdout, `exit 0` always) even when `drc.violations` are found.

Every executed hook scan appends one compact privacy-safe JSONL line to `<repo>/.ui-drc/telemetry.jsonl` (auto-gitignored via `.ui-drc/.gitignore`, rotated to stay `<= 5 MB` and `<= 5,000` lines). Telemetry strips URL origins, query strings, hashes, and credentials — recording only the URL `path`, `mode` (`"shadow"` or `"enforce"`), `profile` (`"geometry"`, `"a11y"`, or `"full"`), `outcome`, `drcCategories`, `dfmCategories`, `waivedCount`, `durationMs`, `wouldBlock`, `findingFingerprints`, and `ts`.

Each fingerprint is the first 12 hex digits of SHA-256(path|track|category|selector). `resolution` compares consecutive scans of the same path up to 24 hours apart. A missing fingerprint counts as resolved, a repeated one as persisted. `implicitFixRate` is resolved divided by both counts combined (zero without comparisons). Older rows without fingerprints break the comparison. Selector or content changes can also make findings disappear.

Summarize local rollout telemetry with zero third-party imports (`< 40ms`):

```sh
ui-drc stats [--dir <path>] [--days <N>] [--json]
```

`ui-drc stats` reports total UI turns scanned, `byProfile` counts (`geometry`, `a11y`, `full`, `unknown`), shadow `wouldBlock` count and rate, per-rule DRC and DFM hit frequencies, waiver churn, p50/p95 hook latency, and a rollout readiness recommendation (`ready to enforce` vs `review noisy rules`).

## Verification

```sh
npm test
UI_DRC_BENCH=1 node --test --test-name-pattern='skip-path p95' tests/hooks.test.mjs
```

### Measured `v1.2.0` Benchmarks (`fast` mode: `0` API calls, `0` tokens, `$0`)

`v1.2.0` replaces the polarity-inverted WCAG `1.40` default text breaker with an **APCA-W3 `|Lc| < 10` (`WCAG < 1.85`) invisible-text circuit breaker** (preserving default protection against dark-on-dark and white-on-white theme collapses while eliminating light-mode subtle-caption FPs) and unifies `sr-only`, inner-scroll clipping, and `aria-hidden` visibility ownership across `dom.mjs`, `measure.mjs`, and `calibrate.mjs`.

#### Real-Web Crater Corpus (70 HAR-Pinned Production Websites, 8 Strata, 100% Offline Replay)

Every emitted real-web alert on the brand-new 20-site **Sealed Crater-Holdout v3** (zero URL overlap with the prior 50 sites) was independently triaged on 2× crops / `LoupeStrip` and viewport renders by `codex / gpt-6.3-astra (medium)`. **Zero post-unseal threshold tuning** was performed after unsealing Holdout v3.

| Split | Sites | Profile | Hard DRC eFPR (`TRUE_FP` views) | DFM View FP Rate | Silent Sites (`0/0`) | Latency (`p50` / `p95`) | Offline Replay Parity |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| **Crater-Dev v1.2 (30 Dev + 20 Retired Holdout v2)** | 50 | `geometry` | **0.0%** (0/50; 1 borderline on `sentry`) | **6.0%** (3/50; 4 raw DFM views) | **45/50 (90.0%)** | 776–778 / 1,459–1,534 ms | **50/50 (`3.68 ms`)** |
| — Crater-Dev (30) | 30 | `geometry` | **0.0%** (0/30; 1 borderline) | **3.3%** (1/30; 1 borderline) | **27/30 (90.0%)** | 778 / 1,459 ms | **30/30 (`2.01 ms`)** |
| — Retired Holdout v2 (20) | 20 | `geometry` | **0.0%** (0/20, down from `20.0%` / 23 FPs) | **10.0%** (2/20, down from `25.0%` / 9 FPs) | **18/20 (90.0%)** | 776 / 1,534 ms | **20/20 (`1.67 ms`)** |
| **Sealed Crater-Holdout v3 (one-time blind unseal)** | 20 | `geometry` | **5.0%** (1/20, 1 FP)\* | **25.0%** (5/20, 8 FPs; +3 borderline on 2 views) | **13/20 (65.0%)** | 725 / 2,638 ms | **20/20 (`1.80 ms`)** |
| Sealed Crater-Holdout v3 (offline replay) | 20 | `full` | 1/20 raw DRC views (1 alert) | 10/20 raw DFM views (16 alerts) | — | offline | 20/20 |

\* On 20 brand-new unseen public websites, **19/20 (95.0%)** had zero Hard DRC alerts (including `3/3` `light-saas`, `3/3` `dark-devtools`, `2/2` `tech-docs`, `3/3` `cjk-web`, `3/3` `mobile-375`, `2/2` `dense-data`, and `2/2` `editorial-media`), and **0/20** emitted contrast Hard DRC FPs under either `geometry` or `full`. The sole unseen Hard DRC FP (`primer.style`, `layout-overlap` `9.4px` / `overlapYRatio 0.303`) is a tight display `<h1>` line-box overlap with visible inter-line whitespace, left untuned post-unseal and logged for `v1.3` adjacent-line ink isolation.

#### Real-Web Mutation Recall & Core Regression Suites (`v1.2.0`)

| Suite | Scope | Key Result (`--profile geometry`, `0` tokens) |
| --- | --- | --- |
| **Unseen Holdout v3 Mutants** | 12 subtle cross-family mutants on 5 clean unseen sites (6 families × 2) | **100.0% (12/12)** localized kill rate (`6` DRC + `6` DFM, `12/12` verified, `0` external requests) |
| **Crater-Dev Real-Web Mutants** | 36 subtle CSS/DOM mutants on 15 clean sites (6 defect families) | **97.2% (35/36)** strict localized kill rate (DRC `18/36`, DFM `17/36`, `100%` locHit on detected; `6/6` on 5 of 6 families) |
| **140-View `dev-v11`** | 67 dirty / 73 clean synthetic + real-app views | **0.0% (0/73)** Hard DRC FPR, **100.0%** DRC precision, **1.4% (1/73)** DFM FPR (down from `2.7%`), **82.1% (55/67)** combined recall, `0` failedChecks |
| **10-View Arena** | 6 dirty / 4 clean regression views | **100.0% (6/6)** recall, **0.0% (0/4)** FPR, **100.0% (6/6)** locHit, peak RSS `163.7 MiB`, `0` failedChecks |
| **ZBY 15-Screen Offline Snapshots** | 15 production app states | **100% DRC precision (`5/5`)**: all `4/4` `@这张图` subtle-caption contrast FPs cleared (`09/10`), all `5/5` real geometry catches retained (`11/12/13`), DFM `8 → 4` on frozen v1.1 snapshots (`15.6 ms` offline replay) |
| **Unit & Integration Suite (`npm test`)** | 154 tests (`--test-concurrency=3`) | **154/154 pass** (`--help` `27 ms`, warm `--selector` `226 ms`, `stats --json` `byProfile` `< 40 ms`, 16-screen `sweep` `<= 4.0 s`) |

### Measured `v1.1.0` Benchmarks (Historical Reference)

#### Real-Web Crater Corpus (50 HAR-Pinned Production Websites, 8 Strata, 100% Offline Replay)

Every emitted real-web alert was independently triaged on 2× crops / `LoupeStrip` and viewport renders by `codex / gpt-6.3-astra (medium)`. **Zero post-unseal threshold tuning** was performed after unsealing the 20-site Holdout v2 split.

| Split | Sites | Profile | Hard DRC eFPR (`TRUE_FP` views) | DFM View FP Rate | Silent Sites (`0/0`) | Latency (`p50` / `p95`) | Offline Replay Parity |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Crater-Dev (`v1.0.0` baseline) | 30 | legacy | 26.7% (8/30, 48 FPs) | 40.0% (12/30) | 12/30 (40.0%) | 743 / 1,567 ms | 30/30 (`2.86 ms`) |
| **Crater-Dev (`v1.1.0`)** | 30 | `geometry` | **0.0%** (0/30; 1 borderline) | **3.3%** (1/30; 1 borderline) | **27/30 (90.0%)** | 763 / 1,468 ms | **30/30 (`1.81 ms`)** |
| **Sealed Crater-Holdout v2 (one-time unseal)** | 20 | `geometry` | **20.0%** (4/20, 23 FPs)\* | **25.0%** (5/20, 9 FPs) | **12/20 (60.0%)** | 740 / 1,305 ms | **20/20 (`1.97 ms`)** |
| Sealed Crater-Holdout v2 (offline replay) | 20 | `full` | 5/20 raw DRC views (24 alerts) | 9/20 raw DFM views (15 alerts) | — | offline | 20/20 |

\* On unseen public sites, `3/3` mobile (`375×812`) views and `2/2` tech-docs views were `0/0` silent. The 4 unseen Hard DRC FP sites expose four clear universal-physics targets reserved for `v1.2` (left untuned in `v1.1.0` to preserve strict holdout integrity): `1px` screen-reader-only (`sr-only`) nav spans on `apple.com` (12 alerts), `aria-hidden` off-canvas hero showcase grids on `radix-ui.com` (9 alerts), a centered `14×14` switch thumb inside a track on `element-plus.org` (1 alert), and a `2px` inline-block heading link line-box graze on `neon.tech` (1 alert).

#### Real-Web Mutation Recall & Core Regression Suites

| Suite | Scope | Key Result (`--profile geometry`, `0` tokens) |
| --- | --- | --- |
| **Crater-Dev Real-Web Mutants** | 36 subtle CSS/DOM mutants on 15 clean sites (6 defect families) | **97.2% (35/36)** strict localized kill rate (`+2.8pp` vs `v1.0.0` `34/36`; DRC `18/36`, DFM `18/36`, `100%` locHit on detected) |
| **Unseen Holdout v2 Mutants** | 12 cross-family subtle mutants on 5 clean unseen sites | **83.3% (10/12)** localized kill rate (`5` DRC + `5` DFM, `0` external requests) |
| **140-View `dev-v11`** | 67 dirty / 73 clean synthetic + real-app views | **0.0% (0/73)** Hard DRC FPR, **100.0%** DRC precision, **2.7% (2/73)** DFM FPR, **83.6% (56/67)** combined recall (`56/56` non-a11y), `0` failedChecks |
| **10-View Arena** | 6 dirty / 4 clean regression views | **100.0% (6/6)** recall, **0.0% (0/4)** FPR, **100.0% (6/6)** locHit, `0` failedChecks |
| **ZBY 15-Screen Offline Snapshots** | 15 production app states | **4/4** confirmed real catches retained; Hard DRC `31 → 18`, DFM `27 → 8` (`32.9 ms` offline replay) |
| **Unit & Integration Suite (`npm test`)** | 147 tests (`--test-concurrency=3`) | **147/147 pass** (`--help` `<= 50 ms`, warm `--selector` `221 ms`, `stats --json` `31 ms`, 16-screen `sweep` `<= 4.0 s`) |

### Measured `v1.0.0` Benchmarks (Historical Reference)

Evaluated across 94 Dev screens (3× runs, `std = 0` on all accuracy metrics), 10 Arena blind regression screens, and a one-time unsealed 46-screen Locked Holdout (zero post-unseal threshold tuning):

| Split | Screens (Dirty / Clean) | Hard DRC eFPR | Hard DRC Precision | Combined Recall (Raw / Rendered*) | Combined FPR | Localization Hit | L2 Paired-Twin `both_right` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev (3× runs) | 94 (45 / 49) | **0.0%** (0/49) | **100.0%** (13/13) | 88.9% (40/45) / **100.0%** (40/40) | **0.0%** (0/49) | **100.0%** (39/39) | **100.0%** (19/19) |
| Arena | 10 (6 / 4) | **0.0%** (0/4) | **100.0%** (4/4) | **100.0%** (6/6) | **0.0%** (0/4) | **100.0%** (6/6) | — |
| Locked Holdout (one-time) | 46 (22 / 24) | 4.2% (1/24)† | 87.5% (7/8) | 81.8% (18/22) / **90.0%** (18/20) | 12.5% (3/24) | **89.5%** (17/19) | **77.8%** (7/9) |

\* Static Next.js `out/` pages where client React hydration replaced the harness-injected `[data-bench-gt]` DOM before settle (5 Dev, 2 Holdout) are reported honestly under both Raw and Rendered-defect columns.  
† The sole Holdout hard-DRC FP is a dark-mode progress track measuring `1.096:1` against the `1.10:1` track floor (`twin-hold-sa-02-clean`); L1-physics (`0/6`), L3-adversarial (`0/6`), L3-organic (`0/3`), and RabbitVis Holdout (`0/4`) all recorded `0.0%` hard eFPR.

- **Blind two-arm closed loop (`gemini-helium low` + independent visual judge `gpt-6.3-astra medium`, unseen Holdout pages):**
  - **Dirty True-Fix arm (8 pages, DRC + DFM):** **87.5% (7/8)** visually verified fixes (`8/8` CSS root causes resolved).
  - **Clean Do-No-Harm arm (8 hard-negative pages):** **100.0% (8/8)** zero-harm (`3/3` active-flagged pages preserved or benignly refined; `5/5` zero-touch `0 drc / 0 dfm`).
- **Latency, memory & evidence budget:**
  - Warm `--selector` re-check: **184 ms** live (`p50 203 ms`, `<= 300 ms`), strict DOM-subtree isolation (`0/10` adjacent-sibling leaks).
  - Full-viewport 4-way concurrent scan: p50 **802–897 ms** (Holdout / Dev), p95 **1,649–2,042 ms**; offline snapshot replay **100% byte-identical** (`2.1 ms` for 94 Dev snapshots, `1.4 ms` for 46 Holdout snapshots).
  - Peak RSS: **179.5–198.2 MiB** single long page (`8,000–10,400 px`), **145.4 MiB** daemon stress, **249.5–261.1 MiB** 4-way concurrent suite worker.
  - `LoupeStrip`: `<= 768×264` (`<= 258` estimated tokens, budget `<= 300`), unmarked 2× interior pixels.
