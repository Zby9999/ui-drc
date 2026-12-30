import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import sharp from "sharp";
import { collectDomInPage, debugComparePaintOrderVsHitTest, isVisuallyHiddenSrOnly } from "../src/dom.mjs";
import { apcaLc, extractBandMeasurements, buildMeasurementSnapshot } from "../src/measure.mjs";
import { calibrateSnapshot } from "../src/calibrate.mjs";

let browser, page;
before(async () => {
  browser = await chromium.launch();
  page = await browser.newPage({ viewport: { width: 400, height: 300 }, deviceScaleFactor: 2 });
});
after(async () => await browser?.close());
async function fixture(html) {
  await page.setContent("<style>*{margin:0;box-sizing:border-box}body{font:16px Arial}</style>" + html);
  return page.evaluate(collectDomInPage);
}
const modal = (
  pos,
) => `<div style="transform:translateZ(0)"><button id="under" style="position:relative;z-index:100">Back</button></div>
<div id="shade" style="position:${pos};inset:0;background:#0004;backdrop-filter:blur(1px)"></div>
<section role="dialog" id="panel" style="position:absolute;z-index:2;top:80px"><button id="front" data-drc-waive="contrast-blend, optical-centering" data-drc-reason="intent">Next</button></section>`;
test("paint order traps a high z child, separates sibling dialog and parses waivers", async () => {
  for (const pos of ["absolute", "fixed"]) {
    const nodes = await fixture(modal(pos));
    const [u, s, p, f] = ["#under", "#shade", "#panel", "#front"].map((sel) =>
      nodes.find((a) => a.selector === sel),
    );
    assert.ok(u.paintRank < s.paintRank && s.paintRank < p.paintRank && p.paintRank < f.paintRank);
    assert.ok(s.isBackdropScrimCandidate && s.bgAlpha > 0.2 && s.hasBackdropFilter);
    assert.equal(f.floatingLayerId, p.n);
    assert.deepEqual(f.waiveAttr, ["contrast-blend", "optical-centering"]);
    assert.equal(f.waiveReason, "intent");
    assert.deepEqual(await debugComparePaintOrderVsHitTest(page), []);
  }
});
async function band(html) {
  const nodes = await fixture(html);
  const shot = async () =>
    sharp(await page.screenshot())
      .removeAlpha()
      .raw()
      .toBuffer();
  const fullRaw = await shot();
  await page.addStyleTag({
    content:
      "*{-webkit-text-fill-color:transparent!important}svg,img,canvas,[role=img]{visibility:hidden!important}",
  });
  const { width: capW, height: capH } = page.viewportSize();
  return { nodes, fullRaw, baseRaw: await shot(), capW, capH, imgW: capW * 2, imgH: capH * 2 };
}
const category = (ms, c) => ms.filter((m) => m.category === c);
test("immutable replay preserves both axes, geometry, mask and waiver without raw frames", async () => {
  const b = await band(modal("absolute") + "<style>button{width:120px;height:40px;padding:0 20px 8px 0}</style>");
  const original = JSON.stringify(b.nodes);
  const ms = extractBandMeasurements(Object.freeze(b), 2);
  const [back, front] = category(ms, "optical-centering");
  assert.ok(back.flags.occludedByBackdrop);
  assert.equal(front.flags.occludedByBackdrop, false);
  assert.equal(front.flags.waiveReason, "intent");
  assert.equal(front.geometry.bandIndex, 2);
  assert.equal(front.geometry.docBbox.y, 80);
  const r = front.metrics.opticalRulers;
  assert.equal(r.controlKind, "text-only");
  assert.ok(r.m1.vDeltaPx < 0 && r.m2.hOffsetPx < 0 && r.m3.vDeltaPx < 0);
  assert.deepEqual(ms, extractBandMeasurements(b, 2));
  assert.equal(JSON.stringify(b.nodes), original);
  const snapshot = buildMeasurementSnapshot([b], { url: "about:blank" });
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 80000);
  assert.ok(snapshot.measurements.length >= 2);
});
const triangle = '<svg width="26" height="26" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20"/></svg>';
test("triangle centroid, pastel badge mass and icon to label offset", async () => {
  const b =
    await band(`<style>button{display:grid;place-items:center;border:0;background:white;width:76px;height:76px}span{display:grid;place-items:center}</style>
 <button><span style="transform:translateX(1.5px)">${triangle}</span></button>
 <button style="display:flex;flex-direction:column;justify-content:center;gap:4px"><span style="width:30px;height:30px;background:#eef2ff;border-radius:50%"><svg width="12" height="12"><rect x="3" y="3" width="6" height="6"/></svg></span>More</button>
 <button style="display:flex;width:140px">${triangle.replace("<svg", '<svg style="transform:translateY(5px)"')}Export</button>`);
  const ms = extractBandMeasurements(b);
  const [play, tile, mixed] = category(ms, "optical-centering").map((m) => m.metrics.opticalRulers);
  assert.equal(play.controlKind, "single-icon");
  assert.ok(play.m1.hDeltaPx > 3 && Math.abs(play.m2.hOffsetPx) <= 1.5);
  assert.equal(tile.controlKind, "painted-icon-tile");
  assert.ok(Math.abs(tile.m3.vDeltaPx) < 2.5, JSON.stringify(tile));
  assert.equal(mixed.controlKind, "icon-text");
  assert.ok(category(ms, "icon-alignment")[0].metrics.iconOffsetPx > 3);
});
test("ordinary opacity/transform collisions survive, menu overlaps carry both masks", async () => {
  const ms = extractBandMeasurements(
    await band(
      `<div style="opacity:.9">Alpha</div><div style="transform:translateY(-18px)">Beta</div><div role="menu" style="position:absolute;top:0;background:white;width:300px;height:50px">Gamma</div>`,
    ),
  );
  const pairs = category(ms, "layout-overlap");
  assert.ok(pairs.some((m) => !m.flags.differentFloatingLayer && m.flags.occludedByOpaqueOverlay));
  assert.ok(pairs.some((m) => m.flags.differentFloatingLayer));
});
test("wrapped link leaves the last-line whitespace available", async () => {
  const b = await band('<p style="width:160px"><a href="#">some long content<br>end</a><span> safe</span></p>');
  assert.equal(b.nodes.find((a) => a.ctrl).lineRects.length, 2);
  assert.equal(category(extractBandMeasurements(b), "layout-overlap").length, 0);
});
test("circular stacks distinguish SVG whitespace from a wall cutting letters", async () => {
  const b =
    await band(`<style>div{display:flex}span{display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:white;font:bold 17px Arial}span+span{margin-left:-10px}</style>
 <div><span><svg width="20" height="20"><text x="1" y="14" font-size="10">I</text></svg></span><span></span></div>
 <div><span>MR</span><span>SO</span></div>`);
  const [safe, cut] = category(extractBandMeasurements(b), "layout-overlap");
  assert.ok(safe.flags.avatarStackBoxOnly && safe.metrics.glyphEncroachmentPx < 0);
  assert.ok(
    cut.flags.avatarGlyphEncroached && cut.metrics.glyphEncroachmentPx > 2 && cut.metrics.inkTouchesNeighborWall,
  );
});
async function twins(categoryName, html, metric, expected) {
  const values = [];
  for (const dirty of [false, true]) {
    const ms = category(extractBandMeasurements(await band(html(dirty))), categoryName);
    values.push(ms.map((m) => m.metrics[metric]));
  }
  assert.deepEqual(values, expected);
}
test("corner inset resolves signed difference against containing block", () =>
  twins(
    "corner-inset",
    (d) =>
      `<div style="position:relative;width:240px;height:160px"><button style="position:absolute;top:10px;right:${d ? 15 : 10}px">X</button></div>`,
    "cornerInsetDeltaPx",
    [[0], [-5]],
  ));
test("concentric radii account for inner inset", () =>
  twins(
    "concentric-radius",
    (d) =>
      `<div style="padding:6px;border-radius:18px;background:red"><div style="border-radius:${d ? 2 : 12}px;height:80px;background:blue"></div></div>`,
    "concentricRadiusDeltaPx",
    [[0], [-10]],
  ));
test("peer baseline is robust to an upward outlier", () =>
  twins(
    "sibling-alignment",
    (d) =>
      `<div style="display:flex;margin-top:10px"><button>A</button><button style="transform:translateY(${d ? -5 : 0}px)">B</button><button>C</button></div>`,
    "siblingDriftPx",
    [[], [-5]],
  ));
test("focus ring reaches a clipping ancestor only in tight variant", () =>
  twins(
    "layer-clipping",
    (d) =>
      `<div style="display:flex;overflow:hidden;padding:${d ? 0 : 10}px"><button style="box-shadow:0 0 0 5px blue">A</button></div>`,
    "layerClipPx",
    [[], [5]],
  ));
test("overlay contrast tracks the painted backdrop, excluding plain text", async () => {
  for (const dirty of [false, true]) {
    const ms = extractBandMeasurements(
      await band(
        `<section style="background:linear-gradient(90deg,${dirty ? "#eee,#ddd" : "#111,#222"});color:white"><h1>Heading</h1></section><div style="color:#eee">plain</div>`,
      ),
    );
    const overlays = category(ms, "overlay-contrast");
    assert.equal(overlays.length, dirty ? 1 : 0);
    if (dirty) assert.ok(overlays[0].metrics.contrastRatio < 1.4 && overlays[0].metrics.bgVarianceRgb > 0);
  }
});
test("descenders meet the wall only in the short variant", async () => {
  for (const dirty of [false, true]) {
    const ms = extractBandMeasurements(
      await band(`<div style="overflow:hidden;font:24px/28px Arial;height:${dirty ? 21 : 32}px">typography</div>`),
    );
    const clips = category(ms, "micro-clip");
    assert.equal(clips.length, dirty ? 1 : 0);
    if (dirty)
      assert.ok(
        clips[0].metrics.microClipPx >= 4 &&
          clips[0].metrics.inkTouchesClipEdge &&
          category(ms, "vertical-clipping").length,
      );
  }
});
test("hero cropping guard expires when interactive text crosses the bottom", async () => {
  for (const tag of ["div", "button"]) {
    const ms = extractBandMeasurements(
      await band(
        `<section><h1>Intro</h1><div style="height:150px;overflow:hidden;border-radius:12px 12px 0 0"><${tag} style="margin-top:140px">Preview</${tag}></div></section>`,
      ),
    );
    assert.equal(category(ms, "vertical-clipping")[0].flags.decorativeCroppedHero, tag === "div");
  }
});
test("three-pixel viewport excess retains its direction and amount", async () => {
  const ms = extractBandMeasurements(await band('<article style="background:white;width:403px">Copy</article>'));
  assert.equal(category(ms, "horizontal-overflow")[0].metrics.overflowPx, 3);
});
test("tables and transparent chrome are excluded while tracks and rankings remain replayable", async () => {
  const ms = extractBandMeasurements(
    await band(`<table><tr><td style="border:1px solid #eee;width:100px;height:40px">Title</td></tr></table>
 <div style="height:8px;display:flex"><div style="width:10px"></div></div>
 <div role="progressbar" style="height:8px"></div>
 <div style="font-size:36px;color:#ccc">12</div>`),
  );
  const surfaces = category(ms, "contrast-blend");
  assert.deepEqual(
    surfaces.map((m) => m.metrics.surfaceKind ?? "text"),
    ["track", "text"],
  );
  assert.ok(surfaces[1].flags.decorativeIndexNumeral);
});
test("bottom media rail and divider intrusion retain signed clearance", async () => {
  const ms = extractBandMeasurements(
    await band(
      `<div style="height:160px;position:relative;border-bottom:1px solid"><button aria-label="Play video">Play</button><div style="position:absolute;bottom:-1px;height:4px;width:98%;background:#aaa"></div></div>`,
    ),
  );
  const rail = category(ms, "intrusion-collision")[0];
  assert.ok(rail.flags.mediaScrubberBar);
  assert.equal(rail.metrics.clearancePx, -1);
});
test("rounded panel records the measured rail and gutter discontinuity", async () => {
  const ms = extractBandMeasurements(
    await band(
      '<div style="display:flex"><aside style="background:#222;width:100px;height:280px"></aside><div style="background:#eee;width:300px;height:250px;border-radius:20px"></div></div>',
    ),
  );
  const seam = category(ms, "surface-seam")[0];
  assert.equal(seam.metrics.seamRgbDelta, 221);
  assert.equal(seam.metrics.railUniformityDiff, 0);
});
test("bold editorial rankings qualify at 19px, interactive numerals do not", async () => {
  const ms = extractBandMeasurements(
    await band(
      '<div style="font:bold 19px Arial;color:#ccc"><span>2</span><a href="#" style="color:inherit">3</a></div>',
    ),
  );
  assert.deepEqual(
    category(ms, "contrast-blend").map((m) => m.flags.decorativeIndexNumeral),
    [true, false],
  );
});
test("a showcase can crop just the container below all its labels", async () => {
  const ms = extractBandMeasurements(
    await band(
      '<section><h1>Intro</h1><div style="height:150px;overflow:hidden;border-radius:12px 12px 0 0"><div style="height:170px">Preview</div></div></section>',
    ),
  );
  const clip = category(ms, "vertical-clipping")[0];
  assert.equal(clip.metrics.clipPx, 20);
  assert.equal(clip.flags.decorativeCroppedHero, true);
});
test("a modal in the native top layer paints above a positive z sibling", async () => {
  const nodes = await fixture(
    '<dialog id="d">Top</dialog><div id="behind" style="position:fixed;inset:0;z-index:999">Bottom</div><script>document.querySelector("dialog").showModal()</script>',
  );
  const dialog = nodes.find((v) => v.tag === "dialog");
  assert.ok(dialog.isTopLayer && dialog.paintRank > nodes.find((v) => v.selector === "#behind").paintRank);
});
test("two bands have stable independent ids and document boxes", async () => {
  const first = await band("<button>Send</button>");
  const second = { ...first, docOriginY: 250 };
  const snap = buildMeasurementSnapshot([first, second]);
  assert.deepEqual(
    snap.measurements.map((m) => [m.measurementId, m.geometry.docBbox.y]),
    [
      ["b0:m0", 0],
      ["b1:m0", 250],
    ],
  );
  assert.equal(snap.meta.scanHeight, 550);
});
test("pastel pixels retained in both frames receive the 0.22 surface floor", async () => {
  const b = await band(`<button style="position:relative;border:0;width:40px;height:40px;background:white">
 <span style="position:absolute;top:5px;left:15px;width:10px;height:10px;background:#eee;display:grid;place-items:center"><svg width="2" height="2"><rect width="2" height="2"/></svg></span>
 <span style="position:absolute;top:25px;left:15px;width:10px;height:2px;font:2px/2px monospace">MMMMMMMM</span></button>`);
  // Use exact synthetic rectangular ink for the label, independent of font rasterization.
  for (let y = 50; y < 54; y++)
    for (let x = 30; x < 50; x++) {
      const i = 3 * (y * 800 + x);
      b.fullRaw.fill(0, i, i + 3);
    }
  const r = category(extractBandMeasurements(b), "optical-centering")[0].metrics.opticalRulers;
  assert.equal(r.m2.vOffsetPx, -5.816);
  assert.equal(r.m3.vDeltaPx, -7.2);
});
test("nested dialog escapes the mask while covered labels remain available offline", async () => {
  const ms = extractBandMeasurements(
    await band(
      '<div style="color:#aaa">Behind</div><div style="position:absolute;inset:0;background:#0004"><button style="margin:60px">Inside</button></div>',
    ),
  );
  assert.ok(category(ms, "contrast-blend").some((m) => m.flags.occludedByBackdrop));
  assert.equal(category(ms, "optical-centering")[0].flags.occludedByBackdrop, false);
});
test("a true popup is clipped by its overflow ancestor", () =>
  twins(
    "layer-clipping",
    (d) =>
      `<div style="height:50px;position:relative;overflow:${d ? "hidden" : "visible"}"><div role="listbox" style="position:absolute;top:30px;height:45px">Option</div></div>`,
    "layerClipPx",
    [[], [25]],
  ));
test("a rotated or translated normal-flow group shares its layer with adjacent text", async () => {
  const nodes = await fixture(
    '<span style="opacity:.6">One</span><div style="transform:translateY(-2px)">Two</div><div style="position:sticky;top:0">Pinned</div>',
  );
  const [one, two, pinned] = nodes.slice(-3);
  assert.notEqual(one.scId, two.scId);
  assert.equal(one.floatingLayerId, two.floatingLayerId);
  assert.notEqual(pinned.floatingLayerId, two.floatingLayerId);
});
test("optical centering ignores left-aligned nav/list rows and transparent links while catching real off-center controls", async () => {
  const plus = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>';
  const cleanBand = await band(`<style>
    nav a { display:block; width:220px; height:24px; padding:2px 8px; color:#111; text-decoration:none; font:14px/20px Arial; }
    .nav-row { display:flex; align-items:center; gap:8px; width:210px; height:36px; padding:8px 10px; background:#f5f5f5; border-radius:8px; }
    .left-btn { display:flex; align-items:center; justify-content:flex-start; gap:8px; width:220px; height:36px; padding:0 12px; background:#eef; border:0; }
    .pill { display:inline-flex; align-items:center; justify-content:center; height:24px; padding:0 10px; border-radius:999px; background:#eee; font:13px/24px Arial; }
    .cta { display:inline-flex; align-items:center; justify-content:center; gap:8px; height:40px; padding:0 16px; border:0; border-radius:8px; background:#111; color:#fff; font:14px Arial; }
  </style>
  <nav><a href="#">Typography</a><a href="#">Overview</a><div class="nav-row">${plus}<span>Revenue Ops</span></div></nav>
  <ul style="list-style:none"><li style="display:flex;align-items:center;gap:6px;width:240px;height:24px">${plus}<span>List item with gyp</span></li></ul>
  <button class="left-btn">${plus}<span>Left aligned button</span></button>
  <span class="pill">In progress</span>
  <button class="cta">${plus}<span>Invite member</span></button>`);
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([cleanBand]));
  assert.deepEqual(
    cleanReport.dfm.needs_review.filter((r) => r.category === "optical-centering"),
    [],
  );

  const dirtyBand = await band(`<style>
    .v-bad { display:inline-flex; align-items:center; justify-content:center; width:140px; height:38px; padding:11px 18px 3px 18px; border:0; border-radius:8px; background:#111; color:#fff; font:14px Arial; }
    .h-bad { display:inline-flex; align-items:center; justify-content:center; gap:8px; width:240px; height:40px; padding:10px 10px 10px 24px; border:0; border-radius:6px; background:#fff; border:1px solid #ccc; font:14px Arial; }
  </style>
  <button class="v-bad">Save Changes</button>
  <button class="h-bad">${plus}<span>Search pages</span><kbd>⌘K</kbd></button>`);
  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]));
  const opt = dirtyReport.dfm.needs_review.filter((r) => r.category === "optical-centering");
  assert.equal(opt.length, 2, JSON.stringify(opt));
});
test("concentric radius ignores circular/pill controls, corner close buttons and decoupled insets while catching tight nested panels", async () => {
  const cleanBand = await band(`<div style="position:relative;width:320px;height:140px;border-radius:16px;background:#fff;padding:12px">
    <button aria-label="Close modal" style="position:absolute;top:12px;right:12px;width:32px;height:32px;border-radius:8px;border:0;background:#eee">X</button>
    <button aria-label="Round close" style="position:absolute;bottom:12px;right:12px;width:32px;height:32px;border-radius:9999px;border:0;background:#eee">X</button>
    <div style="width:200px;height:60px;border-radius:10px;background:#eef">Card</div>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand])).dfm.needs_review.filter(
      (r) => r.category === "concentric-radius",
    ),
    [],
  );

  const dirtyBand = await band(`<div style="display:inline-flex;padding:4px;border-radius:14px;background:#eee">
    <button style="width:90px;height:32px;border:0;border-radius:14px;background:#fff">Board</button>
    <button style="width:90px;height:32px;border:0;border-radius:10px;background:transparent">List</button>
  </div>`);
  const dirtyCr = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).dfm.needs_review.filter(
    (r) => r.category === "concentric-radius",
  );
  assert.equal(dirtyCr.length, 1);
  assert.equal(dirtyCr[0].measurements.concentricRadiusDeltaPx, 4);
});
test("icon alignment suppresses shape-skewed funnel/chart icons while catching true vertical icon offsets", async () => {
  const funnel =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>';
  const chart =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>';
  const cleanBand = await band(`<style>
    .btn { display:inline-flex; align-items:center; justify-content:center; gap:6px; height:36px; padding:0 12px; border:1px solid #ddd; border-radius:8px; background:#fff; font:500 13px Arial; }
  </style>
  <button class="btn">${funnel}Filter</button>
  <button class="btn">${chart}Metrics</button>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand])).dfm.needs_review.filter(
      (r) => r.category === "icon-alignment",
    ),
    [],
  );

  const dirtyBand = await band(`<button style="display:inline-flex;align-items:center;justify-content:center;gap:6px;height:36px;padding:0 12px;border:1px solid #ddd;border-radius:8px;background:#fff;font:500 13px Arial">
    <svg style="transform:translateY(3.5px)" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14"/></svg>Export CSV
  </button>`);
  const dirtyIa = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).dfm.needs_review.filter(
    (r) => r.category === "icon-alignment",
  );
  assert.equal(dirtyIa.length, 1);
});
test("elevation shadow against viewport root is ignored while tight card container clipping is caught", async () => {
  const cleanBand = await band(`<style>html,body{overflow:hidden;width:400px;height:300px}</style>
    <div style="width:372px;height:220px;margin:40px 14px;background:#fff;border-radius:16px;box-shadow:0 24px 64px -12px rgba(15,23,42,0.28)">Modal</div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand])).dfm.needs_review.filter(
      (r) => r.category === "layer-clipping",
    ),
    [],
  );

  const dirtyBand = await band(`<div style="overflow:hidden;width:300px;height:120px;margin:20px">
    <div style="width:280px;height:120px;background:#fff;border-radius:12px;box-shadow:0 12px 28px 0 rgba(15,23,42,0.14)">Card</div>
  </div>`);
  const dirtyLc = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).dfm.needs_review.filter(
    (r) => r.category === "layer-clipping",
  );
  assert.equal(dirtyLc.length, 1);
});
test("in-flow text colliding with a relative z-indexed sibling inside a wider scroll container is flagged while clipped text is not", async () => {
  const dirtyBand = await band(`<main style="width:360px;height:140px;overflow:auto">
    <div style="display:flex;align-items:center;gap:12px;width:300px;position:relative;z-index:1">
      <div style="width:120px;white-space:nowrap;overflow:visible">Very-long-unbroken-filename-that-collides-into-the-button-and-past-viewport</div>
      <button style="position:relative;z-index:2;flex-shrink:0;padding:6px 12px">Delete</button>
    </div>
  </main>`);
  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]));
  assert.equal(
    dirtyReport.drc.violations.filter((v) => v.category === "layout-overlap").length,
    1,
    JSON.stringify(dirtyReport.drc.violations),
  );

  const cleanBand = await band(`<main style="width:360px;height:140px;overflow:auto">
    <div style="display:flex;align-items:center;gap:12px;width:300px;position:relative;z-index:1">
      <div style="width:120px;white-space:nowrap;overflow:hidden">Very-long-unbroken-filename-clipped-safely-before-reaching-the-button</div>
      <button style="position:relative;z-index:2;flex-shrink:0;padding:6px 12px">Delete</button>
    </div>
  </main>`);
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([cleanBand]));
  assert.equal(cleanReport.drc.violations.filter((v) => v.category === "layout-overlap").length, 0);
});
test("surface-seam ignores separate grid cards across a layout gap while catching flush rail seams", async () => {
  const cleanBand = await band(`<div style="display:flex;gap:20px;background:#f6f7f9;padding:10px">
    <section style="background:#fff;width:160px;height:200px;border-radius:14px;border:1px solid #e2e8f0">Left</section>
    <section style="background:#fff;width:180px;height:200px;border-radius:14px;border:1px solid #e2e8f0">Right</section>
  </div>`);
  assert.deepEqual(
    category(extractBandMeasurements(cleanBand), "surface-seam"),
    [],
  );

  const dirtyBand = await band(`<div style="display:flex;background:#fff">
    <aside style="background:#f1f3f5;width:100px;height:240px"></aside>
    <main style="background:#fff;width:280px;height:224px;margin:8px 0;border-radius:16px">Canvas</main>
  </div>`);
  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]));
  assert.equal(dirtyReport.drc.violations.filter((v) => v.category === "surface-seam").length, 2);
});
test("contrast-blend skips viewport-bottom clipped text slivers and text occluded by fixed bottom bars", async () => {
  const sliverBand = await band(`<style>body{background:#111;color:#fff}</style>
    <div style="position:absolute;top:296.5px;left:10px;color:rgba(236,242,238,0.45);font:12.5px/15px Arial">2026-08-05</div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([sliverBand])).drc.violations.filter(
      (v) => v.category === "contrast-blend",
    ),
    [],
  );

  const occludedBand = await band(`<style>body{background:#fff;color:#111}</style>
    <div style="position:absolute;top:291px;left:20px;height:16px;color:#8c8c96;font:12px/16px Arial">Under footer</div>
    <footer style="position:fixed;left:0;right:0;bottom:0;height:40px;background:rgba(255,255,255,0.96);z-index:30"></footer>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([occludedBand])).drc.violations.filter(
      (v) => v.category === "contrast-blend",
    ),
    [],
  );

  const dirtyBand = await band(`<div style="background:#111;padding:20px"><button style="background:#111;color:#1b1b1b;border:0;font:14px Arial">Washed out</button></div>`);
  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]));
  assert.equal(dirtyReport.drc.violations.filter((v) => v.category === "contrast-blend").length, 1);
});
test("floating dropdown does not trigger divider intrusion, transparent padded overlay and button badge are not DRC violations, while full-width intruding bar is caught", async () => {
  const cleanBand = await band(`<div style="position:relative;width:320px;height:80px;border-bottom:1px solid #cbd5e1;padding:12px;background:#fff">
    <div style="position:relative">
      <div style="position:absolute;top:40px;left:100px;width:160px;height:140px;z-index:10;background:#fff;border:1px solid #cbd5e1;box-shadow:0 8px 20px rgba(0,0,0,0.1)">Menu item</div>
    </div>
  </div>
  <form style="position:relative;width:300px;height:90px;border:1px solid #ccc;margin-top:10px">
    <div style="position:relative;height:60px">
      <span aria-hidden="true" style="position:absolute;inset:0;padding:15px 18px;pointer-events:none;color:#999">Placeholder hint</span>
    </div>
  </form>
  <button style="position:relative;width:110px;height:60px;overflow:hidden;border:0;margin-top:8px">
    <span aria-hidden="true" style="position:absolute;left:7px;top:7px;padding:1px 4px;border-radius:999px;background:rgba(255,255,255,0.9);box-shadow:0 3px 10px rgba(0,0,0,0.18);pointer-events:none;font:10px Arial">2.5D</span>
  </button>`);
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([cleanBand]));
  assert.deepEqual(
    cleanReport.drc.violations.filter((v) => ["intrusion-collision", "layer-clipping"].includes(v.category)),
    [],
  );

  const dirtyBand = await band(`<div style="position:relative;width:320px;height:73px;border-bottom:1px solid #cbd5e1">
    <div style="position:absolute;left:0;right:0;bottom:1px;height:4px;background:#2563eb"></div>
  </div>`);
  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]));
  assert.equal(dirtyReport.drc.violations.filter((v) => v.category === "intrusion-collision").length, 1);
});
test("left-square-row corner-inset excludes full-width header bars with right-aligned icons while keeping left-icon nav rows", async () => {
  const icon = '<svg width="18" height="18" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>';
  const cleanBand = await band(`<div style="display:flex;align-items:center;justify-content:space-between;width:375px;padding:8px 16px 12px 16px;background:#fff">
    <h1 style="font:700 18px Arial">Discover</h1>
    <div style="display:flex;gap:8px">${icon}</div>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand])).dfm.needs_review.filter(
      (r) => r.category === "corner-inset",
    ),
    [],
  );

  const dirtyBand = await band(`<div style="display:flex;align-items:center;gap:8px;width:210px;padding:14px 14px 6px 10px;background:#eff6ff;border-radius:10px">
    ${icon}<span>Revenue Ops</span>
  </div>`);
  const dirtyCi = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).dfm.needs_review.filter(
    (r) => r.category === "corner-inset",
  );
  assert.equal(dirtyCi.length, 1);
  assert.equal(dirtyCi[0].measurements.cornerInsetDeltaPx, 8);
});
test("surface contrast skips tracks whose sample point lies under an opaque floating menu while still catching unoccluded low-contrast tracks", async () => {
  const cleanBand = await band(`<style>body{background:#111621;color:#eef2f7}</style>
    <div style="position:relative;width:360px;height:140px;padding:16px">
      <div style="width:240px;height:5px;border-radius:999px;background:#1f293d;margin-top:40px">
        <div style="width:100px;height:100%;background:#3b82f6"></div>
      </div>
      <div role="menu" style="position:absolute;top:10px;left:220px;width:130px;height:110px;z-index:20;background:#141a27;border:1px solid #2f3b54">Menu</div>
    </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand]), { profile: "full" }).drc.violations.filter(
      (v) => v.category === "contrast-blend",
    ),
    [],
  );

  const dirtyBand = await band(`<style>body{background:#111621}</style>
    <div style="padding:16px">
      <div style="width:240px;height:5px;border-radius:999px;background:#121722">
        <div style="width:100px;height:100%;background:#3b82f6"></div>
      </div>
    </div>`);
  assert.equal(
    calibrateSnapshot(buildMeasurementSnapshot([dirtyBand]), { profile: "full" }).drc.violations.filter(
      (v) => v.category === "contrast-blend",
    ).length,
    1,
  );
  assert.equal(
    calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).drc.violations.filter(
      (v) => v.category === "contrast-blend",
    ).length,
    0,
  );
});
test("equal-height card grid catches a dropped non-button card footer even when partially overlapped by a floating menu, while staying quiet on aligned or variable-paragraph grids", async () => {
  const dirtyBand = await band(`<style>
    body{background:#0b0e14;color:#eef2f7;font:12px Arial}
    .grid{display:grid;grid-template-columns:repeat(3,110px);gap:10px;padding:20px 10px}
    .card{background:#111621;border:1px solid #232c3f;border-radius:8px;padding:8px;display:flex;flex-direction:column;gap:8px;height:140px}
    .foot{border-top:1px solid #232c3f;padding-top:6px;height:22px}
  </style>
  <div role="menu" style="position:absolute;top:10px;left:95px;width:105px;height:180px;z-index:20;background:#141a27">Dropdown</div>
  <section class="grid">
    <div class="card"><div style="height:24px">Top A</div><div style="height:36px">Bars</div><div class="foot">Foot A</div></div>
    <div class="card"><div style="height:40px">Top B<br>wrap</div><div style="height:36px">Bars</div><div class="foot">Foot B</div></div>
    <div class="card"><div style="height:24px">Top C</div><div style="height:36px">Bars</div><div class="foot">Foot C</div></div>
  </section>`);
  const dirtySa = calibrateSnapshot(buildMeasurementSnapshot([dirtyBand])).dfm.needs_review.filter(
    (r) => r.category === "sibling-alignment",
  );
  assert.equal(dirtySa.length, 1, JSON.stringify(dirtySa));
  assert.equal(dirtySa[0].measurements.siblingDriftPx, 16);

  const cleanBand = await band(`<style>
    body{background:#0b0e14;color:#eef2f7;font:12px Arial}
    .grid{display:grid;grid-template-columns:repeat(3,110px);gap:10px;padding:10px}
    .card{background:#111621;border:1px solid #232c3f;border-radius:8px;padding:8px;display:flex;flex-direction:column;gap:8px;height:140px}
    .foot{margin-top:auto;border-top:1px solid #232c3f;padding-top:6px;height:22px}
  </style>
  <section class="grid">
    <div class="card"><div style="height:24px">Top A</div><div style="height:36px">Bars</div><div class="foot">Foot A</div></div>
    <div class="card"><div style="height:40px">Top B<br>wrap</div><div style="height:36px">Bars</div><div class="foot">Foot B</div></div>
    <div class="card"><div style="height:24px">Top C</div><div style="height:36px">Bars</div><div class="foot">Foot C</div></div>
  </section>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([cleanBand])).dfm.needs_review.filter(
      (r) => r.category === "sibling-alignment",
    ),
    [],
  );
});
test("aria-hidden rotating heading ticker ignores offscreen slides while catching a visible wrapped line clipped by the mask", async () => {
  const ticker = (width) => `<h1 style="width:${width}px;font:600 18px/22px Arial">
    <span aria-hidden="true" style="display:block;overflow:hidden;height:22px">
      <span style="display:block">
        <span style="display:block;line-height:22px">Create a brand identity today</span>
        <span style="display:block;line-height:22px">Create a brand identity today</span>
      </span>
    </span>
  </h1>`;
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([await band(ticker(360))]));
  assert.deepEqual(
    cleanReport.drc.violations.filter((v) => v.category === "vertical-clipping"),
    [],
  );

  const dirtyReport = calibrateSnapshot(buildMeasurementSnapshot([await band(ticker(170))]));
  const vc = dirtyReport.drc.violations.filter((v) => v.category === "vertical-clipping");
  assert.equal(vc.length, 1, JSON.stringify(vc));
  assert.ok(vc[0].measurements.clipPx >= 18);
});
test("single-line heading with 30px line-height inside 24px overflow-hidden box routes to drc:vertical-clipping while subtle 2px line-box clip stays dfm:micro-clip", async () => {
  const severeBand = await band(
    `<h2 style="height:24px;line-height:30px;overflow:hidden;font-size:20px;font-weight:700">Enterprise Security Compliance</h2>`,
  );
  const severeReport = calibrateSnapshot(buildMeasurementSnapshot([severeBand]));
  assert.equal(severeReport.drc.violations.filter((v) => v.category === "vertical-clipping").length, 1);
  assert.equal(severeReport.dfm.needs_review.filter((r) => r.category === "micro-clip").length, 0);

  const subtleBand = await band(
    `<h2 style="height:21px;line-height:24px;overflow:hidden;font-size:20px;font-weight:700">Enterprise Security Compliance</h2>`,
  );
  const subtleReport = calibrateSnapshot(buildMeasurementSnapshot([subtleBand]));
  assert.equal(subtleReport.drc.violations.filter((v) => v.category === "vertical-clipping").length, 0);
  assert.equal(subtleReport.dfm.needs_review.filter((r) => r.category === "micro-clip").length, 1);
});
test("missing scopeSelector fails closed and marks all nodes out of scope", async () => {
  await page.setContent(
    `<style>*{margin:0;box-sizing:border-box}</style><div id="clip" style="height:12px;overflow:hidden;font:24px/32px Arial">Clipped text</div>`,
  );
  const nodes = await page.evaluate(collectDomInPage, { scopeSelector: "#detached-target" });
  assert.ok(nodes.length > 0);
  assert.ok(nodes.every((n) => n.inScope === false));
});
test("isViewportRootClip compares container height against viewport height rather than full-page stripe capH", async () => {
  const b = await band(`<div id="banner" style="overflow:hidden;width:400px;height:299px">
    <div style="width:380px;height:299px;margin:0 10px;background:#fff;border-radius:12px;box-shadow:0 12px 28px 0 rgba(15,23,42,0.18)">Card</div>
  </div>`);
  // Simulate a 300px banded stripe inside an 800px-tall viewport: a 299px full-width container is NOT viewport-root.
  const stripedBand = { ...b, viewportWidth: 400, viewportHeight: 800 };
  const ms = category(extractBandMeasurements(stripedBand), "layer-clipping");
  assert.equal(ms.length, 1);
  assert.equal(ms[0].flags.isViewportRootClip, false);
  const report = calibrateSnapshot(buildMeasurementSnapshot([stripedBand], { viewport: { width: 400, height: 800 } }));
  assert.equal(report.dfm.needs_review.filter((r) => r.category === "layer-clipping").length, 1);
});
test("vertical-clipping subtracts padding-box height rather than border-box height for bordered clipping containers", async () => {
  const dirtyBand = await band(
    `<h2 style="height:28px;border:2px solid #cbd5e1;line-height:30px;overflow:hidden;font-size:20px;font-weight:700">Bordered Clipped Heading</h2>`,
  );
  const dirtySnap = buildMeasurementSnapshot([dirtyBand]);
  const vcRaw = category(dirtySnap.measurements, "vertical-clipping");
  assert.equal(vcRaw.length, 1);
  assert.equal(vcRaw[0].metrics.containerHeightPx, 24);
  const dirtyReport = calibrateSnapshot(dirtySnap);
  const vc = dirtyReport.drc.violations.filter((v) => v.category === "vertical-clipping");
  assert.equal(vc.length, 1, JSON.stringify(dirtyReport));
  assert.equal(vc[0].measurements.clipPx, 6);
  assert.equal(vc[0].summary, "Text extends past the vertical clip by 6px.");

  const cleanBand = await band(
    `<h2 style="height:28px;border:2px solid #cbd5e1;line-height:24px;overflow:hidden;font-size:16px;font-weight:700">Bordered Clean Heading</h2>`,
  );
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([cleanBand]));
  assert.equal(cleanReport.drc.violations.filter((v) => v.category === "vertical-clipping").length, 0);
});
test("light-mode subtle progress track (#f1f5f9 on #ffffff) routes to non-blocking DFM while collapsed dark track stays DRC", async () => {
  const lightTrackBand = await band(`<style>body{background:#ffffff}</style>
    <div style="padding:16px">
      <div style="width:240px;height:7px;border-radius:999px;background:#f1f5f9">
        <div style="width:120px;height:100%;border-radius:999px;background:#2563eb"></div>
      </div>
    </div>`);
  const lightReport = calibrateSnapshot(buildMeasurementSnapshot([lightTrackBand]), { profile: "full" });
  assert.equal(lightReport.drc.violations.filter((v) => v.category === "contrast-blend").length, 0);
  const lightDfm = lightReport.dfm.needs_review.filter((r) => r.category === "contrast-blend");
  assert.equal(lightDfm.length, 1, JSON.stringify(lightReport));
  assert.equal(lightDfm[0].measurements.surfaceKind, "track");
  assert.equal(
    calibrateSnapshot(buildMeasurementSnapshot([lightTrackBand])).dfm.needs_review.filter(
      (r) => r.category === "contrast-blend",
    ).length,
    0,
  );
});
test("composite fieldSurface catches full shell intrusion across label tags, deduplicates text-control, routes 2-3px grazes to DFM, and stays silent on clean, inner-prefix, and floating-label inputs", async () => {
  // (a1) Exact composite capsule bleed: <summary> overlaps gray pill shell by ~7-8px and inner "X" glyph by ~2-3px
  const bleedSummaryBand = await band(`<style>
    details{position:relative;width:318px;border-bottom:1px solid #e5e7eb}
    summary{position:absolute;left:12px;top:8px;height:32px;display:flex;align-items:center;font:600 13px/18px Arial;list-style:none}
    section{padding:8px 12px 8px 52px}
    .row{display:grid;grid-template-columns:82px 82px;gap:4px}
    .pill{display:flex;align-items:center;gap:2px;height:32px;padding:0 4px;border:1px solid transparent;border-radius:6px;background:#ededed}
    .tag{width:16px;font:12px/18px Arial;color:#555}
    input{width:54px;border:0;background:transparent;font:12px/18px Arial;color:#111}
  </style>
  <details open>
    <summary>Position</summary>
    <section><div class="row">
      <label id="x-pill" class="pill"><span class="tag">X</span><input aria-label="Horizontal" value="958" /></label>
      <label id="y-pill" class="pill"><span class="tag">Y</span><input aria-label="Vertical" value="240" /></label>
    </div></section>
  </details>`);
  const xPill = bleedSummaryBand.nodes.find((n) => n.selector === "#x-pill");
  const xInput = bleedSummaryBand.nodes.find((n) => n.tag === "input");
  const detailsNode = bleedSummaryBand.nodes.find((n) => n.tag === "details");
  assert.equal(xPill.fieldSurface, true);
  assert.equal(xPill.ctrl, false);
  assert.equal(xInput.isFormControl, true);
  assert.equal(xInput.ctrl, false);
  assert.equal(detailsNode.fieldSurface, false);

  const bleedSummaryReport = calibrateSnapshot(buildMeasurementSnapshot([bleedSummaryBand]));
  const summaryOverlaps = bleedSummaryReport.drc.violations.filter((v) => v.category === "layout-overlap");
  assert.equal(summaryOverlaps.length, 1, JSON.stringify(summaryOverlaps));
  assert.equal(summaryOverlaps[0].measurements.kind, "text-field-surface");
  assert.ok(summaryOverlaps[0].measurements.overlapPx >= 6, JSON.stringify(summaryOverlaps[0].measurements));
  assert.equal(
    bleedSummaryReport.dfm.needs_review.filter((r) => r.category === "optical-centering").length,
    0,
  );

  // (a2) Plain <span> label invading composite pill shell by ~5px WITHOUT touching padded inner "X" glyph
  const shellOnlyBand = await band(`<div style="display:grid;grid-template-columns:46px 1fr;width:240px;padding:12px">
    <span style="overflow:visible;white-space:nowrap;line-height:32px;font:600 13px/18px Arial">Position</span>
    <label style="display:flex;align-items:center;gap:4px;height:32px;padding:0 10px;border-radius:6px;background:#ededed;width:110px">
      <span style="font:12px/18px Arial;color:#555">X</span>
      <input value="958" style="width:60px;border:0;background:transparent;font:12px/18px Arial" />
    </label>
  </div>`);
  const shellOnlyReport = calibrateSnapshot(buildMeasurementSnapshot([shellOnlyBand]));
  const shellOnlyOverlaps = shellOnlyReport.drc.violations.filter((v) => v.category === "layout-overlap");
  assert.equal(shellOnlyOverlaps.length, 1, JSON.stringify(shellOnlyReport));
  assert.equal(shellOnlyOverlaps[0].measurements.kind, "text-field-surface");
  assert.ok(
    shellOnlyOverlaps[0].measurements.overlapXPx >= 3 && shellOnlyOverlaps[0].measurements.overlapXPx <= 10,
    JSON.stringify(shellOnlyOverlaps[0].measurements),
  );

  // (a3) Light 2.5px graze into shell -> DFM needs_review, NOT hard DRC
  const grazeBand = await band(`<div style="position:relative;width:260px;height:48px;padding:8px">
    <div style="position:absolute;left:8px;top:15px;font:14px/18px monospace;white-space:nowrap">ABCD</div>
    <label style="position:absolute;left:39px;top:8px;display:flex;align-items:center;height:32px;padding:0 8px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;width:120px">
      <span style="font:12px Arial;color:#555">X</span>
      <input value="10" style="width:60px;border:0;background:transparent" />
    </label>
  </div>`);
  const grazeRaw = category(extractBandMeasurements(grazeBand), "layout-overlap").filter(
    (m) => m.metrics.kind === "text-field-surface",
  );
  assert.equal(grazeRaw.length, 1, JSON.stringify(grazeRaw));
  // Ensure our fixture sits in the 2-3px graze zone
  const grazeX = grazeRaw[0].metrics.overlapXPx;
  assert.ok(grazeX >= 2 && grazeX < 3, `expected 2<=overlapXPx<3, got ${grazeX}`);
  const grazeReport = calibrateSnapshot(buildMeasurementSnapshot([grazeBand]));
  assert.equal(grazeReport.drc.violations.filter((v) => v.category === "layout-overlap").length, 0);
  const grazeDfm = grazeReport.dfm.needs_review.filter((r) => r.category === "layout-overlap");
  assert.equal(grazeDfm.length, 1, JSON.stringify(grazeReport));
  assert.equal(grazeDfm[0].measurements.kind, "text-field-surface");

  // (b) Clean spaced row + (c) inner prefix/inset affix + (d) Material top-border floating label -> 0 FPs
  const cleanBand = await band(`<div style="padding:12px;display:flex;flex-direction:column;gap:18px">
    <div style="display:flex;align-items:center;gap:8px">
      <span style="width:64px;font:600 13px/18px Arial">Position</span>
      <label style="display:flex;align-items:center;gap:4px;height:32px;padding:0 6px;border-radius:6px;background:#ededed;width:96px">
        <span style="font:12px/18px Arial;color:#555">X</span>
        <input value="958" style="width:54px;border:0;background:transparent;font:12px/18px Arial" />
      </label>
    </div>
    <div style="position:relative;width:200px;height:36px">
      <span style="position:absolute;left:10px;top:9px;font:13px/18px Arial;color:#555">$</span>
      <input value="42" style="width:200px;height:36px;padding:0 34px 0 24px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;font:13px/18px Arial" />
      <span style="position:absolute;right:10px;top:9px;font:12px/18px Arial;color:#555">USD</span>
    </div>
    <div style="position:relative;width:220px;margin-top:6px">
      <label style="position:absolute;left:12px;top:-7px;padding:0 4px;background:#fff;font:12px/14px Arial;color:#333">Email address</label>
      <input value="a@b.co" style="width:220px;height:40px;padding:0 12px;border:1px solid #94a3b8;border-radius:6px;background:#fff;font:14px/20px Arial" />
    </div>
  </div>`);
  const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([cleanBand]));
  assert.deepEqual(
    cleanReport.drc.violations.filter((v) => v.category === "layout-overlap"),
    [],
    JSON.stringify(cleanReport.drc.violations),
  );
  assert.deepEqual(
    cleanReport.dfm.needs_review.filter((r) => ["layout-overlap", "optical-centering"].includes(r.category)),
    [],
    JSON.stringify(cleanReport.dfm.needs_review),
  );
});
test("narrow overflow-hidden inspector panel clipping right-side composite or standalone numeric input is caught as horizontal-overflow while wide, scrollable, or offscreen panels stay clean", async () => {
  const panelHtml = (width, overflowX) => `<aside style="width:${width}px;overflow-x:${overflowX};overflow-y:hidden;background:#fff;padding:12px">
    <div style="display:flex;gap:8px;width:248px">
      <label id="x-field" style="display:flex;align-items:center;gap:4px;width:120px;height:32px;padding:0 6px;border-radius:6px;background:#ededed">
        <span style="font:12px/18px Arial;color:#555">X</span>
        <input value="958" style="width:84px;border:0;background:transparent;font:12px/18px Arial" />
      </label>
      <label id="w-field" style="display:flex;align-items:center;gap:4px;width:120px;height:32px;padding:0 6px;border-radius:6px;background:#ededed">
        <span style="font:12px/18px Arial;color:#555">W</span>
        <input value="1200" style="width:84px;border:0;background:transparent;font:12px/18px Arial" />
      </label>
    </div>
  </aside>`;

  const clippedReport = calibrateSnapshot(buildMeasurementSnapshot([await band(panelHtml(240, "hidden"))]));
  const clippedHo = clippedReport.drc.violations.filter((v) => v.category === "horizontal-overflow");
  assert.equal(clippedHo.length, 1, JSON.stringify(clippedReport));
  assert.equal(clippedHo[0].geometry.selector, "#w-field");
  assert.equal(clippedHo[0].measurements.edge, "right");
  assert.ok(clippedHo[0].measurements.overflowPx >= 18, JSON.stringify(clippedHo[0].measurements));

  // Standalone painted <input> clipped on right edge of narrow 240px panel
  const standaloneClipBand = await band(`<aside style="width:240px;overflow:hidden;background:#fff;padding:12px">
    <input id="wide-input" value="1200" style="width:240px;height:32px;padding:0 8px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;font:12px/18px Arial" />
  </aside>`);
  const standaloneReport = calibrateSnapshot(buildMeasurementSnapshot([standaloneClipBand]));
  const standaloneHo = standaloneReport.drc.violations.filter((v) => v.category === "horizontal-overflow");
  assert.equal(standaloneHo.length, 1, JSON.stringify(standaloneReport));
  assert.equal(standaloneHo[0].geometry.selector, "#wide-input");

  // Clean wide panel & scrollable panel & collapsed/offscreen drawer -> 0 horizontal-overflow
  for (const html of [
    panelHtml(280, "hidden"),
    panelHtml(240, "auto"),
    `<div style="width:160px;overflow:hidden"><input value="hidden" style="transform:translateX(200px);width:120px;height:32px;border:1px solid #ccc;background:#fff" /></div>`,
  ]) {
    const cleanReport = calibrateSnapshot(buildMeasurementSnapshot([await band(html)]));
    assert.deepEqual(
      cleanReport.drc.violations.filter((v) => v.category === "horizontal-overflow"),
      [],
      JSON.stringify(cleanReport.drc.violations),
    );
  }
});
test("media-object-balance catches sunken progress-bar upload row while silencing centered siblings, top-aligned tall cards, and centered avatar rows", async () => {
  const thumbSvg =
    '<div style="width:48px;height:48px;border-radius:8px;background:#cbd5e1;flex:none;display:grid;place-items:center"><svg width="24" height="24" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="3" fill="#475569"/></svg></div>';
  const uploadBand = await band(`<div style="background:#fff;padding:12px;width:360px">
    <ul style="list-style:none;padding:0;display:flex;flex-direction:column;gap:14px">
      <li id="row-uploading" style="display:flex;align-items:flex-start;gap:12px">
        ${thumbSvg}
        <div style="flex:1;padding-top:8px;display:flex;flex-direction:column;gap:4px">
          <div style="font:600 13px/16px Arial;color:#0f172a">Studio-24.webp</div>
          <div style="font:400 12px/14px Arial;color:#475569">Uploading 62%</div>
          <div role="progressbar" style="margin-top:2px;height:4px;border-radius:999px;background:#cbd5e1;overflow:hidden"><div style="width:62%;height:100%;background:#2563eb"></div></div>
        </div>
      </li>
      <li id="row-done-1" style="display:flex;align-items:center;gap:12px">
        ${thumbSvg}
        <div style="flex:1;padding-top:3px;display:flex;flex-direction:column;gap:4px">
          <div style="font:600 13px/16px Arial;color:#0f172a">Runner.webp</div>
          <div style="font:400 12px/14px Arial;color:#475569">Uploaded</div>
        </div>
      </li>
      <li id="row-done-2" style="display:flex;align-items:center;gap:12px">
        ${thumbSvg}
        <div style="flex:1;padding-top:3px;display:flex;flex-direction:column;gap:4px">
          <div style="font:600 13px/16px Arial;color:#0f172a">Close-up.png</div>
          <div style="font:400 12px/14px Arial;color:#475569">Uploaded</div>
        </div>
      </li>
    </ul>
  </div>`);
  const uploadSnap = buildMeasurementSnapshot([uploadBand]);
  const rawMob = category(uploadSnap.measurements, "media-object-balance");
  assert.equal(rawMob.length, 3, JSON.stringify(rawMob));
  const row1 = rawMob.find((m) => m.geometry.selector === "#row-uploading");
  assert.ok(row1, "expected #row-uploading measurement");
  assert.equal(row1.metrics.kind, "media-object-balance");
  assert.ok(row1.metrics.topOffsetPx >= 7 && row1.metrics.topOffsetPx <= 10, JSON.stringify(row1.metrics));
  assert.ok(row1.metrics.centerOffsetPx >= 5.5 && row1.metrics.centerOffsetPx <= 7.5, JSON.stringify(row1.metrics));
  assert.ok(row1.metrics.bottomOverhangPx >= 3 && row1.metrics.bottomOverhangPx <= 5, JSON.stringify(row1.metrics));
  assert.ok(row1.metrics.peerCenterDriftPx >= 3.5, JSON.stringify(row1.metrics));
  assert.equal(row1.flags.hasProgressBar, true);
  assert.equal(row1.flags.hasPeerRows, true);

  const report = calibrateSnapshot(uploadSnap);
  assert.equal(report.drc.violations.length, 0, JSON.stringify(report.drc.violations));
  const mobFindings = report.dfm.needs_review.filter((r) => r.category === "media-object-balance");
  assert.equal(mobFindings.length, 1, JSON.stringify(report.dfm.needs_review));
  assert.equal(mobFindings[0].geometry.selector, "#row-uploading");

  // (b) Clean top-aligned multi-paragraph media card stays silent
  const topCardBand = await band(`<div style="background:#fff;padding:12px;width:360px">
    <div id="card-top-aligned" style="display:flex;align-items:flex-start;gap:12px">
      ${thumbSvg}
      <div style="flex:1;display:flex;flex-direction:column;gap:6px">
        <div style="font:600 14px/16px Arial;color:#0f172a">Release notes</div>
        <p style="font:400 13px/18px Arial;color:#334155">Multi-paragraph media cards intentionally align the first line to the top edge of the thumbnail.</p>
        <p style="font:400 13px/18px Arial;color:#334155">Additional paragraphs extend well below the thumbnail bottom without implying misalignment.</p>
      </div>
    </div>
  </div>`);
  const topCardReport = calibrateSnapshot(buildMeasurementSnapshot([topCardBand]));
  assert.deepEqual(
    topCardReport.dfm.needs_review.filter((r) => r.category === "media-object-balance"),
    [],
    JSON.stringify(topCardReport.dfm.needs_review),
  );

  // (c) Clean single-line & 2-line centered avatar rows stay silent
  const avatarBand = await band(`<div style="background:#fff;padding:12px;width:360px;display:flex;flex-direction:column;gap:12px">
    <div id="avatar-1line" style="display:flex;align-items:center;gap:10px">
      <div style="width:40px;height:40px;border-radius:50%;background:#94a3b8;flex:none"></div>
      <div style="flex:1;font:600 14px/18px Arial;color:#0f172a">Alex Rivera</div>
    </div>
    <div id="avatar-2line" style="display:flex;align-items:center;gap:12px">
      <div style="width:48px;height:48px;border-radius:50%;background:#94a3b8;flex:none"></div>
      <div style="flex:1;display:flex;flex-direction:column;gap:2px">
        <div style="font:600 14px/18px Arial;color:#0f172a">Jordan Lee</div>
        <div style="font:400 12px/16px Arial;color:#475569">Design Engineer</div>
      </div>
    </div>
  </div>`);
  const avatarReport = calibrateSnapshot(buildMeasurementSnapshot([avatarBand]));
  assert.deepEqual(
    avatarReport.dfm.needs_review.filter((r) => r.category === "media-object-balance"),
    [],
    JSON.stringify(avatarReport.dfm.needs_review),
  );
});
test("box-shadow on CTA button does not mask collapsed text contrast, gradient theme-collapse blocks Hard DRC, and ul>li>a navbars catch sibling drift", async () => {
  // cb-01: elevated CTA button with box-shadow but text-shadow:none and <1.40:1 contrast must fire Hard DRC
  const ctaBand = await band(`<div style="background:#fff;padding:24px">
    <button id="elevated-cta" style="background:#242424;color:#3b3b3b;border:0;border-radius:8px;padding:10px 16px;font:600 14px Arial;box-shadow:0 2px 6px rgba(0,0,0,0.2)">Get started</button>
    <button id="shadowed-text" style="margin-left:12px;background:#242424;color:#3b3b3b;border:0;border-radius:8px;padding:10px 16px;font:600 14px Arial;text-shadow:0 1px 2px #000">Shadowed</button>
  </div>`);
  const ctaReport = calibrateSnapshot(buildMeasurementSnapshot([ctaBand]));
  const ctaCb = ctaReport.drc.violations.filter((v) => v.category === "contrast-blend");
  assert.equal(ctaCb.length, 1, JSON.stringify(ctaReport));
  assert.equal(ctaCb[0].geometry.selector, "#elevated-cta");

  // cb-05: heading over subtle gradient background collapsing to APCA |Lc| < 10 must fire Hard DRC in default geometry profile
  const gradBand = await band(`<section style="padding:24px;background:linear-gradient(180deg,#ffffff 0%,#f8fafc 100%)">
    <h1 id="ghost-heading" style="font:700 24px/30px Arial;color:#eef1f5">Ghost Headline</h1>
  </section>`);
  const gradReport = calibrateSnapshot(buildMeasurementSnapshot([gradBand]));
  assert.equal(
    gradReport.drc.violations.filter((v) => v.category === "overlay-contrast").length,
    1,
    JSON.stringify(gradReport),
  );

  // sa-06: semantic ul > li > a horizontal navbar catches +5.5px vertical drift while staying clean when aligned
  const navHtml = (driftPx) => `<nav style="background:#fff;padding:16px">
    <ul style="list-style:none;margin:0;padding:0;display:flex;align-items:center;gap:16px">
      <li><a href="#a" style="display:inline-block;padding:6px 8px;font:500 14px Arial;color:#111;text-decoration:none">Pro</a></li>
      <li><a id="drifted-nav" href="#b" style="display:inline-block;padding:6px 8px;font:500 14px Arial;color:#111;text-decoration:none;transform:translateY(${driftPx}px)">Teams</a></li>
      <li><a href="#c" style="display:inline-block;padding:6px 8px;font:500 14px Arial;color:#111;text-decoration:none">Pricing</a></li>
      <li><a href="#d" style="display:inline-block;padding:6px 8px;font:500 14px Arial;color:#111;text-decoration:none">Docs</a></li>
    </ul>
  </nav>`;
  const navDirty = calibrateSnapshot(buildMeasurementSnapshot([await band(navHtml(5.5))]));
  const navSa = navDirty.dfm.needs_review.filter((r) => r.category === "sibling-alignment");
  assert.equal(navSa.length, 1, JSON.stringify(navDirty));
  assert.equal(navSa[0].geometry.selector, "#drifted-nav");

  const navClean = calibrateSnapshot(buildMeasurementSnapshot([await band(navHtml(0))]));
  assert.deepEqual(
    navClean.dfm.needs_review.filter((r) => r.category === "sibling-alignment"),
    [],
  );
});
test("top-paint occlusion hides back-layer portals behind hero images, aria-hidden suppresses blended duplicate headings, and covering relative drawers isolate floatingLayerId", async () => {
  // 1. Back-layer portal behind an opaque hero banner with covering <img> (like closed portals behind hero)
  const svgHero = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="360" height="180"><rect width="360" height="180" fill="#eef2ff"/></svg>');
  const portalBand = await band(`<div style="position:relative;width:360px;height:200px;background:#fff">
    <div id="closed-portal" style="position:absolute;left:20px;top:30px;width:240px;height:120px">
      <p id="hidden-portal-text" style="font:14px/20px Arial;color:rgba(0,0,0,0.2)">Hidden menu item behind hero</p>
    </div>
    <div id="hero-banner" style="position:absolute;inset:0;z-index:1">
      <div style="position:relative;width:100%;height:100%">
        <img src="${svgHero}" style="position:absolute;inset:0;width:360px;height:180px;pointer-events:none" />
      </div>
    </div>
  </div>`);
  const portalSnap = buildMeasurementSnapshot([portalBand]);
  assert.deepEqual(
    calibrateSnapshot(portalSnap, { profile: "full" }).drc.violations.filter((v) => v.category === "contrast-blend"),
    [],
    JSON.stringify(calibrateSnapshot(portalSnap, { profile: "full" }).drc.violations),
  );

  // Transparent stretched-link overlay must NOT hide genuine collapsed text beneath it
  const stretchedBand = await band(`<div style="position:relative;width:280px;height:80px;background:#ffffff;padding:16px">
    <p id="real-ghost" style="font:14px/20px Arial;color:#f1f5f9">Invisible card text</p>
    <a href="#card" style="position:absolute;inset:0;background:transparent"></a>
  </div>`);
  assert.equal(
    calibrateSnapshot(buildMeasurementSnapshot([stretchedBand])).drc.violations.filter((v) => v.category === "contrast-blend").length,
    1,
  );

  // 2. aria-hidden decorative contrast & duplicate blended hero heading overlap
  const ariaBand = await band(`<div style="position:relative;width:340px;height:140px;background:#fff;padding:16px">
    <div aria-hidden="true" style="font:12px/16px monospace;color:rgba(0,0,0,0.12)">text-xs/6 grid-meta</div>
    <div style="position:relative;margin-top:12px">
      <h1 style="font:700 28px/32px Arial;color:#0f172a;margin:0">Blended Headline</h1>
      <h1 aria-hidden="true" style="position:absolute;inset:0;font:700 28px/32px Arial;color:rgba(37,99,235,0.4);margin:0">Blended Headline</h1>
    </div>
  </div>`);
  const ariaReport = calibrateSnapshot(buildMeasurementSnapshot([ariaBand]), { profile: "full" });
  assert.deepEqual(ariaReport.drc.violations, [], JSON.stringify(ariaReport.drc.violations));

  // 3. Covering position:relative drawer (zIndex > 0, bgAlpha >= 0.95, boxShadow) gets its own floatingLayerId
  const drawerBand = await band(`<div style="display:flex;width:360px;height:220px;background:#fff">
    <aside id="expanded-drawer" style="position:relative;z-index:20;width:180px;height:220px;flex:none;background:#ffffff;box-shadow:0 8px 24px rgba(0,0,0,0.14);padding:16px">
      <a href="#new" style="display:block;padding:8px 12px;font:500 14px Arial;color:#111">New Project</a>
    </aside>
    <main style="margin-left:-120px;width:280px;padding:16px">
      <p style="font:14px/20px Arial;color:#111;margin-top:8px">Underlying page copy covered by expanded drawer</p>
    </main>
  </div>`);
  const drawerReport = calibrateSnapshot(buildMeasurementSnapshot([drawerBand]));
  assert.deepEqual(
    drawerReport.drc.violations.filter((v) => v.category === "layout-overlap"),
    [],
    JSON.stringify(drawerReport.drc.violations),
  );
});
test("false popovers, inset shadows, scrollable dialogs, masked carousels, and fixed negative-inset edge tabs stay quiet while real clips stay caught", async () => {
  // 1. False open-popover cases: pointer-events:none fade, empty gradient indicator, screenshot container, <12px sliver, inset shadow
  const falsePopBand = await band(`<div style="position:relative;width:360px;height:260px;background:#fff;overflow:hidden">
    <span style="position:absolute;left:-40px;top:10px;width:440px;height:80px;z-index:2;pointer-events:none;background:linear-gradient(90deg,transparent,#000)"></span>
    <div style="position:relative;width:120px;height:60px;overflow:hidden;margin-top:95px">
      <div style="position:absolute;left:0;right:0;bottom:-4px;height:24px;z-index:2;background:linear-gradient(transparent,#fff)"></div>
    </div>
    <div aria-label="Screenshot of app workspace" style="position:relative;width:240px;height:60px;overflow:hidden;margin-top:8px">
      <div style="position:absolute;right:-30px;top:4px;width:180px;height:48px;z-index:3;background:#111;color:#fff;box-shadow:0 4px 12px rgba(0,0,0,0.3)">Preview card</div>
    </div>
    <div style="width:240px;height:80px;overflow:hidden;margin-top:8px">
      <div style="width:240px;height:92px;background:rgba(255,255,255,0.2);box-shadow:inset 0 0 0 1px rgba(0,0,0,0.15)">Demo frame</div>
    </div>
  </div>`);
  const falsePopReport = calibrateSnapshot(buildMeasurementSnapshot([falsePopBand]));
  assert.deepEqual(
    [...falsePopReport.drc.violations, ...falsePopReport.dfm.needs_review].filter((x) => x.category === "layer-clipping"),
    [],
    JSON.stringify(falsePopReport),
  );

  // 2. Scrollable fixed dialog inside overflow-y:auto backdrop -> 0 layer-clipping
  const scrollDialogBand = await band(`<div style="position:fixed;inset:0;overflow-y:auto;background:rgba(0,0,0,0.4);padding:16px">
    <section role="dialog" style="background:#fff;width:320px;height:600px;box-shadow:0 12px 32px rgba(0,0,0,0.2);padding:16px">Tall scrollable pricing dialog</section>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([scrollDialogBand])).drc.violations.filter((v) => v.category === "layer-clipping"),
    [],
  );

  // 3. Masked fade horizontal carousel & fixed negative-inset rotated tab -> 0 horizontal-overflow
  const maskedAndTabBand = await band(`<div style="width:400px;overflow-x:hidden;mask-image:linear-gradient(90deg,#000 80%,transparent);-webkit-mask-image:linear-gradient(90deg,#000 80%,transparent)">
    <div style="display:flex;gap:12px">
      <div style="flex:0 0 220px;height:80px;background:#eee;padding:8px">Card 1</div>
      <div style="flex:0 0 220px;height:80px;background:#eee;padding:8px">Card 2 masked fade</div>
    </div>
  </div>
  <div style="position:fixed;left:-16px;top:140px;rotate:-8deg;z-index:20">
    <a href="#toggle" style="display:block;width:110px;height:56px;background:#fff;border:2px solid #111;padding:6px;font:600 12px Arial;color:#111">EDGE TAB</a>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([maskedAndTabBand])).drc.violations.filter((v) => v.category === "horizontal-overflow"),
    [],
  );
});
test("CSS pseudo-element icons, tight display headings, rotated empty-AABB corners, corner ribbons, dashed-border cards, and transparent full-span wrappers stay clean", async () => {
  // 1. Button with leading CSS ::before/::after chevron icon (no SVG) -> classified as icon-text and centered
  const pseudoBtnBand = await band(`<style>
    .cta{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:144px;height:44px;padding:0 24px;border-radius:6px;background:#165dff;color:#fff;font:500 15px Arial;text-decoration:none}
    .chev{position:relative;display:inline-block;width:14px;height:14px}
    .chev::before{content:"";position:absolute;left:2px;top:3px;width:7px;height:7px;border-top:2px solid #fff;border-right:2px solid #fff;transform:rotate(45deg)}
  </style>
  <div style="padding:16px;background:#fff"><a class="cta" href="#start"><span class="chev"></span><span>Get Started</span></a></div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([pseudoBtnBand])).dfm.needs_review.filter((r) => r.category === "optical-centering"),
    [],
    JSON.stringify(calibrateSnapshot(buildMeasurementSnapshot([pseudoBtnBand])).dfm.needs_review),
  );

  // 2. Tight display heading (line-height: 1.0, font-size: 44px) wrapping across 2 lines with zero ink overlap -> 0 layout-overlap
  const tightH1Band = await band(`<div style="width:280px;padding:16px;background:#09090b;color:#f8fafc">
    <h1 style="margin:0;font:600 44px/44px Arial"><span>Build software</span> <span>faster today</span></h1>
  </div>`);
  assert.deepEqual(
    [...calibrateSnapshot(buildMeasurementSnapshot([tightH1Band])).drc.violations, ...calibrateSnapshot(buildMeasurementSnapshot([tightH1Band])).dfm.needs_review].filter(
      (x) => x.category === "layout-overlap",
    ),
    [],
  );

  // 3. Rotated display span whose inflated AABB touches adjacent paragraph in empty corner -> 0 layout-overlap
  const rotBand = await band(`<div style="position:relative;width:360px;height:200px;background:#efefef;color:#111">
    <p style="position:absolute;right:12px;top:16px;width:110px;margin:0;font:14px/18px Arial">Short side copy above</p>
    <span style="position:absolute;left:12px;top:76px;display:inline-block;font:900 72px/64px Arial;rotate:-5deg">BOLD</span>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([rotBand])).drc.violations.filter((v) => v.category === "layout-overlap"),
    [],
  );

  // 4. Corner-anchored negative-offset ribbon badge ("HOT") on a card -> 0 layout-overlap
  const ribbonBand = await band(`<div style="position:relative;width:280px;height:140px;margin:20px">
    <a href="#pro" style="display:block;width:280px;height:140px;padding:16px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#111;text-decoration:none;font:600 15px Arial">Pro Plan Card</a>
    <div style="position:absolute;top:8px;right:-8px;padding:2px 8px;height:22px;background:#ef4444;color:#fff;font:600 12px/18px Arial">HOT</div>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([ribbonBand])).drc.violations.filter((v) => v.category === "layout-overlap"),
    [],
  );

  // 5. Dashed-border white card on white background -> border stroke sampled in full/a11y profile -> 0 card contrast-blend
  const dashedCardBand = await band(`<div style="padding:20px;background:#ffffff">
    <div style="width:260px;height:100px;padding:16px;background:#ffffff;border:1px dashed #94a3b8;border-radius:8px;color:#0f172a;font:14px Arial">Dashed upload dropzone</div>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([dashedCardBand]), { profile: "full" }).drc.violations.filter((v) => v.category === "contrast-blend"),
    [],
  );

  // 6. Transparent full-height flex centering wrapper inside bordered navbar -> 0 intrusion-collision
  const navbarBand = await band(`<div style="position:relative;width:360px;height:76px;border:1px solid rgba(0,0,0,0.2);background:#fff">
    <div style="position:absolute;right:12px;top:0;height:74px;display:flex;align-items:center;gap:8px">
      <a href="#login" style="font:14px Arial;color:#111;text-decoration:none">Log in</a>
    </div>
  </div>`);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([navbarBand])).drc.violations.filter((v) => v.category === "intrusion-collision"),
    [],
  );
});
test("apcaLc computes APCA-W3 0.0.98G-4g signed lightness contrast and measures text & overlay apcaLc", async () => {
  // Known-good APCA-W3 0.0.98G-4g reference literals
  assert.equal(apcaLc(224, 224, 223, 255, 255, 255), 15.87); // #e0e0df on #ffffff (@这张图)
  assert.equal(apcaLc(58, 58, 58, 36, 36, 36), 0); // #3a3a3a on #242424 (invisible dark-on-dark)
  assert.equal(apcaLc(42, 42, 50, 21, 21, 26), 0); // #2a2a32 on #15151a (Arena case-06)
  assert.equal(apcaLc(241, 245, 249, 255, 255, 255), 0); // #f1f5f9 on #ffffff (below loClip 0.1 floor)
  assert.equal(apcaLc(235, 235, 235, 255, 255, 255), 9.35); // #ebebeb on #ffffff (BoW < 10)
  assert.equal(apcaLc(53, 149, 181, 8, 126, 164), -9.39); // #3595b5 on #087ea4 (WoB |Lc| < 10)
  assert.ok(Math.abs(apcaLc(0, 0, 0, 255, 255, 255) - 106.04) < 0.05); // #000 on #fff
  assert.ok(Math.abs(apcaLc(255, 255, 255, 0, 0, 0) - -107.88) < 0.05); // #fff on #000

  // Real browser render: #e0e0df on #fff emits apcaLc ≈ +15.87 (0 Hard DRC in default geometry);
  // #2a2a32 on #15151a and #f1f5f9 on #fff emit |apcaLc| < 10 (Hard DRC in default geometry);
  // overlay-contrast emits median signed apcaLc.
  const b = await band(`<div style="background:#ffffff;padding:12px">
    <span id="subtle-caption" style="color:#e0e0df;font:12px Arial">@这张图</span>
    <span id="white-washout" style="margin-left:12px;color:#f1f5f9;font:600 14px Arial">Invisible</span>
  </div>
  <div style="background:#15151a;padding:12px">
    <button id="dark-collapse" style="background:#15151a;color:#2a2a32;border:0;font:600 13px Arial">Upgrade Plan</button>
  </div>
  <section style="background:linear-gradient(180deg,#ffffff 0%,#f5f7fa 100%);padding:12px">
    <h1 id="overlay-washout" style="color:#f0f2f5;font:700 20px Arial">Overlay Ghost</h1>
  </section>`);
  const snap = buildMeasurementSnapshot([b]);
  assert.equal(snap.schemaVersion, 1);

  const subtle = snap.measurements.find((m) => m.category === "contrast-blend" && m.geometry.selector === "#subtle-caption");
  assert.ok(subtle, "subtle caption measured");
  assert.equal(subtle.metrics.kind, "text");
  assert.equal(typeof subtle.metrics.apcaLc, "number");
  assert.ok(subtle.metrics.apcaLc >= 14 && subtle.metrics.apcaLc <= 18, `expected ~15.87, got ${subtle.metrics.apcaLc}`);

  const washout = snap.measurements.find((m) => m.category === "contrast-blend" && m.geometry.selector === "#white-washout");
  assert.ok(washout, "white washout measured");
  assert.equal(typeof washout.metrics.apcaLc, "number");
  assert.ok(Math.abs(washout.metrics.apcaLc) < 10, `expected |Lc|<10, got ${washout.metrics.apcaLc}`);

  const dark = snap.measurements.find(
    (m) => m.category === "contrast-blend" && m.metrics.kind === "text" && m.geometry.selector === "#dark-collapse",
  );
  assert.ok(dark, "dark collapse measured");
  assert.equal(dark.metrics.apcaLc, 0);

  const overlay = snap.measurements.find((m) => m.category === "overlay-contrast" && m.geometry.selector === "#overlay-washout");
  assert.ok(overlay, "overlay washout measured");
  assert.equal(typeof overlay.metrics.apcaLc, "number");
  assert.ok(Math.abs(overlay.metrics.apcaLc) < 10, `expected overlay |Lc|<10, got ${overlay.metrics.apcaLc}`);

  // End-to-end default geometry calibration: #e0e0df/@这张图 stays quiet; white washout, dark collapse, overlay washout all block
  const geom = calibrateSnapshot(snap);
  const contrastSelectors = geom.drc.violations
    .filter((v) => v.category === "contrast-blend" || v.category === "overlay-contrast")
    .map((v) => v.geometry.selector)
    .sort();
  assert.deepEqual(contrastSelectors, ["#dark-collapse", "#overlay-washout", "#white-washout"]);
});
test("isVisuallyHiddenSrOnly filters 1x44, zero-area clip:rect, and >=99% clip-path:inset on both self and outer link", async () => {
  // Pure function unit checks
  assert.equal(isVisuallyHiddenSrOnly({ w: 1, h: 44 }, { position: "absolute", overflowX: "hidden" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 2, h: 44 }, { position: "fixed", overflowX: "clip" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 1, h: 1 }, { position: "static", overflow: "hidden" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clip: "rect(1px, 1px, 1px, 1px)" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clip: "rect(0px, 0px, 0px, 0px)" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clipPath: "inset(0px 0px 99.9% 99.9%)" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clipPath: "inset(50%)" }), true);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clipPath: "inset(100%)" }), true);
  // Negative controls: real visible elements must stay false
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clip: "rect(0px, 80px, 20px, 0px)", clipPath: "none" }), false);
  assert.equal(isVisuallyHiddenSrOnly({ w: 80, h: 20 }, { clipPath: "inset(10% 10% 10% 10%)" }), false);
  assert.equal(isVisuallyHiddenSrOnly({ w: 1, h: 44 }, { position: "static", overflowX: "hidden" }), false);
  assert.equal(isVisuallyHiddenSrOnly({ w: 120, h: 44 }, { position: "absolute", overflowX: "hidden" }), false);

  // Real Chromium render: Apple-style sr-only nav labels inside 30px overflow-hidden <a> must emit 0 horizontal-overflow
  const b = await band(`<nav style="display:flex;gap:12px;padding:12px">
    <a id="nav-strip" href="#a" style="position:relative;display:inline-block;width:30px;height:44px;overflow:hidden">
      <span style="position:absolute;width:1px;height:44px;overflow:hidden;white-space:nowrap">MacBook Pro Navigation</span>
    </a>
    <a id="nav-rect" href="#b" style="position:relative;display:inline-block;width:30px;height:44px;overflow:hidden">
      <span style="position:absolute;width:80px;height:20px;clip:rect(1px, 1px, 1px, 1px);white-space:nowrap">iPad Pro Navigation</span>
    </a>
    <a id="nav-inset" href="#c" style="position:relative;display:inline-block;width:30px;height:44px;overflow:hidden">
      <span style="position:absolute;width:80px;height:20px;clip-path:inset(0 0 99.9% 99.9%);white-space:nowrap">iPhone Navigation</span>
    </a>
  </nav>`);
  const ho = category(extractBandMeasurements(b), "horizontal-overflow");
  assert.deepEqual(ho, [], JSON.stringify(ho));
});
test("measure.mjs single-ownership scroll/clip guards: c.scrollY off-by-one, inner scrollY scrolled-out text, and >2px box-cropped focus-ring", async () => {
  // 1. inScrollYContainer off-by-one: shadow directly inside overflow-y:auto; overflow-x:hidden container (c.scrollY === true)
  const scrollShadowBand = await band(`<aside id="sidebar-scroll" style="width:200px;height:200px;overflow-y:auto;overflow-x:hidden;padding:12px 0">
    <button id="sidebar-cta" style="width:200px;height:38px;border:0;background:#fff;box-shadow:0 8px 24px 0 rgba(0,0,0,0.2)">New project</button>
    <div style="height:400px"></div>
  </aside>`);
  const lcScroll = category(extractBandMeasurements(scrollShadowBand), "layer-clipping");
  assert.equal(lcScroll.length, 1, JSON.stringify(lcScroll));
  assert.equal(lcScroll[0].flags.inScrollYContainer, true);
  assert.deepEqual(
    calibrateSnapshot(buildMeasurementSnapshot([scrollShadowBand])).dfm.needs_review.filter(
      (r) => r.category === "layer-clipping",
    ),
    [],
  );

  // 2. Inner scrollY scrolled-out text must NOT emit vertical-clipping or micro-clip against outer overflow-y:hidden shell
  await page.setContent(`<style>*{margin:0;box-sizing:border-box}body{font:14px/18px Arial}</style>
  <div id="workbench" style="width:320px;height:260px;overflow:hidden">
    <div style="height:60px;background:#eee">Header</div>
    <div id="chat-flow" style="height:200px;overflow-y:auto;background:#fff">
      <div id="scrolled-past" style="height:18px">Scrolled completely out of inner chat scroll</div>
      <div style="height:400px;padding-top:60px">Visible chat body</div>
    </div>
  </div>`);
  // Scroll chat-flow down 64px so #scrolled-past sits at y = 60 - 64 = -4px (clipped 4px by #workbench y=0,
  // yet completely above #chat-flow y=60 because bottom = 14px <= 60px!)
  await page.evaluate(() => {
    document.querySelector("#chat-flow").scrollTop = 64;
  });
  const scrollNodes = await page.evaluate(collectDomInPage);
  const fullRaw = await sharp(await page.screenshot()).removeAlpha().raw().toBuffer();
  await page.addStyleTag({
    content:
      "*{-webkit-text-fill-color:transparent!important}svg,img,canvas,[role=img]{visibility:hidden!important}",
  });
  const baseRaw = await sharp(await page.screenshot()).removeAlpha().raw().toBuffer();
  const scrolledBand = { nodes: scrollNodes, fullRaw, baseRaw, capW: 400, capH: 300, imgW: 800, imgH: 600 };
  const scrolledMs = extractBandMeasurements(scrolledBand);
  assert.deepEqual(
    scrolledMs.filter(
      (m) =>
        (m.category === "vertical-clipping" || m.category === "micro-clip") &&
        m.geometry.selector === "#scrolled-past",
    ),
    [],
    JSON.stringify(scrolledMs.filter((m) => m.geometry.selector === "#scrolled-past")),
  );

  // 3. Off-clip / >2px box-cropped focus-ring (like cropped gallery/parallax images) is skipped in measure.mjs,
  // while genuine tight focus-ring (boxClipPx === 0) is still emitted.
  const cropRingBand = await band(`<div style="padding:12px">
    <div style="width:160px;height:60px;overflow:hidden;position:relative">
      <div id="cropped-gallery" style="width:240px;height:50px;background:#eef;box-shadow:0 0 0 2px #2563eb">Cropped</div>
    </div>
    <div style="width:160px;height:40px;overflow:hidden;margin-top:12px">
      <button id="tight-ring" style="width:120px;height:40px;border:0;background:#fff;box-shadow:0 0 0 4px #2563eb">Focus</button>
    </div>
  </div>`);
  const lcCrop = category(extractBandMeasurements(cropRingBand), "layer-clipping");
  assert.deepEqual(
    lcCrop.map((m) => m.geometry.selector),
    ["#tight-ring"],
    JSON.stringify(lcCrop),
  );
});

test("scroll fold suppresses only outer clips at a real vertical scroll boundary", async (t) => {
  const original = page.viewportSize();
  t.after(() => page.setViewportSize(original));
  await page.setViewportSize({ width: 375, height: 812 });
  const inspect = async (content, height = "100%") => {
    const b = await band(`<div style="height:812px;overflow:hidden">
      <main style="height:${height};overflow-y:auto;font:13px/15px Arial">${content}</main>
    </div>`);
    const main = b.nodes.find((n) => n.tag === "main");
    const snapshot = buildMeasurementSnapshot([b]);
    return { main, snapshot, ...calibrateSnapshot(snapshot) };
  };
  const long = '<div style="height:1000px"></div>';
  const bottom = '<div style="padding-top:810px">Pricing</div>' + long;
  const top = '<div style="position:relative;top:-9px">Pricing</div>';
  const hardClip = (r) => assert.ok(category(r.drc.violations, "vertical-clipping").length > 0);

  const short = await inspect(top);
  assert.equal(short.main.scrollHeight, short.main.clientHeight);
  hardClip(short);
  hardClip(await inspect('<h2 style="height:22px;overflow:hidden;font:18px/22px Arial">First<br>Second</h2>' + long));
  hardClip(await inspect(bottom, "815px"));

  for (const content of [bottom, top + long]) {
    const r = await inspect(content);
    assert.ok(r.main.scrollHeight > r.main.clientHeight + 1);
    assert.deepEqual(r.drc.violations, []);
    assert.deepEqual(r.dfm.needs_review, []);
    assert.deepEqual(category(r.snapshot.measurements, "micro-clip"), []);
  }
});
