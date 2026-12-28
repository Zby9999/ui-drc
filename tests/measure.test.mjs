import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import sharp from "sharp";
import { collectDomInPage, debugComparePaintOrderVsHitTest } from "../src/dom.mjs";
import { extractBandMeasurements, buildMeasurementSnapshot } from "../src/measure.mjs";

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
  return { nodes, fullRaw, baseRaw: await shot(), capW: 400, capH: 300, imgW: 800, imgH: 600 };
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
