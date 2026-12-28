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
```

Each invocation prints one JSON report. Use one viewport per invocation. The worker starts on demand, reuses Chromium with a fresh context per scan and stops after 60 seconds idle. Manage it with `ui-drc daemon start`, `status` or `stop`.

| Inspect option | Effect |
| --- | --- |
| `--url <url>` | Supply the URL as a flag instead of a positional argument. |
| `--viewport WxH` | Set the viewport in CSS pixels. Default is 1280x800. |
| `--selector <css>` or `--full-page` | Focus on one component or inspect the scrollable document. |
| `--out-dir <dir>`, `--no-crops` | Write PNG evidence to a directory (default `.ui-drc`) or keep it in memory. |
| `--config <path>` | Read policy and scoped waivers from another file. Default is `.ui-drc.json`. |
| `--dump-snapshot <path>` | Save raw measurements for offline replay. |
| `--no-daemon`, `--json` | Launch a dedicated browser or explicitly select the default JSON output. |
| `--mode fast\|escalate\|full` | Run local measurements, request System-2 review of pending items, or request a whole-view audit. |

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
ui-drc init-hook --target codex
ui-drc init-hook --target codex --remove
```

Use `--dir <project>` to select another directory. Choose a single host or `all`. Installation preserves unrelated handlers. Review and trust Codex hooks through `/hooks`.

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
    "viewport": "1280x800",
    "routeMap": { "src/pages/settings/**": "/settings" }
  }
}
```

Without an explicit URL, the hook tries the same working directory's last inspection URL for up to 24 hours, then loopback listeners owned by processes working inside this repository. It probes for HTML with a 250ms timeout. A route map can select a path, otherwise automatic discovery can infer static pages or use the root. Ambiguous candidates, failed probes and unavailable browsers silently pass. The hook never starts a preview server.

Successful inspections atomically replace a per-directory `last-inspect.json` in the private runtime directory. Hooks skip edits covered by its timestamp. Only `drc.violations` can request one continuation. A DFM-only scan passes silently. The CLI exits 0 on hook errors and has a five-second watchdog. Use `UI_DRC_DEBUG=1` for skip reasons on stderr or `UI_DRC_DISABLED=1` to disable hooks. Reports, crops and receipts can contain page data and URLs. Avoid credentials in preview URLs.

## Verification

```sh
npm test
UI_DRC_BENCH=1 node --test --test-name-pattern='skip-path p95' tests/hooks.test.mjs
```

The v1 benchmark scorecard is pending Tickets 06 and 07.
