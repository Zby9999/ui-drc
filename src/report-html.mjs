import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

function sanitizeUrlSafe(raw) {
  if (!raw || typeof raw !== "string") return raw ?? null;
  try {
    const u = new URL(raw);
    const p = u.pathname.replace(/\/{2,}/g, "/");
    return `${u.origin}${p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p || "/"}`;
  } catch {
    return raw.split(/[?#]/)[0];
  }
}

function escapeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function sanitizeFinding(item) {
  const { cropPath: _absCrop, ...rest } = item ?? {};
  return {
    ...rest,
    cropRelPath: item?.cropRelPath ?? null,
  };
}

export function buildPortableReportData(summary) {
  const screens = (summary?.screens ?? []).map((s) => {
    const loupe = s.dfm?.loupeStrip
      ? (() => {
          const { path: _absLoupe, pngBuffer: _buf, ...rest } = s.dfm.loupeStrip;
          return { ...rest, relPath: s.dfm.loupeStrip.relPath ?? null };
        })()
      : null;
    return {
      id: s.id,
      url: sanitizeUrlSafe(s.url),
      pathname: s.pathname,
      template: s.template,
      viewport: s.viewport,
      viewportLabel: s.viewportLabel,
      status: s.status,
      hasViolations: Boolean(s.hasViolations),
      hasReviewItems: Boolean(s.hasReviewItems),
      drcCount: s.drcCount ?? 0,
      dfmCount: s.dfmCount ?? 0,
      waivedCount: s.waivedCount ?? 0,
      durationMs: Math.round((s.durationMs ?? 0) * 10) / 10,
      shotRelPath: s.shotRelPath ?? null,
      drc: { violations: (s.drc?.violations ?? []).map(sanitizeFinding) },
      dfm: {
        needs_review: (s.dfm?.needs_review ?? []).map(sanitizeFinding),
        loupeStrip: loupe,
      },
      waived: s.waived ?? [],
      error: s.error ?? null,
    };
  });

  return {
    schemaVersion: summary?.schemaVersion ?? 2,
    kind: "sweep",
    origin: sanitizeUrlSafe(summary?.origin ?? null),
    profile: summary?.profile ?? "geometry",
    concurrency: summary?.concurrency ?? 6,
    viewports: summary?.viewports ?? [],
    discovery: summary?.discovery ?? null,
    totalScreens: summary?.totalScreens ?? screens.length,
    cleanScreens: summary?.cleanScreens ?? 0,
    drcScreens: summary?.drcScreens ?? 0,
    dfmScreens: summary?.dfmScreens ?? 0,
    errorScreens: summary?.errorScreens ?? 0,
    totalDrcViolations: summary?.totalDrcViolations ?? 0,
    totalDfmReviews: summary?.totalDfmReviews ?? 0,
    durationMs: Math.round((summary?.durationMs ?? 0) * 10) / 10,
    metrics: {
      apiCalls: summary?.metrics?.apiCalls ?? 0,
      inputTokens: summary?.metrics?.inputTokens ?? 0,
      outputTokens: summary?.metrics?.outputTokens ?? 0,
      estimatedCostUsd: summary?.metrics?.estimatedCostUsd ?? 0,
      peakRssMB: Math.round((summary?.metrics?.peakRssMB ?? 0) * 10) / 10,
    },
    screens,
  };
}

export function renderSweepHtml(portableData) {
  const embeddedJson = escapeInlineJson(portableData);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ui-drc sweep inspector</title>
<style>
  :root {
    --bg: #0b1120;
    --panel: #111827;
    --panel-2: #162033;
    --border: #243047;
    --text: #f1f5f9;
    --muted: #94a3b8;
    --drc: #ef4444;
    --drc-soft: rgba(239, 68, 68, 0.16);
    --dfm: #f59e0b;
    --dfm-soft: rgba(245, 158, 11, 0.16);
    --clean: #10b981;
    --clean-soft: rgba(16, 185, 129, 0.14);
    --accent: #38bdf8;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font: 400 13px/1.45 var(--sans); }
  body { display: flex; flex-direction: column; overflow: hidden; }
  header#kpi-bar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 12px;
    padding: 10px 16px; background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; letter-spacing: -0.01em; }
  .badge { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font: 600 11px/1.3 var(--mono); border: 1px solid var(--border); background: var(--panel-2); color: var(--muted); }
  .badge.profile { color: var(--accent); border-color: rgba(56, 189, 248, 0.35); }
  .origin-pill { color: var(--muted); font: 400 12px/1.3 var(--mono); max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kpis { display: flex; flex-wrap: wrap; gap: 8px; margin-left: auto; }
  .kpi {
    display: flex; flex-direction: column; min-width: 82px;
    padding: 5px 10px; border-radius: 8px; background: var(--panel-2); border: 1px solid var(--border);
  }
  .kpi-label { font: 600 10px/1.2 var(--mono); text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .kpi-val { font: 700 15px/1.25 var(--mono); color: var(--text); }
  .kpi.drc .kpi-val { color: #f87171; }
  .kpi.dfm .kpi-val { color: #fbbf24; }
  .kpi.clean .kpi-val { color: #34d399; }
  .kpi.tokens .kpi-val { color: var(--accent); }
  .layout { display: grid; grid-template-columns: 310px 1fr; flex: 1; min-height: 0; }
  aside#rail {
    display: flex; flex-direction: column; min-height: 0;
    background: var(--panel); border-right: 1px solid var(--border);
  }
  .rail-controls { padding: 10px 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  .filter-row { display: flex; flex-wrap: wrap; gap: 4px; }
  .filter-btn {
    border: 1px solid var(--border); background: var(--panel-2); color: var(--muted);
    padding: 4px 8px; border-radius: 6px; font: 600 11px/1.2 var(--sans); cursor: pointer;
  }
  .filter-btn:hover { color: var(--text); border-color: #3b4b6b; }
  .filter-btn.active { background: #1e293b; color: var(--text); border-color: var(--accent); }
  .subfilters { display: flex; gap: 6px; }
  .subfilters select, .subfilters input {
    background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
    padding: 5px 8px; font: 400 12px/1.2 var(--sans); min-width: 0;
  }
  .subfilters input { flex: 1; }
  #screen-list { flex: 1; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 4px; }
  .screen-item {
    width: 100%; text-align: left; background: transparent; color: var(--text);
    border: 1px solid transparent; border-radius: 8px; padding: 8px 10px; cursor: pointer;
    display: flex; flex-direction: column; gap: 4px;
  }
  .screen-item:hover { background: rgba(255, 255, 255, 0.03); border-color: var(--border); }
  .screen-item.selected { background: var(--panel-2); border-color: var(--accent); }
  .screen-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .dot.drc { background: var(--drc); }
  .dot.dfm { background: var(--dfm); }
  .dot.clean { background: var(--clean); }
  .dot.error { background: #c084fc; }
  .screen-path { font: 600 12px/1.3 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  .screen-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--muted); font: 400 11px/1.2 var(--mono); }
  .chip { padding: 1px 6px; border-radius: 4px; font: 600 10px/1.4 var(--mono); }
  .chip.drc { background: var(--drc-soft); color: #fca5a5; }
  .chip.dfm { background: var(--dfm-soft); color: #fcd34d; }
  .chip.clean { background: var(--clean-soft); color: #6ee7b7; }
  .chip.err { background: rgba(192, 132, 252, 0.16); color: #e9d5ff; }
  main#workspace { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
  .ws-header {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    padding: 10px 16px; border-bottom: 1px solid var(--border); background: rgba(17, 24, 39, 0.72);
  }
  .ws-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .ws-url { font: 600 13px/1.3 var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .toggles { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--muted); }
  .toggles label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }
  .toggles input { accent-color: var(--accent); cursor: pointer; }
  .ws-split {
    display: grid; grid-template-columns: minmax(320px, 1.25fr) minmax(320px, 0.95fr);
    flex: 1; min-height: 0; overflow: hidden;
  }
  .pane { overflow-y: auto; padding: 16px; min-height: 0; }
  .pane.visual { border-right: 1px solid var(--border); background: #070b15; }
  .stage {
    position: relative; width: 100%; border: 1px solid var(--border); border-radius: 8px;
    overflow: hidden; background: #0f172a; line-height: 0;
  }
  .stage img { width: 100%; height: auto; display: block; }
  .overlay-layer { position: absolute; inset: 0; pointer-events: none; }
  .bbox {
    position: absolute; pointer-events: auto; cursor: pointer;
    border-radius: 3px; transition: box-shadow 120ms ease;
  }
  .bbox-drc { border: 2px solid var(--drc); background: rgba(239, 68, 68, 0.14); }
  .bbox-dfm { border: 2px solid var(--dfm); background: rgba(245, 158, 11, 0.14); }
  .bbox.hidden { display: none; }
  .bbox.focused { box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.85); z-index: 5; }
  .bbox-tag {
    position: absolute; top: -18px; left: -2px;
    padding: 1px 5px; border-radius: 3px; font: 700 10px/1.3 var(--mono); color: #ffffff;
    white-space: nowrap;
  }
  .bbox-drc .bbox-tag { background: var(--drc); }
  .bbox-dfm .bbox-tag { background: #b45309; }
  .empty-card {
    padding: 28px 20px; border: 1px dashed var(--border); border-radius: 10px;
    background: var(--panel); text-align: center; color: var(--muted);
  }
  .empty-card h3 { margin: 0 0 6px; color: var(--text); font-size: 15px; }
  .section-title {
    margin: 0 0 10px; font: 700 11px/1.2 var(--mono); text-transform: uppercase;
    letter-spacing: 0.06em; color: var(--muted);
  }
  .section-block + .section-block { margin-top: 20px; }
  .finding-card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
    padding: 12px; margin-bottom: 12px; display: flex; flex-direction: column; gap: 8px;
  }
  .finding-card.drc { border-left: 3px solid var(--drc); }
  .finding-card.dfm { border-left: 3px solid var(--dfm); }
  .finding-card.focused { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .finding-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .finding-cat { font: 700 12px/1.2 var(--mono); color: var(--text); }
  .finding-summary { margin: 0; color: var(--text); font-size: 13px; }
  .finding-fix { margin: 0; color: var(--muted); font-size: 12px; }
  .selector-row {
    display: flex; align-items: center; gap: 8px; background: var(--bg);
    border: 1px solid var(--border); border-radius: 6px; padding: 5px 8px;
  }
  .selector-code {
    flex: 1; font: 400 12px/1.35 var(--mono); color: #7dd3fc;
    overflow-x: auto; white-space: nowrap;
  }
  .copy-selector-btn, .label-btn {
    flex-shrink: 0; border: 1px solid var(--border); background: var(--panel-2); color: var(--text);
    border-radius: 5px; padding: 3px 8px; font: 600 11px/1.3 var(--sans); cursor: pointer;
  }
  .triage .label-btn { border-radius: 999px; }
  .label-btn[aria-pressed="true"] { background: var(--accent); color: var(--bg); }
  .copy-selector-btn:hover, .label-btn:hover { border-color: var(--accent); }
  .telemetry { display: flex; flex-wrap: wrap; gap: 6px; }
  .metric-pill {
    padding: 2px 7px; border-radius: 5px; background: var(--panel-2); border: 1px solid var(--border);
    font: 500 11px/1.35 var(--mono); color: #cbd5e1;
  }
  .crop-wrap, .loupe-wrap {
    border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: #0f172a;
    padding: 8px; text-align: center;
  }
  .crop-img, .loupe-img { max-width: 100%; height: auto; display: inline-block; border-radius: 4px; }
  .loupe-caption { margin-top: 6px; font: 400 11px/1.3 var(--mono); color: var(--muted); }
  @media (max-width: 980px) {
    .layout { grid-template-columns: 1fr; }
    aside#rail { max-height: 240px; border-right: 0; border-bottom: 1px solid var(--border); }
    .ws-split { grid-template-columns: 1fr; }
    .pane.visual { border-right: 0; border-bottom: 1px solid var(--border); }
  }
</style>
</head>
<body>
  <header id="kpi-bar"></header>
  <div class="layout">
    <aside id="rail">
      <div class="rail-controls">
        <div class="filter-row" id="status-filters"></div>
        <div class="subfilters">
          <select id="viewport-filter" aria-label="Viewport filter"></select>
          <input id="search-input" type="search" placeholder="Filter route / selector…" aria-label="Filter screens" />
        </div>
      </div>
      <div id="screen-list" role="listbox" aria-label="Scanned screens"></div>
    </aside>
    <main id="workspace"></main>
  </div>
  <script id="sweep-data" type="application/json">${embeddedJson}</script>
  <script>
  (function () {
    "use strict";
    const data = JSON.parse(document.getElementById("sweep-data").textContent || "{}");
    const screens = Array.isArray(data.screens) ? data.screens : [];
    const state = {
      filter: "all",
      viewport: "all",
      query: "",
      selectedId: screens[0] ? screens[0].id : null,
      showDrc: true,
      showDfm: true,
      focusedFindingId: null,
    };

    function el(tag, attrs, children) {
      const node = document.createElement(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v == null || v === false) continue;
          if (k === "class") node.className = v;
          else if (k === "text") node.textContent = String(v);
          else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
          else if (k === "checked") node.checked = Boolean(v);
          else node.setAttribute(k, String(v));
        }
      }
      if (children) {
        for (const child of Array.isArray(children) ? children : [children]) {
          if (child == null || child === false) continue;
          node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
        }
      }
      return node;
    }

    function formatDuration(ms) {
      if (typeof ms !== "number" || !Number.isFinite(ms)) return "0ms";
      return ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : Math.round(ms) + "ms";
    }

    function formatTelemetry(measurements, extraDelta) {
      const pills = [];
      if (extraDelta) pills.push("delta: " + extraDelta);
      if (!measurements || typeof measurements !== "object") return pills;
      const priorityKeys = [
        ["clipPx", "px"],
        ["overlapPx", "px"],
        ["overlapXPx", "px"],
        ["overlapYPx", "px"],
        ["overflowPx", "px"],
        ["intrusionPx", "px"],
        ["contrastRatio", ":1"],
        ["iconOffsetPx", "px"],
        ["siblingDriftPx", "px"],
        ["centerOffsetPx", "px"],
        ["microClipPx", "px"],
        ["concentricRadiusDeltaPx", "px"],
        ["cornerInsetDeltaPx", "px"],
        ["glyphEncroachmentPx", "px"],
      ];
      for (const [key, unit] of priorityKeys) {
        const val = measurements[key];
        if (typeof val === "number" && Number.isFinite(val)) {
          pills.push(key + ": " + (Math.round(val * 100) / 100) + unit);
        }
      }
      if (!pills.length) {
        for (const [key, val] of Object.entries(measurements)) {
          if (typeof val === "number" && Number.isFinite(val)) {
            const unit = /contrast/i.test(key) ? ":1" : /px$/i.test(key) ? "px" : "";
            pills.push(key + ": " + (Math.round(val * 100) / 100) + unit);
            if (pills.length >= 6) break;
          }
        }
      }
      return pills;
    }

    function copyText(text, btn) {
      const done = () => {
        const prev = btn.textContent;
        btn.textContent = "Copied";
        setTimeout(() => { btn.textContent = prev; }, 1100);
      };
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
      } else {
        fallbackCopy(text, done);
      }
    }

    function fallbackCopy(text, done) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (_) {}
      ta.remove();
      done();
    }

    const labelKey = "ui-drc:labels:" + "${createHash("sha256").update(embeddedJson).digest("hex")}";
    let labels = new Map();
    try { labels = new Map(JSON.parse(localStorage.getItem(labelKey) || "[]")); }
    catch { /* Storage can be unavailable on file://. Keep in-memory export usable. */ }

    function triage(item, track, selector) {
      const screenId = state.selectedId;
      const key = JSON.stringify([screenId, track, item.id]);
      const group = el("div", { class: "telemetry triage", role: "group", "aria-label": "Triage" });
      for (const label of ["FIX", "WAIVE", "BORDERLINE"]) {
        group.appendChild(el("button", {
          type: "button", class: "label-btn", "data-label": label,
          text: label === "WAIVE" ? "WAIVE (Not useful)" : label,
          "aria-pressed": String(labels.get(key)?.label === label),
          onclick: (ev) => {
            ev.stopPropagation();
            if (labels.get(key)?.label === label) labels.delete(key);
            else labels.set(key, { screenId, findingId: item.id, track, category: item.category, selector, label, ts: Date.now() });
            for (const btn of group.children)
              btn.setAttribute("aria-pressed", String(btn.dataset.label === labels.get(key)?.label));
            try { localStorage.setItem(labelKey, JSON.stringify([...labels])); }
            catch { /* Export still works in this tab. */ }
          },
        }));
      }
      return group;
    }

    function exportLabels() {
      const lines = Array.from(labels.values(), row => JSON.stringify(row) + "\\n");
      const link = el("a", { download: "labels.jsonl", href: URL.createObjectURL(new Blob(lines, { type: "application/x-ndjson" })) });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }

    function renderKpiBar() {
      const bar = document.getElementById("kpi-bar");
      bar.replaceChildren();
      const tokens = (data.metrics && ((data.metrics.inputTokens || 0) + (data.metrics.outputTokens || 0))) || 0;
      const kpi = (label, val, cls) =>
        el("div", { class: "kpi " + (cls || "") }, [
          el("span", { class: "kpi-label", text: label }),
          el("span", { class: "kpi-val", text: val }),
        ]);

      bar.appendChild(
        el("div", { class: "brand" }, [
          el("span", { text: "ui-drc sweep" }),
          el("span", { class: "badge profile", text: data.profile || "geometry" }),
          data.origin ? el("span", { class: "origin-pill", text: data.origin, title: data.origin }) : null,
        ]),
      );
      bar.appendChild(
        el("div", { class: "kpis" }, [
          kpi("Total", String(data.totalScreens || screens.length)),
          kpi("DRC", String(data.drcScreens || 0) + " (" + String(data.totalDrcViolations || 0) + ")", "drc"),
          kpi("DFM", String(data.dfmScreens || 0) + " (" + String(data.totalDfmReviews || 0) + ")", "dfm"),
          kpi("Clean", String(data.cleanScreens || 0), "clean"),
          kpi("Wall Time", formatDuration(data.durationMs || 0)),
          kpi("LLM Cost", tokens + " tokens", "tokens"),
        ]),
      );
      bar.appendChild(el("button", { type: "button", class: "label-btn", text: "Export Labels JSONL", onclick: exportLabels }));
    }

    function filteredScreens() {
      const q = state.query.trim().toLowerCase();
      return screens.filter((s) => {
        if (state.viewport !== "all" && s.viewportLabel !== state.viewport) return false;
        if (state.filter === "problems" && s.status === "clean") return false;
        if (state.filter === "drc" && !(s.drcCount > 0)) return false;
        if (state.filter === "dfm" && !(s.dfmCount > 0)) return false;
        if (state.filter === "clean" && s.status !== "clean") return false;
        if (q) {
          const hay = [
            s.pathname,
            s.template,
            s.url,
            ...(s.drc.violations || []).map((v) => (v.category || "") + " " + ((v.geometry && v.geometry.selector) || "")),
            ...(s.dfm.needs_review || []).map((r) => (r.category || "") + " " + ((r.geometry && r.geometry.selector) || "")),
          ]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    function renderFilters() {
      const container = document.getElementById("status-filters");
      container.replaceChildren();
      const defs = [
        ["all", "All", screens.length],
        ["problems", "Problems", screens.filter((s) => s.status !== "clean").length],
        ["drc", "DRC", screens.filter((s) => s.drcCount > 0).length],
        ["dfm", "DFM", screens.filter((s) => s.dfmCount > 0).length],
        ["clean", "Clean", screens.filter((s) => s.status === "clean").length],
      ];
      for (const [id, label, count] of defs) {
        container.appendChild(
          el("button", {
            type: "button",
            class: "filter-btn" + (state.filter === id ? " active" : ""),
            "data-filter": id,
            text: label + " (" + count + ")",
            onclick: () => {
              state.filter = id;
              const list = filteredScreens();
              if (!list.some((s) => s.id === state.selectedId)) {
                state.selectedId = list[0] ? list[0].id : null;
              }
              renderFilters();
              renderList();
              renderWorkspace();
            },
          }),
        );
      }

      const vpSelect = document.getElementById("viewport-filter");
      if (!vpSelect.dataset.ready) {
        vpSelect.dataset.ready = "1";
        vpSelect.appendChild(el("option", { value: "all", text: "All viewports" }));
        const vps = Array.from(new Set(screens.map((s) => s.viewportLabel)));
        for (const vp of vps) vpSelect.appendChild(el("option", { value: vp, text: vp }));
        vpSelect.addEventListener("change", () => {
          state.viewport = vpSelect.value;
          const list = filteredScreens();
          if (!list.some((s) => s.id === state.selectedId)) state.selectedId = list[0] ? list[0].id : null;
          renderList();
          renderWorkspace();
        });
      }
      vpSelect.value = state.viewport;
    }

    function renderList() {
      const listEl = document.getElementById("screen-list");
      listEl.replaceChildren();
      const list = filteredScreens();
      if (!list.length) {
        listEl.appendChild(el("div", { class: "empty-card", text: "No screens match the current filter." }));
        return;
      }
      for (const s of list) {
        const chips = [];
        if (s.drcCount > 0) chips.push(el("span", { class: "chip drc", text: "DRC " + s.drcCount }));
        if (s.dfmCount > 0) chips.push(el("span", { class: "chip dfm", text: "DFM " + s.dfmCount }));
        if (s.status === "clean") chips.push(el("span", { class: "chip clean", text: "CLEAN" }));
        if (s.status === "error") chips.push(el("span", { class: "chip err", text: "ERROR" }));
        chips.push(el("span", { text: s.viewportLabel }));
        if (s.template && s.template !== s.pathname) chips.push(el("span", { text: s.template }));

        listEl.appendChild(
          el(
            "button",
            {
              type: "button",
              class: "screen-item" + (s.id === state.selectedId ? " selected" : ""),
              "data-screen-id": s.id,
              onclick: () => {
                state.selectedId = s.id;
                state.focusedFindingId = null;
                renderList();
                renderWorkspace();
              },
            },
            [
              el("div", { class: "screen-top" }, [
                el("span", { class: "dot " + s.status }),
                el("span", { class: "screen-path", text: s.pathname || s.url }),
              ]),
              el("div", { class: "screen-meta" }, chips),
            ],
          ),
        );
      }
    }

    function bboxStyle(box, vp) {
      if (!box || !vp || !vp.width || !vp.height) return null;
      const left = Math.max(0, Math.min(100, (box.x / vp.width) * 100));
      const top = Math.max(0, Math.min(100, (box.y / vp.height) * 100));
      const width = Math.max(0.5, Math.min(100 - left, (box.width / vp.width) * 100));
      const height = Math.max(0.5, Math.min(100 - top, (box.height / vp.height) * 100));
      return "left:" + left + "%;top:" + top + "%;width:" + width + "%;height:" + height + "%;";
    }

    function focusFinding(id) {
      state.focusedFindingId = id;
      for (const box of document.querySelectorAll(".bbox")) {
        box.classList.toggle("focused", box.dataset.findingId === id);
      }
      for (const card of document.querySelectorAll(".finding-card")) {
        const match = card.dataset.findingId === id;
        card.classList.toggle("focused", match);
        if (match) card.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }

    function buildFindingCard(item, kind, indexLabel) {
      const selector = (item.geometry && item.geometry.selector) || "(document)";
      const telemetry = formatTelemetry(item.measurements, item.delta);
      const copyBtn = el("button", {
        type: "button",
        class: "copy-selector-btn",
        text: "Copy selector",
        onclick: (ev) => {
          ev.stopPropagation();
          copyText(selector, copyBtn);
        },
      });
      return el(
        "article",
        {
          class: "finding-card " + kind + (state.focusedFindingId === item.id ? " focused" : ""),
          "data-finding-id": item.id,
          onclick: () => focusFinding(item.id),
        },
        [
          el("div", { class: "finding-head" }, [
            el("span", { class: "chip " + kind, text: kind.toUpperCase() + " #" + indexLabel }),
            el("span", { class: "finding-cat", text: item.category || "" }),
          ]),
          el("p", { class: "finding-summary", text: item.summary || item.observation || "" }),
          item.suggestedFix ? el("p", { class: "finding-fix", text: "Fix: " + item.suggestedFix }) : null,
          el("div", { class: "selector-row" }, [
            el("code", { class: "selector-code", text: selector }),
            copyBtn,
          ]),
          triage(item, kind, selector),
          telemetry.length
            ? el(
                "div",
                { class: "telemetry" },
                telemetry.map((t) => el("span", { class: "metric-pill", text: t })),
              )
            : null,
          item.cropRelPath
            ? el("div", { class: "crop-wrap" }, [
                el("img", { class: "crop-img", src: item.cropRelPath, alt: kind + " crop " + item.id }),
              ])
            : null,
        ],
      );
    }

    function renderWorkspace() {
      const ws = document.getElementById("workspace");
      ws.replaceChildren();
      const screen = screens.find((s) => s.id === state.selectedId);
      if (!screen) {
        ws.appendChild(el("div", { class: "pane" }, el("div", { class: "empty-card", text: "Select a screen from the left rail." })));
        return;
      }

      const drcToggle = el("input", {
        id: "toggle-drc",
        type: "checkbox",
        checked: state.showDrc,
        onchange: () => {
          state.showDrc = drcToggle.checked;
          for (const b of document.querySelectorAll(".bbox-drc")) b.classList.toggle("hidden", !state.showDrc);
        },
      });
      const dfmToggle = el("input", {
        id: "toggle-dfm",
        type: "checkbox",
        checked: state.showDfm,
        onchange: () => {
          state.showDfm = dfmToggle.checked;
          for (const b of document.querySelectorAll(".bbox-dfm")) b.classList.toggle("hidden", !state.showDfm);
        },
      });

      ws.appendChild(
        el("div", { class: "ws-header" }, [
          el("div", { class: "ws-title" }, [
            el("span", { class: "dot " + screen.status }),
            el("span", { class: "ws-url", text: screen.url }),
            el("span", { class: "badge", text: screen.viewportLabel }),
            el("span", { class: "badge", text: formatDuration(screen.durationMs) }),
          ]),
          el("div", { class: "toggles" }, [
            el("label", null, [drcToggle, " Red DRC boxes (" + screen.drcCount + ")"]),
            el("label", null, [dfmToggle, " Amber DFM boxes (" + screen.dfmCount + ")"]),
          ]),
        ]),
      );

      // Visual pane
      const visualPane = el("section", { class: "pane visual" });
      if (screen.shotRelPath) {
        const overlay = el("div", { class: "overlay-layer" });
        (screen.drc.violations || []).forEach((v, idx) => {
          const box = (v.geometry && (v.geometry.viewportBbox || v.geometry.captureBox)) || null;
          const st = bboxStyle(box, screen.viewport);
          if (!st) return;
          overlay.appendChild(
            el(
              "div",
              {
                class: "bbox bbox-drc" + (state.showDrc ? "" : " hidden"),
                style: st,
                "data-finding-id": v.id,
                title: "DRC #" + (idx + 1) + " " + (v.category || ""),
                onclick: () => focusFinding(v.id),
              },
              el("span", { class: "bbox-tag", text: "#" + (idx + 1) }),
            ),
          );
        });
        (screen.dfm.needs_review || []).forEach((r, idx) => {
          const box = (r.geometry && (r.geometry.viewportBbox || r.geometry.captureBox)) || null;
          const st = bboxStyle(box, screen.viewport);
          if (!st) return;
          overlay.appendChild(
            el(
              "div",
              {
                class: "bbox bbox-dfm" + (state.showDfm ? "" : " hidden"),
                style: st,
                "data-finding-id": r.id,
                title: "DFM #" + (r.loupeIndex || idx + 1) + " " + (r.category || ""),
                onclick: () => focusFinding(r.id),
              },
              el("span", { class: "bbox-tag", text: "#" + (r.loupeIndex || idx + 1) }),
            ),
          );
        });
        visualPane.appendChild(
          el("div", { class: "stage" }, [
            el("img", { src: screen.shotRelPath, alt: "Viewport screenshot for " + screen.pathname }),
            overlay,
          ]),
        );
      } else {
        visualPane.appendChild(
          el("div", { class: "empty-card" }, [
            el("h3", { text: screen.status === "clean" ? "All clear — no defects measured" : "Screenshot not saved" }),
            el("p", {
              text:
                screen.status === "clean"
                  ? "Triage-by-Exception omitted the PNG for this clean screen. Pass --save-all-shots to persist clean screenshots."
                  : screen.error || "Run without --no-crops to persist viewport PNGs.",
            }),
          ]),
        );
      }

      // Details pane
      const detailsPane = el("section", { class: "pane details" });
      if (screen.error) {
        detailsPane.appendChild(
          el("div", { class: "empty-card" }, [
            el("h3", { text: "Navigation / Audit Error" }),
            el("p", { text: screen.error }),
          ]),
        );
      }
      if ((screen.drc.violations || []).length) {
        const block = el("div", { class: "section-block" }, [
          el("h2", { class: "section-title", text: "DRC Violations (" + screen.drc.violations.length + ")" }),
        ]);
        screen.drc.violations.forEach((v, idx) => block.appendChild(buildFindingCard(v, "drc", idx + 1)));
        detailsPane.appendChild(block);
      }
      if ((screen.dfm.needs_review || []).length) {
        const block = el("div", { class: "section-block" }, [
          el("h2", { class: "section-title", text: "DFM Optical Reviews (" + screen.dfm.needs_review.length + ")" }),
        ]);
        if (screen.dfm.loupeStrip && screen.dfm.loupeStrip.relPath) {
          block.appendChild(
            el("div", { class: "loupe-wrap", style: "margin-bottom:12px" }, [
              el("img", {
                class: "loupe-img",
                src: screen.dfm.loupeStrip.relPath,
                alt: "2x LoupeStrip for " + screen.pathname,
              }),
              el("div", {
                class: "loupe-caption",
                text:
                  "2x LoupeStrip · " +
                  (screen.dfm.loupeStrip.width || 0) +
                  "×" +
                  (screen.dfm.loupeStrip.height || 0) +
                  "px",
              }),
            ]),
          );
        }
        screen.dfm.needs_review.forEach((r, idx) =>
          block.appendChild(buildFindingCard(r, "dfm", r.loupeIndex || idx + 1)),
        );
        detailsPane.appendChild(block);
      }
      if (!screen.error && !screen.drcCount && !screen.dfmCount) {
        detailsPane.appendChild(
          el("div", { class: "empty-card" }, [
            el("h3", { text: "Clean screen" }),
            el("p", { text: "0 DRC violations · 0 DFM review items · 0 tokens." }),
          ]),
        );
      }

      ws.appendChild(el("div", { class: "ws-split" }, [visualPane, detailsPane]));
    }

    document.getElementById("search-input").addEventListener("input", (ev) => {
      state.query = ev.target.value;
      const list = filteredScreens();
      if (!list.some((s) => s.id === state.selectedId)) state.selectedId = list[0] ? list[0].id : null;
      renderList();
      renderWorkspace();
    });

    renderKpiBar();
    renderFilters();
    renderList();
    renderWorkspace();
  })();
  </script>
</body>
</html>
`;
}

export async function writeSweepHtmlReport(summary, outDir) {
  const targetDir = resolve(outDir);
  await mkdir(targetDir, { recursive: true });
  const portable = buildPortableReportData(summary);
  const dataPath = resolve(targetDir, "data.json");
  const indexPath = resolve(targetDir, "index.html");
  await Promise.all([
    writeFile(dataPath, JSON.stringify(portable, null, 2), "utf8"),
    writeFile(indexPath, renderSweepHtml(portable), "utf8"),
  ]);
  return { indexPath, dataPath };
}
