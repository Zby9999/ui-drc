import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, calibrateSnapshot, validateWaivers } from "../src/calibrate.mjs";

function snapshot(...rows) {
  return {
    schemaVersion: 1,
    meta: { url: "https://example.test/shop/cart", viewport: { width: 1200, height: 800 } },
    measurements: rows.map(([category, metrics, flags = {}, i], n) => {
      i ??= n;
      const box = { x: (i % 10) * 100, y: Math.floor(i / 10) * 60, width: 80, height: 40 };
      return {
        measurementId: "b0:m" + n,
        category,
        metrics,
        flags,
        geometry: {
          bandIndex: 0,
          selector: "#item" + i,
          captureBox: box,
          parentCaptureBox: null,
          viewportBbox: box,
          docBbox: box,
        },
      };
    }),
  };
}
const card = (contrastRatio, labelMaxContrastRatio = 5) => [
  "contrast-blend",
  { kind: "surface", surfaceKind: "card", contrastRatio, labelMaxContrastRatio },
];
const text = (contrastRatio) => ["contrast-blend", { kind: "text", contrastRatio }];
const ids = (items) => items.map((i) => i.sourceMeasurementId);
test("locked defaults separate readable cards and severe text from nonblocking review", () => {
  assert.deepEqual(DEFAULT_POLICY.optical, { ruler: "hybrid", wHostFloor: 0.22, loupeOuterTicks: false });
  assert.equal(DEFAULT_POLICY.drc.cardBorderMinContrast, 1.07);
  assert.equal(DEFAULT_POLICY.drc.textMinContrast, 1.85);
  assert.deepEqual(DEFAULT_POLICY.dfm, { maxReviewItems: 3, maxLoupeTokens: 300 });
  const input = snapshot(
    card(1.06),
    card(1.07),
    card(1.1),
    card(1.11),
    card(1.01, 1.2),
    text(1.84),
    text(1.85),
  );
  const before = structuredClone(input);
  const r = calibrateSnapshot(input);
  assert.equal(r.schemaVersion, 2);
  assert.ok(r.hasViolations && r.hasReviewItems);
  assert.deepEqual(ids(r.drc.violations), ["b0:m0", "b0:m5"]);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m1", "b0:m2"]);
  assert.ok(r.drc.violations.every((x) => x.summary && x.suggestedFix));
  assert.deepEqual(input, before);
  assert.equal(JSON.stringify(r), JSON.stringify(calibrateSnapshot(JSON.parse(JSON.stringify(input)))));
});
const overlap = ["layout-overlap", { kind: "flex-adjacent", overlapPx: 5 }];
const intrusion = ["intrusion-collision", { clearancePx: 1, asymmetryPx: 10 }];
const vertical = ["vertical-clipping", { clipPx: 6 }];
const horizontal = ["horizontal-overflow", { kind: "viewport-text", overflowPx: 5 }];
test("physical defects block only after paint, layer and intent guards", () => {
  const input = snapshot(
    overlap,
    vertical,
    horizontal,
    intrusion,
    ["surface-seam", { seamRgbDelta: 10, gutterRgbDiff: 0, railUniformityDiff: 1 }],
    ["layer-clipping", { kind: "open-popover", layerClipPx: 5 }],
    ...["occludedByBackdrop", "differentFloatingLayer", "avatarStackBoxOnly", "occludedByOpaqueOverlay"].map(
      (k) => [...overlap, { [k]: true }],
    ),
    [...intrusion, { mediaScrubberBar: true }],
    [...intrusion, { inCornerZone: true }],
    [...vertical, { decorativeCroppedHero: true }],
    [...horizontal, { hasEllipsis: true }],
    [...text(1.5), { decorativeIndexNumeral: true }],
  );
  assert.deepEqual(
    ids(calibrateSnapshot(input).drc.violations),
    Array.from({ length: 6 }, (_, i) => "b0:m" + i),
  );
  assert.equal(
    calibrateSnapshot(input, { guards: { suppressOccludedByBackdrop: false } }).drc.violations.length,
    7,
  );
});
function optical(controlKind, v2, v3, h = 0, flags = {}) {
  return [
    "optical-centering",
    {
      opticalRulers: {
        controlKind,
        m1: { vDeltaPx: 0, hDeltaPx: 0 },
        m2: { vOffsetPx: v2, hOffsetPx: h },
        m3: { vDeltaPx: v3, hDeltaPx: h },
      },
    },
    flags,
  ];
}
test("hybrid uses signed M2 for icons, M3 for text and fused wrappers, mixed offset for alignment", () => {
  for (const row of [
    optical("single-icon", -5, 0),
    optical("text-only", 0, 5),
    optical("icon-text", 0, 5),
    optical("painted-icon-tile", 0, 5),
    ["icon-alignment", { iconOffsetPx: -3, m1OffsetPx: 0, m2OffsetPx: 0, m3OffsetPx: 0 }],
  ]) {
    const input = snapshot(row);
    assert.equal(calibrateSnapshot(input).hasReviewItems, true);
    assert.equal(calibrateSnapshot(input, { optical: { ruler: "m1" } }).hasReviewItems, false);
  }
  assert.equal(
    calibrateSnapshot(
      snapshot(
        optical("icon-text", 14, 0),
        optical("single-icon", 0, 8),
        optical("text-only", 0, 0, 25, { isLeftSquareAnchoredRow: true }),
        optical("single-icon", 0, 0, 8, { isSplitButtonHalf: true }),
      ),
    ).hasReviewItems,
    false,
  );
});
const drift = (n) => ["sibling-alignment", { siblingDriftPx: n }];
test("craft stays neutral, ranked, diverse and nonblocking", () => {
  for (const row of [
    drift(16),
    ["corner-inset", { anchorCorner: "left-square-row", cornerInsetDeltaPx: -8 }],
    ["concentric-radius", { insetPx: 6, concentricRadiusDeltaPx: -7 }],
    ["layer-clipping", { kind: "focus-ring", layerClipPx: 2 }],
    ["micro-clip", { microClipPx: 2, inkTouchesClipEdge: true }],
    ["overlay-contrast", { contrastRatio: 2.5 }, { isControlOrPill: true }],
    ["layout-overlap", { kind: "avatar-glyph-encroachment", glyphEncroachmentPx: 2 }],
  ]) {
    const r = calibrateSnapshot(snapshot(row));
    assert.ok(!r.hasViolations && r.hasReviewItems, row[0]);
    assert.doesNotMatch(r.dfm.needs_review[0].observation, /fix|check|should|ignore|adjust/i);
  }
  const r = calibrateSnapshot(snapshot(drift(4), drift(-10), drift(9), card(1.09), drift(5)));
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m1", "b0:m2", "b0:m3"]);
  assert.deepEqual(
    r.dfm.needs_review.map((x) => x.loupeIndex),
    [1, 2, 3],
  );
});
test("explicit waivers settle before ranking and reject broad or unauditable scopes", () => {
  const w = { rule: "sibling-alignment", selector: "#item1", route: "/shop/*", reason: "Intentional" };
  const input = snapshot(
    [...vertical, { waivedAttrRules: ["vertical-clipping"], waiveReason: "Cropped" }],
    drift(60),
    drift(5),
    drift(4),
    card(1.1),
  );
  const r = calibrateSnapshot(input, {}, [w]);
  assert.deepEqual(
    r.waived.map((x) => [x.id, x.waiverSource, x.reason]),
    [
      ["waive-1", "dom-attr", "Cropped"],
      ["waive-2", "project-config", "Intentional"],
    ],
  );
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m2", "b0:m3", "b0:m4"]);
  assert.equal(calibrateSnapshot(input, {}, [{ ...w, route: "/other" }]).waived.length, 1);
  for (const bad of [
    { selector: " HTML " },
    { selector: "body" },
    { selector: "*" },
    { rule: "*" },
    { reason: " " },
  ])
    assert.throws(() => validateWaivers([{ ...w, ...bad }]));
  assert.throws(() => calibrateSnapshot(snapshot([...vertical, { waivedAttrRules: ["*"] }])));
});
test("document coordinates dedupe bands and DRC coverage removes redundant reviews", () => {
  const input = snapshot(vertical, [...vertical, {}, 0], [...drift(9), {}, 0], drift(5));
  input.measurements[1].geometry.bandIndex = 1;
  const r = calibrateSnapshot(input);
  assert.deepEqual(ids(r.drc.violations), ["b0:m0"]);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m3"]);
});
test("94 synthetic Dev-size JSON snapshots replay within 50 ms and match live bytes", (t) => {
  const pages = Array.from({ length: 94 }, (_, n) =>
    snapshot(
      ...Array.from({ length: 100 }, (_, i) => {
        const v = (i + n) % 20;
        if (v === 0) return drift(n % 8);
        if (v === 1) return card(1.05 + (n % 6) / 100);
        if (v === 2) return [...overlap, { differentFloatingLayer: n % 5 !== 0 }];
        if (v < 10) return optical("icon-text", 12, v % 5);
        return text(2 + v / 10);
      }),
    ),
  );
  const live = pages.map((p) => JSON.stringify(calibrateSnapshot(p)));
  const loaded = JSON.parse(JSON.stringify(pages));
  const start = performance.now();
  const results = loaded.map((p) => calibrateSnapshot(p));
  const elapsed = performance.now() - start;
  t.diagnostic("94 × 100 measurements in " + elapsed.toFixed(2) + " ms");
  assert.deepEqual(
    results.map((r) => JSON.stringify(r)),
    live,
  );
  assert.ok(elapsed <= 50);
});
test("flush rail seam remains visible when the band edge repeats the corner sample", () => {
  const seam = ["surface-seam", { seamRgbDelta: 221, gutterRgbDiff: 221, railUniformityDiff: 0 }];
  assert.equal(calibrateSnapshot(snapshot(seam)).hasViolations, true);
});
test("optical centering respects axis intent, descender typography, thin-stroke icon-text and asymmetric kbd padding", () => {
  const makeOpt = (controlKind, m1, m3, pad, flags = {}) => [
    "optical-centering",
    {
      opticalRulers: {
        controlKind,
        m1: { vDeltaPx: m1[0], hDeltaPx: m1[1] },
        m2: { vOffsetPx: m3[0], hOffsetPx: m3[1] },
        m3: { vDeltaPx: m3[0], hDeltaPx: m3[1] },
      },
      padTopPx: pad[0],
      padRightPx: pad[1],
      padBottomPx: pad[2],
      padLeftPx: pad[3],
    },
    flags,
  ];
  assert.equal(
    calibrateSnapshot(
      snapshot(
        makeOpt("text-only", [1, -180], [1, -180], [2, 8, 2, 8], { isHorizontallyCentered: false }),
        makeOpt("text-only", [60, 0], [60, 0], [0, 0, 0, 0], { isVerticallyCentered: false }),
        makeOpt("text-only", [3, 0], [4.0, 0], [0, 10, 0, 10], { hasDescender: true, isHorizontallyCentered: true, isVerticallyCentered: true }),
        makeOpt("icon-text", [1, 2.2], [2, 4.5], [0, 16, 0, 16], { isHorizontallyCentered: true, isVerticallyCentered: true }),
      ),
    ).hasReviewItems,
    false,
  );
  const dirty = calibrateSnapshot(
    snapshot(
      makeOpt("painted-icon-tile", [2, 8.5], [1.2, 9.0], [10, 10, 10, 22], { isHorizontallyCentered: true, isVerticallyCentered: true, hasInlineShortcutChild: true }),
      makeOpt("text-only", [6.5, 0], [5.4, 0], [15, 16, 8, 16], { hasDescender: true, isHorizontallyCentered: true, isVerticallyCentered: true }),
    ),
  );
  assert.equal(dirty.dfm.needs_review.length, 2);
});
test("concentric radius filters decoupled insets and floating single-corner controls", () => {
  assert.equal(
    calibrateSnapshot(
      snapshot(
        ["concentric-radius", { outerRadiusPx: 14, innerRadiusPx: 10, insetPx: 12, concentricRadiusDeltaPx: 8 }],
        ["concentric-radius", { outerRadiusPx: 12, innerRadiusPx: 10, insetPx: 12, concentricRadiusDeltaPx: 10 }],
        ["concentric-radius", { outerRadiusPx: 16, innerRadiusPx: 8, insetPx: 8, concentricRadiusDeltaPx: 4 }, { isSingleCornerFloating: true }],
      ),
    ).hasReviewItems,
    false,
  );
  assert.equal(
    calibrateSnapshot(
      snapshot(["concentric-radius", { outerRadiusPx: 14, innerRadiusPx: 14, insetPx: 4, concentricRadiusDeltaPx: 4 }]),
    ).dfm.needs_review.length,
    1,
  );
});
test("icon alignment shape-skew guard and layer clipping viewport-root shadow guard", () => {
  assert.equal(
    calibrateSnapshot(
      snapshot(
        ["icon-alignment", { iconOffsetPx: -2.16, m3OffsetPx: -0.96 }, { isShapeSkewDominated: true }],
        ["layer-clipping", { kind: "elevation-shadow", layerClipPx: 28 }, { isViewportRootClip: true }],
      ),
    ).hasReviewItems,
    false,
  );
  assert.equal(
    calibrateSnapshot(
      snapshot(
        ["icon-alignment", { iconOffsetPx: 3.56, m3OffsetPx: 2.44 }, { isShapeSkewDominated: false }],
        ["layer-clipping", { kind: "elevation-shadow", layerClipPx: 40 }, { isViewportRootClip: false }],
      ),
    ).dfm.needs_review.length,
    2,
  );
});
test("surface-seam ignores subtle <=9 RGB surface tints while blocking >=10 RGB seam wedges", () => {
  const clean = calibrateSnapshot(
    snapshot(
      ["surface-seam", { seamRgbDelta: 7, gutterRgbDiff: 7, railUniformityDiff: 0 }],
      ["surface-seam", { seamRgbDelta: 8, gutterRgbDiff: 8, railUniformityDiff: 0 }],
      ["surface-seam", { seamRgbDelta: 9, gutterRgbDiff: 9, railUniformityDiff: 0 }],
    ),
  );
  assert.equal(clean.hasViolations, false);
  assert.equal(clean.hasReviewItems, false);

  const dirty = calibrateSnapshot(
    snapshot(
      ["surface-seam", { seamRgbDelta: 10, gutterRgbDiff: 10, railUniformityDiff: 0 }],
      ["surface-seam", { seamRgbDelta: 14, gutterRgbDiff: 13, railUniformityDiff: 0 }],
    ),
  );
  assert.equal(dirty.drc.violations.length, 2);
});
test("overlay-contrast ignores near-3:1 glass pills, text-text catches 3px heading overlap, and aria-hidden overlays are ignored for intrusion/clipping", () => {
  const clean = calibrateSnapshot(
    snapshot(
      ["overlay-contrast", { contrastRatio: 2.919 }, { isControlOrPill: true }],
      ["intrusion-collision", { clearancePx: 0, asymmetryPx: 44 }, { isAriaHidden: true }],
      ["layer-clipping", { kind: "open-popover", layerClipPx: 14.7 }, { isAriaHidden: true }],
    ),
  );
  assert.equal(clean.hasViolations, false);
  assert.equal(clean.hasReviewItems, false);

  const dirty = calibrateSnapshot(
    snapshot(
      ["overlay-contrast", { contrastRatio: 1.71 }, { isControlOrHeading: true }],
      ["layout-overlap", { kind: "text-text", overlapPx: 3, overlapXPx: 53.36, overlapYPx: 3, overlapYRatio: 0.188 }],
    ),
  );
  assert.equal(dirty.dfm.needs_review.length, 2);
});
test("vertical-clipping allows partially-visible aria-hidden text nodes while keeping fully offscreen aria-hidden slides suppressed", () => {
  const clean = calibrateSnapshot(
    snapshot(["vertical-clipping", { clipPx: 36 }, { isAriaHidden: true, clippedFullLine: true, hasVisibleSiblingLineInClip: false }]),
  );
  assert.equal(clean.hasViolations, false);

  const dirty = calibrateSnapshot(
    snapshot(["vertical-clipping", { clipPx: 20 }, { isAriaHidden: true, clippedFullLine: true, hasVisibleSiblingLineInClip: true }]),
  );
  assert.equal(dirty.drc.violations.length, 1);
  assert.equal(dirty.drc.violations[0].category, "vertical-clipping");
});
test("vertical-clipping escalates >=5.5px CSS line-box overflow to DRC while keeping <=5px micro-clips in DFM", () => {
  const lineBoxClip = calibrateSnapshot(
    snapshot(
      ["vertical-clipping", { clipPx: 2, lineHeightPx: 30, containerHeightPx: 24, scrollHeightPx: 30 }, {}, 0],
      ["micro-clip", { microClipPx: 2, inkTouchesClipEdge: true, lineHeightPx: 30 }, {}, 0],
    ),
  );
  assert.equal(lineBoxClip.drc.violations.length, 1);
  assert.equal(lineBoxClip.drc.violations[0].category, "vertical-clipping");
  assert.equal(lineBoxClip.dfm.needs_review.length, 0);

  const microClip = calibrateSnapshot(
    snapshot(
      ["vertical-clipping", { clipPx: 5, lineHeightPx: 20, containerHeightPx: 17, scrollHeightPx: 22 }, {}, 0],
      ["micro-clip", { microClipPx: 5, inkTouchesClipEdge: true, lineHeightPx: 20 }, {}, 0],
    ),
  );
  assert.equal(microClip.drc.violations.length, 0);
  assert.equal(microClip.dfm.needs_review.length, 1);
  assert.equal(microClip.dfm.needs_review[0].category, "micro-clip");
});
