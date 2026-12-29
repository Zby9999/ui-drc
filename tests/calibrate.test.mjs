import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_POLICY,
  PREVIEW_RULES,
  PROFILES,
  calibrateSnapshot,
  diffCalibration,
  validateWaivers,
} from "../src/calibrate.mjs";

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
const text = (contrastRatio, apcaLc) => [
  "contrast-blend",
  apcaLc === undefined ? { kind: "text", contrastRatio } : { kind: "text", contrastRatio, apcaLc },
];
const ids = (items) => items.map((i) => i.sourceMeasurementId);
test("locked defaults separate geometry-first APCA circuit breaker from opt-in a11y/full contrast audits", () => {
  assert.deepEqual(PROFILES, ["geometry", "a11y", "full"]);
  assert.ok(Object.isFrozen(PROFILES));
  assert.equal(DEFAULT_POLICY.profile, "geometry");
  assert.deepEqual(DEFAULT_POLICY.optical, { ruler: "hybrid", wHostFloor: 0.22, loupeOuterTicks: false });
  assert.equal(DEFAULT_POLICY.drc.cardBorderMinContrast, 1.07);
  assert.equal(DEFAULT_POLICY.drc.textMinContrast, 1.85);
  assert.equal(DEFAULT_POLICY.drc.invisibleTextMaxApcaLc, 10);
  assert.equal(DEFAULT_POLICY.drc.geometryTextMinContrast, undefined);
  assert.deepEqual(DEFAULT_POLICY.dfm, { maxReviewItems: 3, maxLoupeTokens: 300 });
  const input = snapshot(
    card(1.06),
    card(1.07),
    card(1.1),
    card(1.11),
    card(1.01, 1.2),
    text(1.84, 32.1),
    text(1.85, 34.0),
    text(1.321, 15.87), // #e0e0df on #fff (@这张图): visibly legible -> silent in default geometry
    text(1.279, 0), // #2a2a32 on #15151a (case-06): perceptually invisible -> Hard DRC in geometry
    text(1.092, 0), // #f1f5f9 on #fff (white washout): perceptually invisible -> Hard DRC in geometry
    text(1.19, 9.35), // #ebebeb on #fff (|Lc| < 10): Hard DRC in geometry
    text(1.25), // legacy snapshot without apcaLc: MUST stay silent in geometry (no WCAG 1.40 fallback)
    text(1.862, -8.98), // dark-mode subtle watermark passing a11y/full (>= 1.85): MUST stay silent in geometry (profile monotonicity)
  );
  const before = structuredClone(input);
  // Default geometry profile: strips card/track/hierarchy/legible light-gray contrast, keeps ONLY APCA |Lc| < 10 breaker.
  const g = calibrateSnapshot(input);
  assert.equal(g.schemaVersion, 2);
  assert.deepEqual(ids(g.drc.violations), ["b0:m8", "b0:m9", "b0:m10"]);
  assert.match(g.drc.violations[0].summary, /^Text is nearly invisible \(APCA Lc 0, WCAG 1\.279:1\)\.$/);
  assert.deepEqual(ids(g.dfm.needs_review), []);
  assert.deepEqual(input, before);
  assert.equal(JSON.stringify(g), JSON.stringify(calibrateSnapshot(JSON.parse(JSON.stringify(input)))));

  // Setting invisibleTextMaxApcaLc: 0 cleanly disables the contrast breaker in geometry.
  const disabledBreaker = calibrateSnapshot(input, { profile: "geometry", drc: { invisibleTextMaxApcaLc: 0 } });
  assert.deepEqual(ids(disabledBreaker.drc.violations), []);
  assert.deepEqual(ids(disabledBreaker.dfm.needs_review), []);

  // Full profile: keeps complete card/track/text WCAG contrast thresholds (including legacy rows without apcaLc).
  const r = calibrateSnapshot(input, { profile: "full" });
  assert.equal(r.schemaVersion, 2);
  assert.ok(r.hasViolations && r.hasReviewItems);
  assert.deepEqual(ids(r.drc.violations), ["b0:m0", "b0:m5", "b0:m7", "b0:m8", "b0:m9", "b0:m10", "b0:m11"]);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m1", "b0:m2"]);
  assert.ok(r.drc.violations.every((x) => x.summary && x.suggestedFix));

  // A11y profile: enables full contrast rules while silencing geometry-only rules.
  const mixed = snapshot(
    card(1.06),
    text(1.84, 32.1),
    ["contrast-blend", { kind: "text", contrastRatio: 2.7, apcaLc: 42 }, { isControlOrHeading: true }],
    ["overlay-contrast", { contrastRatio: 1.2, apcaLc: 0 }, { isControlOrHeading: true }],
    ["overlay-contrast", { contrastRatio: 2.2, apcaLc: -38 }, { isControlOrPill: true }],
    ["layout-overlap", { kind: "flex-adjacent", overlapPx: 5 }],
    ["sibling-alignment", { siblingDriftPx: 9 }],
  );
  const geomMixed = calibrateSnapshot(mixed, { profile: "geometry" });
  assert.deepEqual(ids(geomMixed.drc.violations), ["b0:m3", "b0:m5"]);
  assert.match(geomMixed.drc.violations[0].summary, /^Overlay text is nearly invisible \(APCA Lc 0, WCAG 1\.2:1\)\.$/);
  assert.deepEqual(ids(geomMixed.dfm.needs_review), ["b0:m6"]);
  const a11yMixed = calibrateSnapshot(mixed, { profile: "a11y" });
  assert.deepEqual(ids(a11yMixed.drc.violations), ["b0:m0", "b0:m1", "b0:m3"]);
  assert.deepEqual(ids(a11yMixed.dfm.needs_review), ["b0:m4", "b0:m2"]);
  assert.throws(() => calibrateSnapshot(input, { profile: "unknown" }), /Invalid profile/);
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
    const r = calibrateSnapshot(snapshot(row), { profile: "full" });
    assert.ok(!r.hasViolations && r.hasReviewItems, row[0]);
    assert.doesNotMatch(r.dfm.needs_review[0].observation, /fix|check|should|ignore|adjust/i);
  }
  const r = calibrateSnapshot(snapshot(drift(4), drift(-10), drift(9), card(1.09), drift(5)), { profile: "full" });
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
  const r = calibrateSnapshot(input, { profile: "full" }, [w]);
  assert.deepEqual(
    r.waived.map((x) => [x.id, x.waiverSource, x.reason]),
    [
      ["waive-1", "dom-attr", "Cropped"],
      ["waive-2", "project-config", "Intentional"],
    ],
  );
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m2", "b0:m3", "b0:m4"]);
  assert.equal(calibrateSnapshot(input, { profile: "full" }, [{ ...w, route: "/other" }]).waived.length, 1);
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
      ["overlay-contrast", { contrastRatio: 2.1 }, { isControlOrHeading: true }],
      ["layout-overlap", { kind: "text-text", overlapPx: 3, overlapXPx: 53.36, overlapYPx: 3, overlapYRatio: 0.188 }],
    ),
    { profile: "full" },
  );
  assert.equal(dirty.drc.violations.length, 1);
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
test("vertical-clipping synchronizes measurements.clipPx with calibrated effClipPx and summary without mutating input", () => {
  const drcInput = snapshot([
    "vertical-clipping",
    { clipPx: 2, lineHeightPx: 30, containerHeightPx: 24, scrollHeightPx: 30 },
  ]);
  const drcBefore = structuredClone(drcInput);
  const drcReport = calibrateSnapshot(drcInput);
  assert.equal(drcReport.drc.violations.length, 1);
  assert.equal(drcReport.drc.violations[0].measurements.clipPx, 6);
  assert.equal(drcReport.drc.violations[0].summary, "Text extends past the vertical clip by 6px.");
  assert.deepEqual(drcInput, drcBefore);

  const dfmInput = snapshot([
    "vertical-clipping",
    { clipPx: 2, lineHeightPx: 28, containerHeightPx: 24, scrollHeightPx: 28 },
  ]);
  const dfmReport = calibrateSnapshot(dfmInput);
  assert.equal(dfmReport.drc.violations.length, 0);
  assert.equal(dfmReport.dfm.needs_review.length, 1);
  assert.equal(dfmReport.dfm.needs_review[0].measurements.clipPx, 4);
  assert.equal(dfmReport.dfm.needs_review[0].delta, "4px");
  assert.equal(dfmReport.dfm.needs_review[0].observation, "Text extends past the vertical clip by 4px.");
});
test("progress track contrast aligns with card borders in full/a11y profile and stays quiet in default geometry profile", () => {
  assert.equal(DEFAULT_POLICY.drc.trackMinContrast, 1.07);
  const track = (contrastRatio) => ["contrast-blend", { kind: "surface", surfaceKind: "track", contrastRatio }];
  const snap = snapshot(track(1.018), track(1.069), track(1.07), track(1.096), track(1.1), track(1.11));
  const geom = calibrateSnapshot(snap);
  assert.equal(geom.hasViolations, false);
  assert.equal(geom.hasReviewItems, false);

  const r = calibrateSnapshot(snap, { profile: "full" });
  assert.deepEqual(ids(r.drc.violations), ["b0:m0", "b0:m1"]);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m2", "b0:m3"]);
  assert.ok(r.dfm.needs_review.every((x) => !/fix|check|should|increase/i.test(x.observation)));

  const subtle = calibrateSnapshot(snapshot(track(1.096)), { profile: "a11y" });
  assert.equal(subtle.hasViolations, false);
  assert.equal(subtle.hasReviewItems, true);
  assert.equal(subtle.dfm.needs_review[0].observation, "Track contrast measures 1.096:1.");

  const overridden = calibrateSnapshot(snapshot(track(1.06)), { profile: "full", drc: { trackMinContrast: 1.05 } });
  assert.equal(overridden.hasViolations, false);
  assert.equal(overridden.hasReviewItems, true);
});
test("preview rule pool gates experimental rules off by default and routes enabled preview rules to DFM without polluting DRC", () => {
  assert.equal(DEFAULT_POLICY.includePreview, false);
  assert.deepEqual(DEFAULT_POLICY.previewRules, []);

  const input = snapshot(
    ["surface-seam", { seamRgbDelta: 14, gutterRgbDiff: 14, railUniformityDiff: 0 }],
    ["vertical-clipping", { clipPx: 8 }, { isPreviewRule: true }],
    ["sibling-alignment", { siblingDriftPx: 9 }, { isPreviewRule: true }],
    ["horizontal-overflow", { kind: "viewport-text", overflowPx: 6 }],
  );

  // Default production mode: preview-flagged rules are gated off; non-preview production rules remain active.
  const prod = calibrateSnapshot(input);
  assert.deepEqual(ids(prod.drc.violations), ["b0:m0", "b0:m3"]);
  assert.deepEqual(ids(prod.dfm.needs_review), []);

  // Explicitly marking a rule in previewRules with includePreview=false suppresses it completely.
  const suppressed = calibrateSnapshot(input, { previewRules: ["surface-seam"], includePreview: false });
  assert.deepEqual(ids(suppressed.drc.violations), ["b0:m3"]);
  assert.deepEqual(ids(suppressed.dfm.needs_review), []);

  // includePreview=true evaluates preview rules into DFM with maturity="preview" and NEVER pollutes drc.violations.
  const previewAll = calibrateSnapshot(input, { includePreview: true, previewRules: ["surface-seam"] });
  assert.deepEqual(ids(previewAll.drc.violations), ["b0:m3"]);
  assert.deepEqual(ids(previewAll.dfm.needs_review), ["b0:m0"]);
  assert.equal(previewAll.dfm.needs_review[0].maturity, "preview");
  assert.equal(previewAll.dfm.needs_review[0].summary, undefined);
  assert.equal(previewAll.dfm.needs_review[0].suggestedFix, undefined);
  assert.equal(previewAll.dfm.needs_review[0].observation, "Corner and rail differ by 14 RGB.");
  assert.equal(previewAll.dfm.needs_review[0].delta, "14 RGB");

  // includePreview=true without previewRules filter enables all preview-flagged rules into DFM (never DRC).
  const previewFlagged = calibrateSnapshot(input, { includePreview: true });
  assert.deepEqual(ids(previewFlagged.drc.violations), ["b0:m0", "b0:m3"]);
  assert.deepEqual(ids(previewFlagged.dfm.needs_review), ["b0:m2", "b0:m1"]);
  assert.ok(previewFlagged.dfm.needs_review.every((r) => r.maturity === "preview" && !r.summary && !r.suggestedFix));
});
test("diffCalibration aligns findings by (category, selector, quantized docBbox) and reports exact track diffs", () => {
  const baseSnap = snapshot(
    ["contrast-blend", { kind: "surface", surfaceKind: "track", contrastRatio: 1.096 }],
    ["vertical-clipping", { clipPx: 8 }],
    ["sibling-alignment", { siblingDriftPx: 9 }],
  );
  const baseReport = calibrateSnapshot(baseSnap, { profile: "full", drc: { trackMinContrast: 1.1 } });
  const candReport = calibrateSnapshot(baseSnap, { profile: "full" });
  const baseCopy = structuredClone(baseReport);
  const candCopy = structuredClone(candReport);

  // Identical reports -> zero diffs
  assert.deepEqual(diffCalibration(baseReport, baseReport), {
    addedDrc: [],
    removedDrc: [],
    addedDfm: [],
    removedDfm: [],
    changedCount: 0,
  });

  // Track 1.096 demoted from DRC to DFM -> 1 removedDrc + 1 addedDfm, changedCount = 2
  const demotion = diffCalibration(baseReport, candReport);
  assert.equal(demotion.addedDrc.length, 0);
  assert.equal(demotion.removedDrc.length, 1);
  assert.equal(demotion.removedDrc[0].sourceMeasurementId, "b0:m0");
  assert.equal(demotion.addedDfm.length, 1);
  assert.equal(demotion.addedDfm[0].sourceMeasurementId, "b0:m0");
  assert.equal(demotion.removedDfm.length, 0);
  assert.equal(demotion.changedCount, 2);
  assert.deepEqual(baseReport, baseCopy);
  assert.deepEqual(candReport, candCopy);

  // Subpixel / 1px docBbox jitter within quantization grid stays unchanged
  const jittered = structuredClone(candReport);
  jittered.drc.violations[0].geometry.docBbox.x += 1.2;
  jittered.drc.violations[0].geometry.docBbox.y += 1.4;
  assert.equal(diffCalibration(candReport, jittered).changedCount, 0);

  // Large docBbox move or selector change counts as removed + added
  const moved = structuredClone(candReport);
  moved.drc.violations[0].geometry.docBbox.y += 40;
  const moveDiff = diffCalibration(candReport, moved);
  assert.equal(moveDiff.removedDrc.length, 1);
  assert.equal(moveDiff.addedDrc.length, 1);
  assert.equal(moveDiff.changedCount, 2);

  const renamed = structuredClone(candReport);
  renamed.dfm.needs_review[0].geometry.selector = "#other-selector";
  const renameDiff = diffCalibration(candReport, renamed);
  assert.equal(renameDiff.removedDfm.length, 1);
  assert.equal(renameDiff.addedDfm.length, 1);
  assert.equal(renameDiff.changedCount, 2);

  // Handles duplicate keys as a multiset and tolerates empty/partial inputs
  const dup = structuredClone(candReport);
  dup.drc.violations.push(structuredClone(dup.drc.violations[0]));
  const dupDiff = diffCalibration(candReport, dup);
  assert.equal(dupDiff.addedDrc.length, 1);
  assert.equal(dupDiff.removedDrc.length, 0);
  assert.equal(dupDiff.changedCount, 1);
  assert.equal(diffCalibration({}, {}).changedCount, 0);
});
test("text-field-surface blocks >=3px interior intrusions in DRC, routes 2-3px grazes to DFM, and respects vertical band and guard rails", () => {
  const tfs = (overlapXPx, overlapYPx = 18, overlapYRatio = 1, flags = {}) => [
    "layout-overlap",
    {
      kind: "text-field-surface",
      overlapPx: Math.round(Math.min(overlapXPx, overlapYPx) * 1000) / 1000,
      overlapXPx,
      overlapYPx,
      overlapYRatio,
    },
    flags,
  ];
  const input = snapshot(
    tfs(7.672, 18, 1), // m0: clear DRC shell intrusion
    tfs(3, 14, 0.78), // m1: exact 3px DRC boundary
    tfs(2.5, 16, 0.89), // m2: 2-3px graze -> DFM
    tfs(2, 16, 0.89), // m3: exact 2px DFM boundary
    tfs(1.9, 16, 0.89), // m4: <2px -> silent
    tfs(6, 5, 0.3), // m5: shallow vertical overlap (<0.45, e.g. top-border label) -> silent
    tfs(6, 16, 0.89, { involvesClippedText: true }), // m6: clipped -> silent
    tfs(6, 16, 0.89, { differentFloatingLayer: true }), // m7: different floating layer -> silent
    tfs(6, 16, 0.89, { occludedByBackdrop: true }), // m8: occluded -> silent
    tfs(6, 16, 0.89, { isAriaHidden: true }), // m9: aria-hidden -> silent
  );
  const r = calibrateSnapshot(input);
  assert.deepEqual(ids(r.drc.violations), ["b0:m0", "b0:m1"]);
  assert.equal(r.drc.violations[0].measurements.overlapPx, 7.672);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m2", "b0:m3"]);
  assert.ok(r.dfm.needs_review.every((x) => !/fix|check|should|ignore|adjust/i.test(x.observation)));
});
test("media-object-balance flags sunken rows in default DFM only, supports preview gating, and silences top-aligned and centered rows", () => {
  assert.equal(PREVIEW_RULES.includes("media-object-balance"), false);
  const mob = (topOffsetPx, centerOffsetPx, bottomOverhangPx, peerCenterDriftPx = 0, flags = {}) => [
    "media-object-balance",
    {
      kind: "media-object-balance",
      topOffsetPx,
      centerOffsetPx,
      bottomOverhangPx,
      peerCenterDriftPx,
      thumbHeightPx: 48,
      bodyVisHeightPx: Math.round((48 + bottomOverhangPx - topOffsetPx) * 1000) / 1000,
    },
    {
      isTopAligned: Math.abs(topOffsetPx) <= 4,
      hasPeerRows: Math.abs(peerCenterDriftPx) > 0,
      peersCentered: Math.abs(peerCenterDriftPx) > 0,
      hasProgressBar: bottomOverhangPx >= 2,
      ...flags,
    },
  ];

  const input = snapshot(
    mob(8.5, 6.25, 4, 4.75), // m0: sunken upload row with overhang + peer drift -> DFM
    mob(8, 1.5, -5, 0, { hasPeerRows: true, peersCentered: true, hasProgressBar: false }), // m1: clean centered sibling row -> silent
    mob(1.5, 36, 70.5, 0, { isTopAligned: true, hasPeerRows: false, hasProgressBar: false }), // m2: clean top-aligned tall card -> silent
    mob(8.5, 6.25, 4, 0, { hasPeerRows: false, peersCentered: false, hasProgressBar: true }), // m3: standalone sunken row with overhang -> DFM
    mob(10, 5.5, 1, 4.5, { hasPeerRows: true, peersCentered: true, hasProgressBar: false }), // m4: peer-drift sunken row without overhang -> DFM
    mob(14, 7, 0, 0, { hasPeerRows: false, peersCentered: false, hasProgressBar: false }), // m5: bottom-aligned short content inside thumb, no peers -> silent
    mob(8.5, 6.25, 4, 4.75, { occludedByOpaqueOverlay: true }), // m6: occluded -> silent
  );

  // Graduated default mode: routes sunken rows strictly to DFM (never DRC), neutral observation
  const prod = calibrateSnapshot(input);
  assert.equal(prod.hasViolations, false);
  assert.equal(prod.drc.violations.length, 0);
  assert.equal(prod.dfm.needs_review.length, 2); // category diversity cap of 2 in top-3 DFM
  assert.deepEqual(ids(prod.dfm.needs_review), ["b0:m0", "b0:m3"]);
  assert.ok(
    prod.dfm.needs_review.every(
      (x) =>
        x.category === "media-object-balance" &&
        !x.summary &&
        !x.suggestedFix &&
        !/fix|check|should|ignore|adjust|align/i.test(x.observation),
    ),
  );

  // Explicit preview gating can still suppress or tag preview maturity
  const suppressed = calibrateSnapshot(input, { previewRules: ["media-object-balance"], includePreview: false });
  assert.equal(suppressed.hasReviewItems, false);
  const previewTagged = calibrateSnapshot(input, { previewRules: ["media-object-balance"], includePreview: true });
  assert.equal(previewTagged.hasViolations, false);
  assert.ok(previewTagged.dfm.needs_review.every((x) => x.maturity === "preview"));

  // Standalone check on m4 (peer drift without overhang)
  const peerOnly = calibrateSnapshot(
    snapshot(mob(10, 5.5, 1, 4.5, { hasPeerRows: true, peersCentered: true, hasProgressBar: false })),
  );
  assert.equal(peerOnly.hasViolations, false);
  assert.deepEqual(ids(peerOnly.dfm.needs_review), ["b0:m0"]);
});
test("scroll-above-top history, scrollable viewport-root modals, masked carousels, and viewport-bottom fold cuts stay quiet while real clips stay caught", () => {
  const snap = {
    schemaVersion: 1,
    meta: { url: "https://example.test/app", viewport: { width: 1280, height: 800 } },
    measurements: [
      // m0: scrolled completely above viewport top (y = -49) inside scroll history -> silent
      {
        measurementId: "b0:m0",
        category: "vertical-clipping",
        metrics: { clipPx: 110, topClipPx: 110, bottomClipPx: -818, lineHeightPx: 22, containerHeightPx: 726, scrollHeightPx: 726 },
        flags: { clippedFullLine: true },
        geometry: { bandIndex: 0, selector: "#hist", captureBox: { x: 1000, y: -49, width: 200, height: 18 }, parentCaptureBox: { x: 960, y: 61, width: 320, height: 726 }, viewportBbox: { x: 1000, y: -49, width: 200, height: 18 }, docBbox: { x: 1000, y: -49, width: 200, height: 18 } },
      },
      // m1: half-cut visible top-edge text (y = 50 >= 0) -> STILL DRC
      {
        measurementId: "b0:m1",
        category: "vertical-clipping",
        metrics: { clipPx: 11, topClipPx: 11, bottomClipPx: -719, lineHeightPx: 20, containerHeightPx: 726, scrollHeightPx: 726 },
        flags: { clippedFullLine: false },
        geometry: { bandIndex: 0, selector: "#half-cut", captureBox: { x: 967, y: 50, width: 90, height: 18 }, parentCaptureBox: { x: 960, y: 61, width: 320, height: 726 }, viewportBbox: { x: 967, y: 50, width: 90, height: 18 }, docBbox: { x: 967, y: 50, width: 90, height: 18 } },
      },
      // m2: tall scrollable modal section extending past viewport root -> silent
      {
        measurementId: "b0:m2",
        category: "layer-clipping",
        metrics: { kind: "open-popover", edge: "bottom", layerClipPx: 2200, spreadAndBlurPx: 24 },
        flags: { isViewportRootClip: true, involvesFixedAncestor: true },
        geometry: { bandIndex: 0, selector: "#pricing-modal", captureBox: { x: 24, y: 24, width: 1200, height: 2900 }, parentCaptureBox: { x: 0, y: 0, width: 1280, height: 800 }, viewportBbox: { x: 24, y: 24, width: 1200, height: 2900 }, docBbox: { x: 24, y: 24, width: 1200, height: 2900 } },
      },
      // m3: genuine clipped floating panel -> STILL DRC
      {
        measurementId: "b0:m3",
        category: "layer-clipping",
        metrics: { kind: "open-popover", edge: "bottom", layerClipPx: 132, spreadAndBlurPx: 24 },
        flags: { isViewportRootClip: false, involvesFixedAncestor: false },
        geometry: { bandIndex: 0, selector: "#gen-panel", captureBox: { x: 400, y: 696, width: 480, height: 206 }, parentCaptureBox: { x: 0, y: 0, width: 1280, height: 800 }, viewportBbox: { x: 400, y: 696, width: 480, height: 206 }, docBbox: { x: 400, y: 696, width: 480, height: 206 } },
      },
      // m4: viewport-bottom fold micro-clip (y + h > 800) -> silent
      {
        measurementId: "b0:m4",
        category: "micro-clip",
        metrics: { microClipPx: 4.74, inkTouchesClipEdge: true, lineHeightPx: 19.2 },
        flags: {},
        geometry: { bandIndex: 0, selector: "#fold-text", captureBox: { x: 124, y: 788.24, width: 42, height: 16.5 }, parentCaptureBox: { x: 0, y: 0, width: 1280, height: 800 }, viewportBbox: { x: 124, y: 788.24, width: 42, height: 16.5 }, docBbox: { x: 124, y: 788.24, width: 42, height: 16.5 } },
      },
      // m5: viewport-bottom cut card icon-alignment (y + h = 898 > 800) -> silent
      {
        measurementId: "b0:m5",
        category: "icon-alignment",
        metrics: { iconOffsetPx: 12.6, iconHeightPx: 9.5, labelHeightPx: 11, m1OffsetPx: 11.25, m2OffsetPx: 12.3, m3OffsetPx: 11.9 },
        flags: {},
        geometry: { bandIndex: 0, selector: "#fold-card", captureBox: { x: 494, y: 774, width: 348, height: 124 }, parentCaptureBox: null, viewportBbox: { x: 494, y: 774, width: 348, height: 124 }, docBbox: { x: 494, y: 774, width: 348, height: 124 } },
      },
      // m6: masked fade carousel horizontal overflow -> silent
      {
        measurementId: "b0:m6",
        category: "horizontal-overflow",
        metrics: { kind: "viewport-block", edge: "right", overflowPx: 136 },
        flags: { insideMaskedFade: true },
        geometry: { bandIndex: 0, selector: "#carousel-card", captureBox: { x: 1074, y: 620, width: 342, height: 162 }, parentCaptureBox: null, viewportBbox: { x: 1074, y: 620, width: 342, height: 162 }, docBbox: { x: 1074, y: 620, width: 342, height: 162 } },
      },
    ],
  };
  const r = calibrateSnapshot(snap);
  assert.deepEqual(ids(r.drc.violations), ["b0:m1", "b0:m3"]);
  assert.deepEqual(ids(r.dfm.needs_review), []);
});
test("optical centering, superscript icon-alignment, tall card grids, top-cap ribbons, and decorative corner-inset stay quiet while real defects stay caught", () => {
  const makeOpt = (controlKind, m1, m2, m3, pad, flags = {}) => [
    "optical-centering",
    {
      opticalRulers: {
        controlKind,
        m1: { vDeltaPx: m1[0], hDeltaPx: m1[1] },
        m2: { vOffsetPx: m2[0], hOffsetPx: m2[1] },
        m3: { vDeltaPx: m3[0], hDeltaPx: m3[1] },
      },
      padTopPx: pad[0],
      padRightPx: pad[1],
      padBottomPx: pad[2],
      padLeftPx: pad[3],
    },
    flags,
  ];
  const snap = snapshot(
    // m0: symmetric-padding icon-text trailing chevron (m1.h=-1.5, m3.h=-10.5) -> silent
    makeOpt("icon-text", [0.4, 0.5], [2.4, -7.9], [1.6, -10.5], [14, 24, 14, 24], {
      isHorizontallyCentered: true,
      isVerticallyCentered: true,
    }),
    // m1: asymmetric-padding icon-text (padL=20, padR=12, m1.h=8) -> STILL DFM
    makeOpt("icon-text", [0, 8], [0, 8], [0, 7.5], [10, 12, 10, 20], {
      isHorizontallyCentered: true,
      isVerticallyCentered: true,
    }),
    // m2: underline tab (padTop=0, padLeft=0, padRight=0, padBottom=8, v=-8.2) -> silent
    makeOpt("text-only", [-8, 0.7], [-8.2, -3.7], [-8.2, -1.4], [0, 0, 8, 0], {
      isHorizontallyCentered: true,
      isVerticallyCentered: true,
    }),
    // m3: asymmetric single-icon centroid skew (m1 within 3.5px, m2 skewed -9.1px) -> silent
    makeOpt("single-icon", [-3.5, 2], [-9.1, 7.2], [-7, 5.3], [0, 0, 0, 0], {
      isHorizontallyCentered: true,
      isVerticallyCentered: true,
    }),
    // m4: superscript degree glyph icon-alignment (labelHeight=3.5, iconHeight=8) -> silent
    ["icon-alignment", { iconOffsetPx: 5.1, iconHeightPx: 8, labelHeightPx: 3.5, m1OffsetPx: 3.75, m2OffsetPx: 5.12, m3OffsetPx: 4.11 }],
    // m5: top-anchored negative-top pricing ribbon (-32px clearance) -> silent
    ["intrusion-collision", { edge: "top", clearancePx: -32, oppositeGapPx: 1089, asymmetryPx: 1121, elementHeightPx: 52 }, { escapedHost: true }],
    // m6: aria-hidden cover illustration corner-inset -> silent
    ["corner-inset", { anchorCorner: "top-right", cornerInsetDeltaPx: -10.8 }, { isAriaHidden: true }],
  );
  // m7: tall multi-line project card grid mislabeled as toolbar-row -> silent
  snap.measurements.push({
    measurementId: "b0:m7",
    category: "sibling-alignment",
    metrics: { groupKind: "toolbar-row", siblingDriftPx: -8.5, peerCount: 3 },
    flags: { equalHeightPeerCards: false },
    geometry: {
      bandIndex: 0,
      selector: "#tall-card",
      captureBox: { x: 106, y: 258, width: 268, height: 177.75 },
      parentCaptureBox: { x: 106, y: 258, width: 1126, height: 194.75 },
      viewportBbox: { x: 106, y: 258, width: 268, height: 177.75 },
      docBbox: { x: 106, y: 258, width: 268, height: 177.75 },
    },
  });
  const r = calibrateSnapshot(snap);
  assert.deepEqual(ids(r.drc.violations), []);
  assert.deepEqual(ids(r.dfm.needs_review), ["b0:m1"]);
});
test("top-level suppressAriaHidden guard unifies decorative suppression across all rules while preserving vertical-clipping with visible sibling lines", () => {
  assert.equal(DEFAULT_POLICY.guards.suppressAriaHidden, true);
  const input = snapshot(
    ["horizontal-overflow", { kind: "non-ellipsis-clip", overflowPx: 24, containerWidthPx: 1280 }, { isAriaHidden: true }],
    ["layout-overlap", { kind: "text-control", overlapPx: 8, overlapYRatio: 0.9 }, { isAriaHidden: true }],
    ["icon-alignment", { iconOffsetPx: 4, iconHeightPx: 16, m1OffsetPx: 4, m2OffsetPx: 4, m3OffsetPx: 4 }, { isAriaHidden: true }],
    ["sibling-alignment", { siblingDriftPx: 10 }, { isAriaHidden: true }],
    ["concentric-radius", { outerRadiusPx: 14, innerRadiusPx: 14, insetPx: 4, concentricRadiusDeltaPx: 4 }, { isAriaHidden: true }],
    ["surface-seam", { seamRgbDelta: 24, gutterRgbDiff: 24, railUniformityDiff: 0 }, { isAriaHidden: true }],
    ["contrast-blend", { kind: "text", contrastRatio: 1.1, apcaLc: 0 }, { isAriaHidden: true }],
    ["vertical-clipping", { clipPx: 20 }, { isAriaHidden: true, clippedFullLine: true, hasVisibleSiblingLineInClip: false }],
    ["vertical-clipping", { clipPx: 20 }, { isAriaHidden: true, clippedFullLine: true, hasVisibleSiblingLineInClip: true }],
  );
  const r = calibrateSnapshot(input);
  assert.deepEqual(ids(r.drc.violations), ["b0:m8"]);
  assert.deepEqual(ids(r.dfm.needs_review), []);

  // Opting out via guards.suppressAriaHidden: false re-enables aria-hidden findings
  const optOut = calibrateSnapshot(input, { guards: { suppressAriaHidden: false } });
  assert.ok(ids(optOut.drc.violations).includes("b0:m0"), JSON.stringify(ids(optOut.drc.violations)));
  assert.ok(ids(optOut.drc.violations).includes("b0:m6"), JSON.stringify(ids(optOut.drc.violations)));
});
test("v1.2 geometry physics pack: symmetric switch thumb, text-control graze, layer-clipping bounds, text-only m1, tall micro-clip, and tiny caret", () => {
  // 1. intrusion-collision: symmetric centered compact 14x14 thumb (2px/2px) -> 0 DRC; asymmetric / <=0px / large -> STILL DRC
  const thumbClean = calibrateSnapshot(
    snapshot([
      "intrusion-collision",
      { edge: "top", clearancePx: 2, oppositeGapPx: 2, asymmetryPx: 0, elementWidthPx: 14, elementHeightPx: 14 },
    ]),
  );
  assert.deepEqual(ids(thumbClean.drc.violations), []);
  assert.deepEqual(ids(thumbClean.dfm.needs_review), []);

  const thumbDirty = calibrateSnapshot(
    snapshot(
      ["intrusion-collision", { edge: "top", clearancePx: 0, oppositeGapPx: 0, asymmetryPx: 0, elementWidthPx: 14, elementHeightPx: 14 }],
      ["intrusion-collision", { edge: "top", clearancePx: 2, oppositeGapPx: 2, asymmetryPx: 0, elementWidthPx: 32, elementHeightPx: 32 }],
      ["intrusion-collision", { edge: "top", clearancePx: 1, oppositeGapPx: 6, asymmetryPx: 5, elementWidthPx: 14, elementHeightPx: 14 }],
    ),
  );
  assert.deepEqual(ids(thumbDirty.drc.violations), ["b0:m0", "b0:m1", "b0:m2"]);

  // 2. layout-overlap (text-control): 0.032 vertical graze -> 0 DRC; 0.85 real overlap -> STILL DRC
  const tcReport = calibrateSnapshot(
    snapshot(
      ["layout-overlap", { kind: "text-control", overlapPx: 2, overlapXPx: 235.8, overlapYPx: 2, overlapYRatio: 0.032 }],
      ["layout-overlap", { kind: "text-control", overlapPx: 12, overlapXPx: 40, overlapYPx: 12, overlapYRatio: 0.85 }],
    ),
  );
  assert.deepEqual(ids(tcReport.drc.violations), ["b0:m1"]);

  // 3. layer-clipping (non-open-popover):
  //   - focus-ring with isViewportRootClip -> 0 DFM
  //   - focus-ring with layerClipPx > spreadAndBlurPx + 2 (element box cropped, e.g. 935px vs 1px ring) -> 0 DFM
  //   - elevation-shadow < 6px or < 60% of spreadAndBlurPx -> 0 DFM
  //   - elevation-shadow flush-width lateral (left/right, gapL<=2, gapR<=2, gapB>=spread) -> 0 DFM
  //   - genuine focus-ring (5px vs 5px) & genuine bottom elevation-shadow (28px vs 28px) -> STILL DFM
  const lcSnap = {
    schemaVersion: 1,
    meta: { url: "https://example.test/lc", viewport: { width: 1280, height: 800 } },
    measurements: [
      {
        measurementId: "b0:m0",
        category: "layer-clipping",
        metrics: { kind: "focus-ring", edge: "right", layerClipPx: 2, spreadAndBlurPx: 2 },
        flags: { isViewportRootClip: true },
        geometry: { bandIndex: 0, selector: "#vp-ring", captureBox: { x: 100, y: 100, width: 100, height: 40 }, parentCaptureBox: { x: 0, y: 0, width: 1280, height: 800 }, viewportBbox: { x: 100, y: 100, width: 100, height: 40 }, docBbox: { x: 100, y: 100, width: 100, height: 40 } },
      },
      {
        measurementId: "b0:m1",
        category: "layer-clipping",
        metrics: { kind: "focus-ring", edge: "right", layerClipPx: 935.6, spreadAndBlurPx: 1 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#offclip-img", captureBox: { x: 800, y: 200, width: 400, height: 300 }, parentCaptureBox: { x: 0, y: 200, width: 600, height: 300 }, viewportBbox: { x: 800, y: 200, width: 400, height: 300 }, docBbox: { x: 800, y: 200, width: 400, height: 300 } },
      },
      {
        measurementId: "b0:m2",
        category: "layer-clipping",
        metrics: { kind: "elevation-shadow", edge: "left", layerClipPx: 3, spreadAndBlurPx: 3 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#tiny-shadow", captureBox: { x: 40, y: 40, width: 200, height: 40 }, parentCaptureBox: { x: 40, y: 20, width: 200, height: 400 }, viewportBbox: { x: 40, y: 40, width: 200, height: 40 }, docBbox: { x: 40, y: 40, width: 200, height: 40 } },
      },
      {
        measurementId: "b0:m3",
        category: "layer-clipping",
        metrics: { kind: "elevation-shadow", edge: "right", layerClipPx: 8, spreadAndBlurPx: 26 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#tail-shadow", captureBox: { x: 18, y: 120, width: 287, height: 184 }, parentCaptureBox: { x: 0, y: 100, width: 323, height: 500 }, viewportBbox: { x: 18, y: 120, width: 287, height: 184 }, docBbox: { x: 18, y: 120, width: 287, height: 184 } },
      },
      {
        measurementId: "b0:m4",
        category: "layer-clipping",
        metrics: { kind: "elevation-shadow", edge: "left", layerClipPx: 23, spreadAndBlurPx: 24 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#flush-pricing-head", captureBox: { x: 201, y: 41, width: 353, height: 334 }, parentCaptureBox: { x: 200, y: 40, width: 355, height: 1111 }, viewportBbox: { x: 201, y: 41, width: 353, height: 334 }, docBbox: { x: 201, y: 41, width: 353, height: 334 } },
      },
      {
        measurementId: "b0:m5",
        category: "layer-clipping",
        metrics: { kind: "focus-ring", edge: "bottom", layerClipPx: 5, spreadAndBlurPx: 5 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#real-ring", captureBox: { x: 10, y: 500, width: 100, height: 40 }, parentCaptureBox: { x: 0, y: 480, width: 120, height: 60 }, viewportBbox: { x: 10, y: 500, width: 100, height: 40 }, docBbox: { x: 10, y: 500, width: 100, height: 40 } },
      },
      {
        measurementId: "b0:m6",
        category: "layer-clipping",
        metrics: { kind: "elevation-shadow", edge: "bottom", layerClipPx: 28, spreadAndBlurPx: 40 },
        flags: { isViewportRootClip: false },
        geometry: { bandIndex: 0, selector: "#real-shadow", captureBox: { x: 600, y: 500, width: 280, height: 120 }, parentCaptureBox: { x: 590, y: 500, width: 300, height: 132 }, viewportBbox: { x: 600, y: 500, width: 280, height: 120 }, docBbox: { x: 600, y: 500, width: 280, height: 120 } },
      },
    ],
  };
  const lcReport = calibrateSnapshot(lcSnap);
  assert.deepEqual(ids(lcReport.drc.violations), []);
  assert.deepEqual(ids(lcReport.dfm.needs_review).sort(), ["b0:m5", "b0:m6"]);

  // 4. optical-centering (text-only): !padHAsym && |m1.hDeltaPx| < 2.5 zeros m3.hDeltaPx, keeping vertical & asymmetric intact
  const optSnap = snapshot(
    [
      "optical-centering",
      {
        opticalRulers: {
          controlKind: "text-only",
          m1: { vDeltaPx: 0.2, hDeltaPx: 0.328 },
          m2: { vOffsetPx: 0.2, hOffsetPx: -4.2 },
          m3: { vDeltaPx: 0.2, hDeltaPx: -4.994 },
        },
        padTopPx: 10,
        padRightPx: 20,
        padBottomPx: 10,
        padLeftPx: 20,
      },
      { isHorizontallyCentered: true, isVerticallyCentered: true },
    ],
    [
      "optical-centering",
      {
        opticalRulers: {
          controlKind: "text-only",
          m1: { vDeltaPx: -5.5, hDeltaPx: 0.3 },
          m2: { vOffsetPx: -5.5, hOffsetPx: -4.2 },
          m3: { vDeltaPx: -5.5, hDeltaPx: -4.9 },
        },
        padTopPx: 10,
        padRightPx: 20,
        padBottomPx: 10,
        padLeftPx: 20,
      },
      { isHorizontallyCentered: true, isVerticallyCentered: true },
    ],
    [
      "optical-centering",
      {
        opticalRulers: {
          controlKind: "text-only",
          m1: { vDeltaPx: 0, hDeltaPx: 5.8 },
          m2: { vOffsetPx: 0, hOffsetPx: 5.8 },
          m3: { vDeltaPx: 0, hDeltaPx: 5.8 },
        },
        padTopPx: 10,
        padRightPx: 14,
        padBottomPx: 10,
        padLeftPx: 22,
      },
      { isHorizontallyCentered: true, isVerticallyCentered: true },
    ],
  );
  const optReport = calibrateSnapshot(optSnap);
  assert.deepEqual(ids(optReport.dfm.needs_review).sort(), ["b0:m1", "b0:m2"]);

  // 5. micro-clip: !inkTouchesClipEdge && parentH > lineHeightPx + 0.5 -> 0 DFM; parentH <= lineHeightPx -> STILL DFM
  const mcSnap = {
    schemaVersion: 1,
    meta: { url: "https://example.test/mc", viewport: { width: 1280, height: 800 } },
    measurements: [
      {
        measurementId: "b0:m0",
        category: "micro-clip",
        metrics: { microClipPx: 2, inkTouchesClipEdge: false, lineHeightPx: 14 },
        flags: {},
        geometry: { bandIndex: 0, selector: "#tall-no-ink", captureBox: { x: 10, y: 10, width: 80, height: 17 }, parentCaptureBox: { x: 10, y: 10, width: 80, height: 15 }, viewportBbox: { x: 10, y: 10, width: 80, height: 17 }, docBbox: { x: 10, y: 10, width: 80, height: 17 } },
      },
      {
        measurementId: "b0:m1",
        category: "micro-clip",
        metrics: { microClipPx: 1, inkTouchesClipEdge: false, lineHeightPx: 16 },
        flags: {},
        geometry: { bandIndex: 0, selector: "#tight-no-ink", captureBox: { x: 10, y: 80, width: 80, height: 17 }, parentCaptureBox: { x: 10, y: 80, width: 80, height: 16 }, viewportBbox: { x: 10, y: 80, width: 80, height: 17 }, docBbox: { x: 10, y: 80, width: 80, height: 17 } },
      },
      {
        measurementId: "b0:m2",
        category: "micro-clip",
        metrics: { microClipPx: 2, inkTouchesClipEdge: true, lineHeightPx: 14 },
        flags: {},
        geometry: { bandIndex: 0, selector: "#tall-with-ink", captureBox: { x: 10, y: 150, width: 80, height: 17 }, parentCaptureBox: { x: 10, y: 150, width: 80, height: 15 }, viewportBbox: { x: 10, y: 150, width: 80, height: 17 }, docBbox: { x: 10, y: 150, width: 80, height: 17 } },
      },
    ],
  };
  const mcReport = calibrateSnapshot(mcSnap);
  assert.deepEqual(ids(mcReport.dfm.needs_review).sort(), ["b0:m1", "b0:m2"]);

  // 6. icon-alignment: 4px dropdown caret with |iconOffsetPx| < 2.8 -> 0 DFM; >= 2.8 or normal 14px icon -> STILL DFM
  const iaReport = calibrateSnapshot(
    snapshot(
      ["icon-alignment", { iconOffsetPx: -2.23, iconHeightPx: 4, labelHeightPx: 11, m1OffsetPx: -2, m2OffsetPx: -2.1, m3OffsetPx: -1.9 }],
      ["icon-alignment", { iconOffsetPx: 3.4, iconHeightPx: 4, labelHeightPx: 11, m1OffsetPx: 3.2, m2OffsetPx: 3.4, m3OffsetPx: 3.1 }],
      ["icon-alignment", { iconOffsetPx: -2.4, iconHeightPx: 14, labelHeightPx: 12, m1OffsetPx: -2.4, m2OffsetPx: -2.4, m3OffsetPx: -2.4 }],
    ),
  );
  assert.deepEqual(ids(iaReport.dfm.needs_review).sort(), ["b0:m1", "b0:m2"]);
});
