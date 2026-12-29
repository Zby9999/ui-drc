import { overlapRatio } from "./geometry.mjs";
export const PREVIEW_RULES = Object.freeze([]);
export const PROFILES = Object.freeze(["geometry", "a11y", "full"]);
export const DEFAULT_POLICY = Object.freeze({
  profile: "geometry",
  optical: Object.freeze({ ruler: "hybrid", wHostFloor: 0.22, loupeOuterTicks: false }),
  drc: Object.freeze({
    cardBorderMinContrast: 1.07,
    trackMinContrast: 1.07,
    textMinContrast: 1.85,
    invisibleTextMaxApcaLc: 10,
  }),
  dfm: Object.freeze({ maxReviewItems: 3, maxLoupeTokens: 300 }),
  guards: Object.freeze({
    suppressOccludedByBackdrop: true,
    suppressOccludedByOpaqueOverlay: true,
    suppressDifferentFloatingLayer: true,
    suppressAvatarStackBoxOnly: true,
    suppressBottomDockedMediaBar: true,
    suppressDecorativeIndexNumeral: true,
    suppressDecorativeCroppedHero: true,
    suppressCornerIntrusion: true,
    suppressScrollableOverflowX: true,
    suppressSplitButtonHorizontal: true,
    suppressLeftSquareAnchor: true,
    suppressAriaHidden: true,
    maxRailUniformityDiff: 6,
  }),
  previewRules: Object.freeze([]),
  includePreview: false,
});

function classifyContrast(row, p) {
  const { category, metrics: m, flags: f } = row;
  if (f.isDisabled || f.hasShadow) return;
  const review = (label, value, score, unit = "px") => ({
    observation: label + " " + value + unit + ".",
    delta: value + unit,
    score,
  });
  const block = (label, value, suggestedFix, unit = "px") => ({
    summary: label + " " + value + unit + ".",
    suggestedFix,
  });
  if (p.profile === "geometry") {
    const isText = category === "overlay-contrast" || m.kind === "text";
    if (!isText || !(p.drc.invisibleTextMaxApcaLc > 0)) return;
    if (typeof m.apcaLc !== "number" || !Number.isFinite(m.apcaLc)) return;
    if (Math.abs(m.apcaLc) < p.drc.invisibleTextMaxApcaLc && m.contrastRatio < p.drc.textMinContrast) {
      return {
        summary:
          (category === "overlay-contrast"
            ? "Overlay text is nearly invisible (APCA Lc "
            : "Text is nearly invisible (APCA Lc ") +
          m.apcaLc +
          ", WCAG " +
          m.contrastRatio +
          ":1).",
        suggestedFix: "Increase foreground contrast against the background.",
      };
    }
    return;
  }
  if (category === "overlay-contrast") {
    if (m.contrastRatio < p.drc.textMinContrast)
      return block(
        "Overlay text contrast measures",
        m.contrastRatio,
        "Increase foreground contrast against the background.",
        ":1",
      );
    if (m.contrastRatio <= 2.5 && (f.isControlOrPill || f.isControlOrHeading))
      return review("Overlay text contrast measures", m.contrastRatio, 3 / m.contrastRatio, ":1");
    return;
  }
  const r = m.contrastRatio;
  if (m.kind === "text") {
    if (r < p.drc.textMinContrast)
      return block(
        "Text contrast measures",
        r,
        "Increase foreground contrast against the background.",
        ":1",
      );
    if (f.isControlOrHeading && r <= 3) return review("Text contrast measures", r, 3 / r, ":1");
  } else if (m.surfaceKind === "track") {
    if (r < p.drc.trackMinContrast)
      return block(
        "Track contrast measures",
        r,
        "Increase contrast between the track and its surround.",
        ":1",
      );
    if (r <= 1.1) return review("Track contrast measures", r, 1.1 / r, ":1");
  } else if (m.surfaceKind === "card" && m.labelMaxContrastRatio >= 3) {
    if (r < p.drc.cardBorderMinContrast)
      return block(
        "Card boundary contrast measures",
        r,
        "Increase border contrast against the surrounding surface.",
        ":1",
      );
    if (r <= 1.1) return review("Card boundary contrast measures", r, 1.1 / r, ":1");
  }
}

function classify(row, p, ctx = {}) {
  const { category, metrics: m, flags: f, geometry: geom } = row;
  const { viewportH = 0, isViewportScan = true } = ctx;
  const review = (label, value, score, unit = "px") => ({
    observation: label + " " + value + unit + ".",
    delta: value + unit,
    score,
  });
  const block = (label, value, suggestedFix, unit = "px") => ({
    summary: label + " " + value + unit + ".",
    suggestedFix,
  });
  const g = p.guards;
  if (
    (g.suppressOccludedByBackdrop && f.occludedByBackdrop) ||
    (g.suppressOccludedByOpaqueOverlay && f.occludedByOpaqueOverlay) ||
    (g.suppressDifferentFloatingLayer && f.differentFloatingLayer) ||
    (g.suppressAvatarStackBoxOnly && f.avatarStackBoxOnly) ||
    (g.suppressBottomDockedMediaBar && f.mediaScrubberBar) ||
    (g.suppressDecorativeIndexNumeral && f.decorativeIndexNumeral) ||
    (g.suppressDecorativeCroppedHero && f.decorativeCroppedHero) ||
    (g.suppressAriaHidden && f.isAriaHidden && !(category === "vertical-clipping" && f.hasVisibleSiblingLineInClip))
  )
    return;
  const offset = (label, value, min = 3.5) => {
    if (Math.abs(value) >= min) return review(label, value, Math.abs(value) / min);
  };
  const isContrastRule = category === "contrast-blend" || category === "overlay-contrast";
  if (isContrastRule) return classifyContrast(row, p);
  if (p.profile === "a11y") return;
  switch (category) {
    case "optical-centering": {
      const rulers = m.opticalRulers;
      const key =
        p.optical.ruler === "hybrid" ? (rulers.controlKind === "single-icon" ? "m2" : "m3") : p.optical.ruler;
      const r = rulers[key];
      const rawY = r.vDeltaPx ?? r.vOffsetPx;
      const y = f.isVerticallyCentered === false ? 0 : rawY;
      if (
        f.isUnderlineTab ||
        (m.padTopPx === 0 && m.padLeftPx === 0 && m.padRightPx === 0 && (m.padBottomPx ?? 0) >= 4 && y < 0)
      )
        return;
      if (p.optical.ruler === "hybrid" && rulers.controlKind === "single-icon") {
        const m1 = rulers.m1;
        if (
          m1 &&
          Math.abs(m1.vDeltaPx) <= 3.5 &&
          Math.abs(m1.hDeltaPx) <= 3.5 &&
          Math.abs((r.vOffsetPx ?? r.vDeltaPx) - m1.vDeltaPx) >= 4 &&
          Math.abs((r.hOffsetPx ?? r.hDeltaPx) - m1.hDeltaPx) >= 4
        )
          return;
      }
      const padHAsym = Math.abs((m.padLeftPx ?? 0) - (m.padRightPx ?? 0)) >= 2;
      const padVAsym = Math.abs((m.padTopPx ?? 0) - (m.padBottomPx ?? 0)) >= 2;
      const anchored =
        f.isHorizontallyCentered === false ||
        (g.suppressLeftSquareAnchor && f.isLeftSquareAnchoredRow) ||
        (g.suppressSplitButtonHorizontal && f.isSplitButtonHalf) ||
        (f.hasInlineShortcutChild && !padHAsym);
      const rawX = anchored ? 0 : (r.hDeltaPx ?? r.hOffsetPx);
      const outerHDelta = rulers.m1?.hDeltaPx;
      const x =
        p.optical.ruler === "hybrid" &&
        !padHAsym &&
        outerHDelta != null &&
        ((rulers.controlKind === "icon-text" && Math.abs(outerHDelta) < 4) ||
          (rulers.controlKind === "text-only" && Math.abs(outerHDelta) < 2.5))
          ? 0
          : rawX;
      const xMin =
        p.optical.ruler === "hybrid" && rulers.controlKind === "icon-text" && !padHAsym ? 6 : 4;
      const yMin =
        p.optical.ruler === "hybrid" &&
        rulers.controlKind === "text-only" &&
        f.hasDescender &&
        y > 0 &&
        !padVAsym
          ? 5.2
          : p.optical.ruler === "hybrid" &&
              rulers.controlKind === "single-icon" &&
              rulers.m1?.vDeltaPx != null &&
              Math.abs(rulers.m1.vDeltaPx) <= 1
            ? 4.8
            : 4;
      return Math.abs(x) > Math.abs(y)
        ? offset("Horizontal ink margin difference measures", x, xMin)
        : offset("Vertical ink margin difference measures", y, yMin);
    }
    case "icon-alignment":
      if (
        (p.optical.ruler === "hybrid" && f.isShapeSkewDominated) ||
        f.isSuperscriptUnitGlyph ||
        (m.labelHeightPx != null && m.labelHeightPx <= 5 && (m.iconHeightPx ?? 0) >= m.labelHeightPx * 1.8) ||
        (m.iconHeightPx != null && m.iconHeightPx <= 5 && Math.abs(m.iconOffsetPx ?? Infinity) < 2.8) ||
        f.clippedByViewportBottom ||
        (isViewportScan &&
          viewportH > 0 &&
          geom?.viewportBbox &&
          geom.viewportBbox.y + geom.viewportBbox.height > viewportH + 2)
      )
        return;
      return offset(
        "Icon and label center offset measures",
        p.optical.ruler === "hybrid" ? m.iconOffsetPx : m[p.optical.ruler + "OffsetPx"],
        2,
      );
    case "corner-inset":
      if (f.isDecorativeGraphic) return;
      return offset("Paired inset difference measures", m.cornerInsetDeltaPx);
    case "concentric-radius":
      if (
        f.insetExceedsCouplingLimit ||
        f.isFullPillOrCircleInner ||
        f.isSingleCornerFloating ||
        m.insetPx < 2 ||
        m.insetPx > 24 ||
        (m.outerRadiusPx != null && (m.outerRadiusPx <= 2 || m.insetPx >= m.outerRadiusPx * 0.65))
      )
        return;
      return offset("Inner radius differs from the concentric radius by", m.concentricRadiusDeltaPx);
    case "sibling-alignment":
      if (m.groupKind === "toolbar-row" && (f.isTallCardGrid || (geom?.captureBox?.height ?? 0) >= 96)) return;
      return offset("Center offset from the sibling median measures", m.siblingDriftPx);
    case "media-object-balance": {
      if (f.isTopAligned || Math.abs(m.topOffsetPx) <= 4 || Math.abs(m.centerOffsetPx) <= 3.5)
        return;
      if (m.topOffsetPx <= 5 || Math.abs(m.centerOffsetPx) < 4.5) return;
      const hasBottomOverhang = m.bottomOverhangPx >= 2;
      const hasPeerDrift = Boolean(f.hasPeerRows && f.peersCentered && Math.abs(m.peerCenterDriftPx ?? 0) >= 3.5);
      if (!hasBottomOverhang && !hasPeerDrift) return;
      const score = (Math.abs(m.centerOffsetPx) / 4.5) * (hasBottomOverhang && hasPeerDrift ? 1.25 : 1);
      return review("Media row content center offset measures", m.centerOffsetPx, score);
    }
    case "micro-clip": {
      const vpFoldClip =
        isViewportScan &&
        viewportH > 0 &&
        geom?.viewportBbox &&
        geom.viewportBbox.y + geom.viewportBbox.height > viewportH - 1 &&
        geom.parentCaptureBox &&
        Math.abs(geom.parentCaptureBox.y + geom.parentCaptureBox.height - viewportH) <= 2;
      const parentH = geom?.parentCaptureBox?.height ?? 0;
      const tallContainerNoInk = !m.inkTouchesClipEdge && m.lineHeightPx > 0 && parentH > m.lineHeightPx + 0.5;
      if (
        !f.hasLineClamp &&
        !f.clippedByViewportBottom &&
        !vpFoldClip &&
        !tallContainerNoInk &&
        m.microClipPx <= 5 &&
        (m.inkTouchesClipEdge || m.microClipPx >= 1)
      )
        return review(
          "Text box extends beyond the clip by",
          m.microClipPx,
          (m.microClipPx / 3) * (m.inkTouchesClipEdge ? 1 : 0.65),
        );
      return;
    }
    case "layout-overlap":
      if (m.kind === "avatar-glyph-encroachment") {
        if (m.glyphEncroachmentPx >= 1.5)
          return review(
            "Glyph extends beyond the neighboring avatar edge by",
            m.glyphEncroachmentPx,
            m.glyphEncroachmentPx / 1.5,
          );
        return;
      }
      if (f.involvesClippedText || f.zeroInkOverlap || f.rotatedEmptyAabb || f.isCornerRibbonBadge) return;
      if (m.kind === "text-field-surface") {
        if (m.overlapYRatio < 0.45) return;
        if (m.overlapXPx >= 3)
          return block(
            "Boxes overlap by",
            m.overlapPx,
            "Separate the overlapping items with gap or allow wrapping.",
          );
        if (m.overlapXPx >= 2)
          return review("Text intrudes into field surface by", m.overlapPx, m.overlapXPx / 2);
        return;
      }
      if (m.kind === "text-text") {
        const strongRowTouch = m.overlapYPx >= 2.5 && m.overlapXPx >= 12 && m.overlapYRatio >= 0.15;
        if (m.overlapXPx < 3 || (m.overlapYRatio < 0.2 && !strongRowTouch)) return;
        if (m.overlapYRatio < 0.28)
          return review("Text boxes intersect vertically by", m.overlapYPx, m.overlapYRatio / 0.2);
      } else if (m.kind === "text-control") {
        if (m.overlapPx < 2 || (m.overlapYRatio != null && m.overlapYRatio < 0.15)) return;
      } else if (m.overlapPx < 3.5) return;
      return block(
        "Boxes overlap by",
        m.overlapPx,
        "Separate the overlapping items with gap or allow wrapping.",
      );
    case "vertical-clipping": {
      if (f.hasLineClamp) return;
      if (
        f.scrolledAboveTop ||
        (m.topClipPx > 0 && m.bottomClipPx < 0 && f.clippedFullLine && (geom?.viewportBbox?.y ?? 0) < 0)
      )
        return;
      const scrollOver =
        m.scrollHeightPx != null && m.containerHeightPx != null ? m.scrollHeightPx - m.containerHeightPx : 0;
      const lineBoxOver =
        m.lineHeightPx != null && m.containerHeightPx != null ? m.lineHeightPx - m.containerHeightPx : 0;
      const effClipPx = Math.round(Math.max(m.clipPx, Math.min(scrollOver, lineBoxOver)) * 1000) / 1000;
      const measurements = effClipPx !== m.clipPx ? { ...m, clipPx: effClipPx, rawClipPx: m.clipPx } : m;
      if (f.clippedFullLine || effClipPx >= 5.5)
        return {
          ...block(
            "Text extends past the vertical clip by",
            effClipPx,
            "Increase available height or allow vertical scrolling.",
          ),
          measurements,
        };
      const vpFoldClip =
        isViewportScan &&
        viewportH > 0 &&
        geom?.viewportBbox &&
        geom.viewportBbox.y + geom.viewportBbox.height > viewportH - 1 &&
        geom.parentCaptureBox &&
        Math.abs(geom.parentCaptureBox.y + geom.parentCaptureBox.height - viewportH) <= 2;
      if (effClipPx >= 3.5 && !vpFoldClip)
        return {
          ...review("Text extends past the vertical clip by", effClipPx, effClipPx / 3.5),
          measurements,
        };
      return;
    }
    case "horizontal-overflow": {
      if (
        f.hasEllipsis ||
        (g.suppressScrollableOverflowX && f.insideHorizontalScroll) ||
        f.insideMaskedFade ||
        f.isIntentionalFixedEdgeTab
      )
        return;
      const hard = m.kind === "non-ellipsis-clip";
      if (m.overflowPx >= (hard ? 4 : 5))
        return block(
          "Horizontal overflow measures",
          m.overflowPx,
          "Allow wrapping or constrain the content width.",
        );
      if (m.overflowPx >= (hard ? 2.5 : 3))
        return review("Horizontal overflow measures", m.overflowPx, m.overflowPx / 3);
      return;
    }
    case "intrusion-collision": {
      const elW = m.elementWidthPx ?? geom?.captureBox?.width ?? Infinity;
      const elH = m.elementHeightPx ?? geom?.captureBox?.height ?? Infinity;
      const isSymmetricCompact =
        m.clearancePx > 0 && Math.abs(m.asymmetryPx ?? Infinity) <= 1 && Math.max(elW, elH) <= 24;
      if (
        (g.suppressCornerIntrusion && f.inCornerZone) ||
        f.isFullHostOverlay ||
        f.isSmallBadgeDot ||
        f.insideControl ||
        isSymmetricCompact ||
        (m.edge === "top" && m.clearancePx <= -6 && m.oppositeGapPx >= 100 && (m.elementHeightPx ?? 0) <= 64)
      )
        return;
      if (m.clearancePx <= 2)
        return block("Divider clearance measures", m.clearancePx, "Increase the inset from the divider.");
      if (m.clearancePx <= 6 && m.asymmetryPx >= 8)
        return review("Divider clearance measures", m.clearancePx, 6 / m.clearancePx);
      return;
    }
    case "surface-seam":
      // At a band edge the measurement repeats the corner sample as its gutter.
      if (m.railUniformityDiff > g.maxRailUniformityDiff) return;
      if (m.seamRgbDelta >= 10)
        return block(
          "Corner and rail differ by",
          m.seamRgbDelta,
          "Match the corner backdrop to the adjacent rail.",
          " RGB",
        );
      return;
    case "layer-clipping": {
      if (f.inScrollYContainer) return;
      if (m.kind === "open-popover" && m.layerClipPx > 0) {
        if (
          f.isViewportRootClip &&
          m.edge === "bottom" &&
          viewportH > 0 &&
          (geom?.viewportBbox?.height ?? 0) > viewportH
        )
          return;
        return block(
          "Popover extends beyond the clip by",
          m.layerClipPx,
          "Move the popover outside the clipping ancestor.",
        );
      }
      if (f.isViewportRootClip) return;
      if (m.spreadAndBlurPx != null && m.layerClipPx > m.spreadAndBlurPx + 2) return;
      if (m.kind === "elevation-shadow") {
        if (
          m.layerClipPx < 6 ||
          (m.spreadAndBlurPx != null && m.spreadAndBlurPx > 0 && m.layerClipPx < m.spreadAndBlurPx * 0.6)
        )
          return;
        if ((m.edge === "left" || m.edge === "right") && geom?.captureBox && geom?.parentCaptureBox) {
          const b = geom.captureBox;
          const par = geom.parentCaptureBox;
          const gapL = b.x - par.x;
          const gapR = par.x + par.width - (b.x + b.width);
          const gapB = par.y + par.height - (b.y + b.height);
          if (gapL <= 2 && gapR <= 2 && gapB >= (m.spreadAndBlurPx ?? 0)) return;
        }
      }
      if (m.layerClipPx >= 1)
        return review("Layer extends beyond the clip by", m.layerClipPx, m.layerClipPx / 3);
      return;
    }
  }
}

export function assembleReport(violations, reviews, waived) {
  return {
    schemaVersion: 2,
    hasViolations: !!violations.length,
    hasReviewItems: !!reviews.length,
    drc: { violations: violations.map((v, i) => ({ ...v, track: "drc", id: "drc-" + (i + 1) })) },
    dfm: {
      needs_review: reviews.map((v, i) => ({ ...v, track: "dfm", id: "dfm-" + (i + 1), loupeIndex: i + 1 })),
    },
    waived: waived.map((v, i) => ({ ...v, id: "waive-" + (i + 1) })),
  };
}

export function validateWaivers(waivers) {
  if (!Array.isArray(waivers)) throw new TypeError("Expected waivers array");
  for (const { rule, selector, route, reason } of waivers) {
    if (
      typeof rule !== "string" ||
      !/^[a-z]+(?:-[a-z]+)*$/.test(rule) ||
      typeof selector !== "string" ||
      !selector.trim() ||
      /^(html|body|:root)$/i.test(selector.trim()) ||
      /[*,]/.test(selector) ||
      typeof reason !== "string" ||
      !reason.trim() ||
      (route !== undefined && typeof route !== "string")
    )
      throw new TypeError("Expected a scoped waiver with an explicit rule, selector and reason");
  }
  return waivers;
}

function routeMatches(pattern, path) {
  if (!pattern) return true;
  const parts = pattern.split("*");
  if (!path.startsWith(parts[0])) return false;
  let start = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const i = path.indexOf(part, start);
    if (i < 0) return false;
    start = i + part.length;
  }
  return parts.length === 1 ? path === pattern : path.slice(start).endsWith(parts.at(-1));
}

export function sameRegion(a, b) {
  const x = a.geometry.docBbox,
    y = b.geometry.docBbox;
  return overlapRatio(x, y) >= 0.8 && overlapRatio(y, x) >= 0.8;
}
export function uniqueFindings(items) {
  const result = [];
  for (const item of items) {
    if (!result.some((v) => v.category === item.category && sameRegion(v, item))) result.push(item);
  }
  return result;
}

function mergePolicy(policy = {}) {
  const merged = {};
  for (const [k, v] of Object.entries(DEFAULT_POLICY)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      merged[k] = { ...v, ...(policy[k] && typeof policy[k] === "object" ? policy[k] : {}) };
    } else {
      merged[k] = policy[k] !== undefined ? policy[k] : v;
    }
  }
  if (!PROFILES.includes(merged.profile)) throw Error("Invalid profile");
  return merged;
}

export function calibrateSnapshot(snapshot, policy = {}, waivers = []) {
  const p = mergePolicy(policy);
  const builtInPreview = new Set(PREVIEW_RULES);
  const explicitPreview = new Set(Array.isArray(p.previewRules) ? p.previewRules : []);
  const path = waivers.length ? new URL(snapshot.meta.url || "/", "https://local.invalid").pathname : "";
  const active = validateWaivers(waivers).filter((w) => routeMatches(w.route, path));
  const violations = [],
    reviews = [],
    waived = [];
  for (const row of snapshot.measurements) {
    const rules = row.flags.waivedAttrRules;
    if (rules?.includes("*")) throw new TypeError("Wildcard attribute waiver");
    const isBuiltInPreview = builtInPreview.has(row.category) || Boolean(row.flags.isPreviewRule);
    const isExplicitPreview = explicitPreview.has(row.category);
    const isPreview = isBuiltInPreview || isExplicitPreview;
    if (isPreview) {
      if (!p.includePreview) continue;
      if (isBuiltInPreview && explicitPreview.size > 0 && !isExplicitPreview) continue;
    }
    const result = classify(row, p, {
      viewportH: snapshot.meta?.viewport?.height ?? 0,
      isViewportScan: !snapshot.meta?.captureMode || snapshot.meta.captureMode === "viewport",
    });
    if (!result) continue;
    const selector = row.geometry.selector;
    const attr = rules?.includes(row.category);
    const config = active.find((w) => w.rule === row.category && w.selector.trim() === selector);
    if (attr || config) {
      waived.push({
        sourceMeasurementId: row.measurementId,
        category: row.category,
        selector,
        geometry: row.geometry,
        waiverSource: attr ? "dom-attr" : "project-config",
        reason: attr ? row.flags.waiveReason || "data-drc-waive" : config.reason,
      });
      continue;
    }
    const { measurements: calibratedMetrics, ...verdict } = result;
    let payload = verdict;
    let isDrc = Boolean(verdict.summary);
    if (isPreview) {
      if (verdict.summary) {
        const deltaMatch = verdict.summary.match(/(-?\d+(?:\.\d+)?(?:\s*RGB|:1|px))\.\s*$/);
        payload = {
          observation: verdict.summary,
          ...(deltaMatch ? { delta: deltaMatch[1] } : {}),
          score: 1,
          maturity: "preview",
        };
      } else {
        payload = { ...verdict, maturity: "preview" };
      }
      isDrc = false;
    }
    const finding = {
      sourceMeasurementId: row.measurementId,
      category: row.category,
      geometry: row.geometry,
      measurements: calibratedMetrics ?? row.metrics,
      ...payload,
    };
    (isDrc ? violations : reviews).push(finding);
  }
  const top = [],
    drc = uniqueFindings(violations);
  for (const item of reviews.sort((a, b) => b.score - a.score)) {
    if (top.length >= Math.min(3, p.dfm.maxReviewItems)) break;
    if (drc.some((v) => sameRegion(v, item)) || top.some((v) => sameRegion(v, item))) continue;
    if (top.filter((x) => x.category === item.category).length < 2) top.push(item);
  }
  return assembleReport(drc, top, uniqueFindings(waived));
}

function quantizeBox(box, grid = 4) {
  if (!box) return "0,0,0,0";
  const q = (v) => Math.round((Number(v) || 0) / grid) * grid;
  return `${q(box.x)},${q(box.y)},${q(box.width)},${q(box.height)}`;
}

function findingKey(item, grid = 4) {
  const g = item?.geometry;
  const selector = g?.selector ?? item?.selector ?? "";
  const box = g?.docBbox ?? g?.viewportBbox ?? g?.captureBox;
  return `${item?.category ?? ""}|${selector}|${quantizeBox(box, grid)}`;
}

function diffTrack(beforeList = [], afterList = [], grid = 4) {
  const beforeBuckets = new Map();
  for (const item of beforeList) {
    const k = findingKey(item, grid);
    const bucket = beforeBuckets.get(k);
    if (bucket) bucket.push(item);
    else beforeBuckets.set(k, [item]);
  }
  const added = [];
  for (const item of afterList) {
    const k = findingKey(item, grid);
    const bucket = beforeBuckets.get(k);
    if (bucket?.length) bucket.shift();
    else added.push(item);
  }
  const removed = [];
  for (const bucket of beforeBuckets.values()) removed.push(...bucket);
  return { added, removed };
}

export function diffCalibration(baselineResult, candidateResult, { quantizePx = 4 } = {}) {
  const drc = diffTrack(baselineResult?.drc?.violations, candidateResult?.drc?.violations, quantizePx);
  const dfm = diffTrack(baselineResult?.dfm?.needs_review, candidateResult?.dfm?.needs_review, quantizePx);
  return {
    addedDrc: drc.added,
    removedDrc: drc.removed,
    addedDfm: dfm.added,
    removedDfm: dfm.removed,
    changedCount: drc.added.length + drc.removed.length + dfm.added.length + dfm.removed.length,
  };
}
