---
name: ui-drc
description: Inspect rendered web UI after frontend edits, triage measured DRC failures and optional optical reviews, and verify focused CSS fixes using ui-drc.
---

# Inspect rendered UI

Use an existing local preview of the edited state. Confirm the route, viewport and data represent the change. If the app is behind sign-in or the page is unavailable, report the missing evidence.

## Fast loop

1. If a `[ui-drc]` handoff already names a crop and report, open those files and continue at step 2. Otherwise run `ui-drc inspect http://127.0.0.1:3000/settings --viewport 1280x800`. The default `fast` mode measures the rendered page locally with zero model calls and zero model tokens. Pass `--profile geometry|a11y|full` to switch between the default `geometry` profile (layout/geometry rules + APCA `|Lc| < 10` & WCAG `< 1.85` invisible-text circuit breaker, keeping intentional subtle light-gray captions quiet while still blocking dark-on-dark and white-on-white theme collapses), opt-in `a11y` contrast audit, or combined `full` audit. Run another viewport separately if needed. Use `--full-page` for offscreen content.
2. For authenticated or client-only interactive states already open in a local browser with remote debugging enabled, attach non-destructively via loopback CDP without re-navigating or closing the tab: `ui-drc inspect --cdp http://127.0.0.1:9222 [--tab-url "*app.local*"] [--selector ".panel"]`. Inside Playwright E2E tests, call `import { auditPage } from "ui-drc"` and `await auditPage(page, { profile: "geometry", selector })` directly on the live `page`.
3. To audit an entire site or route batch in one 0-token pass with a self-contained HTML inspector, run `ui-drc sweep http://127.0.0.1:3000 --max-pages 24 --concurrency 6 --html .ui-drc/sweep` (or pass `--urls-file routes.txt`, `--viewports 1280x800,375x812`, and `--storage-state ./auth.json` with `chmod 600` for cookie-authenticated routes). `sweep` stays strictly read-only (`<a href>` discovery only, skipping `logout`/`delete`, collapsing dynamic templates like `/blog/:slug` to `--max-per-template 2`) and persists screenshots/crops only for flagged screens by default.
4. Read `drc.violations` first. Match `geometry.selector`, the measured CSS pixels or contrast ratio, and the 2× PNG at `cropPath` to the relevant styles. Confirm the defect in context. Fix the narrowest cause, such as a fixed height clipping a wrapped label.
5. Review `dfm.needs_review` only where useful. Open `dfm.loupeStrip.path` and match each header to `loupeIndex`. The strip shows unmarked 2× crops by default, with a scale label on reduced tiles. The header records the measurement. Outer ticks are off.
6. Recheck the same route and viewport with `ui-drc inspect http://127.0.0.1:3000/settings --selector "#save"` (or `--cdp ... --selector "#save"`). The daemon is reused automatically for URL scans; `--cdp` connects directly and disconnects without closing the tab. Check a containing selector for sibling interactions. Confirm the original measurement cleared and nearby content still fits. Report what was observed and any intentional exceptions.

## Do-No-Harm

A DFM observation alone never requires a change. Look for visible defects such as uneven icon placement across adjacent controls. Keep deliberate asymmetry, optical compensation, purposeful clipping and decorative overlap. Avoid changing padding just to drive a measured offset to zero. If intent is unclear, leave the design intact and state what needs review.

When design intent is established, scope a waiver to one rule on one element. Use `data-drc-waive="optical-centering" data-drc-reason="Offset compensates for the triangular mark"` or add an entry to the project's `.ui-drc.json` using the exact reported selector.

```json
{
  "waivers": [
    { "rule": "optical-centering", "selector": "#play", "route": "/player", "reason": "Offset compensates for the triangular mark" }
  ]
}
```

Recheck and confirm only the intended item moved to `waived`. Never use wildcard rules or page-wide selectors to silence findings.

## Local evidence (v1.2.1)

Check `~/.config/ui-drc/config.json` and project `.ui-drc.json` for `recordSamples` and `samplesDir`. Environment overrides (`UI_DRC_RECORD_SAMPLES=0|1`, `UI_DRC_SAMPLES_DIR`) precede explicit CLI options (`--record-samples`, `--samples-dir`) in ascending priority. Sampling defaults off. When enabled, even `--no-crops` scans can save 2× and 1× PNGs with readable UI text. Disable sampling for synthetic fixtures or sensitive screens. Keep the pool private.

Use the sweep card buttons to mark FIX, WAIVE or BORDERLINE and Export Labels JSONL to save choices including selectors. Treat `stats --json` → `resolution.implicitFixRate` as a proxy for disappearance within 24 hours on the same path. Confirm fixes visually.

## Dark launch (`--shadow`) & field telemetry (`ui-drc stats`)

When rolling out Stop Hooks in a new repository, start in non-blocking shadow mode (`ui-drc init-hook --target <host> --shadow` or `"hook": { "shadow": true }` in `.ui-drc.json`). Shadow mode runs the same Turn-Boundary Watermark Gate and `fast` local scan and updates `last-inspect.json`, but never blocks `Stop` (empty stdout, `exit 0`) and logs a privacy-safe summary (URL `path`, `profile`, counts and hashed finding fingerprints, no HTML/query/hash/tokens) to `<repo>/.ui-drc/telemetry.jsonl`. Review rollout readiness and `byProfile` counts at any time with `ui-drc stats [--days 7] [--json]` before switching to blocking enforcement (`ui-drc init-hook --target <host>`).

## Optional System-2 review

If external visual review is authorized and `OPENAI_API_KEY` is available, run `ui-drc inspect http://127.0.0.1:3000/settings --mode escalate`. This sends DFM evidence and measurements for a single System-2 review when there are pending items. It needs no System-1 configuration. Check the returned verdicts against design intent and read `metrics` for usage. The automatic hook always stays in fast mode.
