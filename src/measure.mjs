import {
  rect,
  union,
  intersection,
  right,
  bottom,
  overlapRatio,
  overlapX,
  overlapY,
  translate,
  toDocument,
  clampToViewport,
} from "./geometry.mjs";
const { min, max, abs, floor, ceil } = Math;
const round = (x) => Math.round(x * 1000) / 1000 + 0;
const cx = (a) => a.x + a.w / 2,
  cy = (a) => a.y + a.h / 2;
const median = (values) => {
  const a = [...values].sort((a, b) => a - b);
  return (a[floor(a.length / 2)] + a[floor((a.length - 1) / 2)]) / 2;
};
export const CAPTURE_FLOORS = Object.freeze({
  // Preserve centered controls as a reference for all three rulers.
  opticalMinDeltaPx: 0,
  iconMinAbsOffsetPx: 0.5,
  intrusionMaxGapPx: 16,
  overlapMinPx: 0.5,
  verticalClipMinPx: 1,
  horizontalOverflowMinPx: 1,
  seamMinRgbDiff: 3,
  textContrastMaxRatio: 4.5,
  surfaceContrastMaxRatio: 1.35,
});
const wHostFloor = 0.22;
const linear = Array.from({ length: 256 }, (_, i) => (i <= 10 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4));
const apcaPow = Float64Array.from({ length: 256 }, (_, i) => (i / 255) ** 2.4);
const apcaRound = (x) => Math.round(x * 100) / 100 + 0;
export function apcaLc(fgR, fgG, fgB, bgR, bgG, bgB) {
  const c = (v) => apcaPow[min(255, max(0, Math.round(v)))];
  let yTxt = 0.2126729 * c(fgR) + 0.7151522 * c(fgG) + 0.072175 * c(fgB);
  let yBg = 0.2126729 * c(bgR) + 0.7151522 * c(bgG) + 0.072175 * c(bgB);
  if (yTxt <= 0.022) yTxt += (0.022 - yTxt) ** 1.414;
  if (yBg <= 0.022) yBg += (0.022 - yBg) ** 1.414;
  if (abs(yBg - yTxt) < 0.0005) return 0;
  let sapc, lc;
  if (yBg > yTxt) {
    sapc = (yBg ** 0.56 - yTxt ** 0.57) * 1.14;
    lc = sapc < 0.1 ? 0 : (sapc - 0.027) * 100;
  } else {
    sapc = (yBg ** 0.65 - yTxt ** 0.62) * 1.14;
    lc = sapc > -0.1 ? 0 : (sapc + 0.027) * 100;
  }
  return apcaRound(lc);
}
const lum = (a, i = 0) => 0.05 + 0.2126 * linear[a[i]] + 0.7152 * linear[a[i + 1]] + 0.0722 * linear[a[i + 2]];
const ratio = (a, b) => max(a, b) / min(a, b);
const diff = (a, b, i = 0, j = 0) => max(abs(a[i] - b[j]), abs(a[i + 1] - b[j + 1]), abs(a[i + 2] - b[j + 2]));
function axis(hist, start, scale, total) {
  let sum = 0,
    moment = 0,
    lo,
    hi;
  for (const [i, w] of hist.entries()) {
    if (!w) continue;
    moment += w * (start + i + 0.5);
    const quantile = (q) => (start + i + (total * q - sum) / w) / scale;
    if (lo == null && sum + w >= 0.05 * total) lo = quantile(0.05);
    if (hi == null && sum + w >= 0.95 * total) hi = quantile(0.95);
    sum += w;
  }
  return { center: moment / total / scale, trim: (lo + hi) / 2, span: hi - lo };
}
function pixels({ fullRaw: f, baseRaw: b, imgW, imgH, capW, capH }) {
  const sx = imgW / capW,
    sy = imgH / capH;
  function sample(x, y, frame = b) {
    const i = 3 * (min(imgH - 1, max(0, floor(y * sy))) * imgW + min(imgW - 1, max(0, floor(x * sx))));
    return frame.subarray(i, i + 3);
  }
  function scan(a, wrapper, host) {
    if (!f || !b) return null;
    const l = max(0, floor(a.x * sx)),
      t = max(0, floor(a.y * sy)),
      r = min(imgW, ceil(right(a) * sx)),
      d = min(imgH, ceil(bottom(a) * sy));
    if (l >= r || t >= d) return null;
    // Bin by RGB difference so peak-relative cuts never require rereading the image.
    const bins = [],
      hx = new Float64Array(r - l),
      hy = new Float64Array(d - t);
    let peak = 0,
      contrast = 1,
      peakApcaAbs = 0,
      peakApca = 0,
      total = 0,
      x0 = r,
      x1 = l,
      y0 = d,
      y1 = t;
    for (let y = t; y < d; y++)
      for (let x = l, i = (y * imgW + l) * 3; x < r; x++, i += 3) {
        const delta = diff(f, b, i, i);
        const dh =
          wrapper &&
          x >= floor(wrapper.x * sx) &&
          x < ceil(wrapper.r * sx) &&
          y >= floor(wrapper.y * sy) &&
          y < ceil(wrapper.b * sy)
            ? diff(f, host, i)
            : 0;
        if (delta < 2 && dh < 6) continue;
        peak = max(peak, delta);
        const light = lum(f, i),
          base = lum(b, i);
        contrast = max(contrast, ratio(light, base));
        const lc = apcaLc(f[i], f[i + 1], f[i + 2], b[i], b[i + 1], b[i + 2]);
        const absLc = abs(lc);
        if (absLc > peakApcaAbs) {
          peakApcaAbs = absLc;
          peakApca = lc;
        }
        const w = 0.65 * abs(light - base) + (0.35 * delta) / 255;
        const surface = dh >= 6 ? max(wHostFloor, 0.65 * abs(light - lum(host)) + (0.35 * dh) / 255) : 0;
        (bins[delta] ??= []).push(x, y, w, surface);
      }
    for (const [delta, bin] of bins.entries()) {
      if (!bin) continue;
      for (let i = 0; i < bin.length; i += 4) {
        const x = bin[i],
          y = bin[i + 1],
          surface = bin[i + 3];
        const w = max(surface, delta >= max(2, peak * 0.15) ? bin[i + 2] : 0);
        hx[x - l] += w;
        hy[y - t] += w;
        total += w;
        if (surface || delta >= max(2, peak * 0.26)) {
          x0 = min(x0, x);
          x1 = max(x1, x + 1);
          y0 = min(y0, y);
          y1 = max(y1, y + 1);
        }
      }
    }
    if (!total) return null;
    return {
      x: x0 / sx,
      r: x1 / sx,
      y: y0 / sy,
      b: y1 / sy,
      X: axis(hx, l, sx, total),
      Y: axis(hy, t, sy, total),
      contrast,
      apcaLc: peakApca,
    };
  }
  return { scan, sample };
}

// Side tables are populated in document order. No input node owns its
// ancestors, derived ink, masking state or aggregated descendants.
function bandIndex(band) {
  const { nodes } = band;
  const px = pixels(band);
  const path = [],
    parts = nodes.map(() => []),
    icons = nodes.map(() => []),
    lines = [];
  const scrims = nodes.filter((a) => a.isBackdropScrimCandidate);
  const panels = nodes.filter(
    (a) =>
      a.n && a.floatingLayerId === a.n && !a.isBackdropScrimCandidate && a.bgAlpha >= 0.85 && a.w * a.h >= 1600,
  );
  const opaqueCoverers = nodes.filter(
    (a) =>
      a.n &&
      !a.isBackdropScrimCandidate &&
      a.w * a.h >= 1600 &&
      (a.bgAlpha >= 0.85 || (/^(img|video|canvas)$/.test(a.tag) && (a.opacity ?? 1) >= 0.85)),
  );
  const states = nodes.map((a) => {
    const chain = (path[a.n] = [a, ...(path[a.p] ?? [])]);
    const vis = clampToViewport(a, band.capW, band.capH);
    const covered = (v, fraction) =>
      !chain.includes(v) && a.paintRank < v.paintRank && !!vis && overlapRatio(vis, v) >= fraction;
    const waiver = chain.find((v) => v.waiveAttr);
    const flags = {
      occludedByBackdrop: scrims.some((v) => covered(v, 0.5)),
      occludedByOpaqueOverlay:
        Boolean(a.hitOccludedOpaque) ||
        panels.some((v) => covered(v, 0.6)) ||
        (Boolean(a.hitCoveredByNonDescendant) && opaqueCoverers.some((v) => covered(v, 0.6))),
      differentFloatingLayer: false,
      waivedAttrRules: waiver ? [...waiver.waiveAttr] : null,
      waiveReason: waiver?.waiveReason ?? null,
      isAriaHidden: !!a.ariaHidden,
      isDisabled: !!a.disabled,
      involvesFixedAncestor: chain.some((v) => /^(fixed|sticky)$/.test(v.position)),
    };
    const visible = !chain.some((v) => v.isSrOnly) && !!vis;
    if (visible) {
      for (const t of a.texts) {
        const line = { ...t, owner: a, ink: px.scan(t) };
        lines.push(line);
        for (const v of chain) parts[v.n].push(line);
      }
      if (a.icon && a.w <= 96 && a.h <= 96) for (const v of chain.slice(1)) icons[v.n].push(a);
    }
    return {
      flags,
      visible,
      chain,
      clips: chain.filter((v) => v.clip || v.clipY),
      parts: parts[a.n],
      icons: icons[a.n],
    };
  });
  const get = (a) => states[a.n];
  const isScrolledOutBefore = (a, box, cIdx) => {
    const { chain } = states[a.n];
    const end = typeof cIdx === "number" ? cIdx : chain.indexOf(cIdx);
    if (end <= 0) return false;
    const br = right(box),
      bb = bottom(box);
    return chain.slice(0, end).some(
      (v) =>
        (v.scrollY && (bb <= v.y || box.y >= v.b)) ||
        (v.scrollX && (br <= v.x || box.x >= v.r)),
    );
  };
  return Object.freeze({
    get,
    isScrolledOutBefore,
    px,
    lines,
    panels,
    nodes: nodes.filter((a) => get(a).visible && !/^(html|body)$/.test(a.tag)),
    parent: (a) => nodes[a.p],
    kids: (a) => a.children.map((i) => nodes[i]).filter((v) => get(v).visible),
  });
}

function optics(a, index, emit, band) {
  if (a.pointerNone) return;
  const { parts, icons } = index.get(a);
  const ic = icons[0];
  if (
    !a.ctrl &&
    index
      .get(a)
      .chain.slice(1)
      .some((v) => v.ctrl)
  )
    return;
  const pill = a.bg && max(...a.radius) >= a.h * 0.35;
  if (
    !(a.ctrl || pill || (a.flex && ic)) ||
    (!parts.length && !ic) ||
    a.w > 640 ||
    a.h > 140 ||
    icons.length > 1 ||
    index.kids(a).some((c) => c.ctrl) ||
    parts.some((t) => t.owner !== a && t.owner.ctrl)
  )
    return;
  if (parts.length && union(parts).height > max(...parts.map((t) => t.h)) * 1.6) return;
  const { scan, sample } = index.px;
  const samples = [
    [cx(a), a.y + a.border[0] + 2],
    [cx(a), a.b - a.border[2] - 2],
    [a.x + a.border[3] + 2, cy(a)],
    [a.r - a.border[1] - 2, cy(a)],
  ];
  const host =
    a.bgAlpha >= 0.92 && !a.imageBackground && /^#[0-9a-f]{6}$/i.test(a.bgHex)
      ? a.bgHex
          .slice(1)
          .match(/../g)
          .map((s) => parseInt(s, 16))
      : [0, 1, 2].map((i) => Math.round(median(samples.map((p) => sample(...p)[i]))));
  let wrapper;
  const candidates = ic ? index.get(ic).chain.slice(1) : index.kids(a).filter((v) => v.w <= 18 && v.h <= 18);
  for (const v of candidates) {
    if (v === a || v.ctrl) break;
    if (index.get(v).parts.length || v.w > a.w - 4 || v.h > a.h - 4 || !(v.bg || v.border.some(Boolean))) continue;
    const delta = median(
      [
        [0.5, 0.2],
        [0.5, 0.8],
        [0.2, 0.5],
        [0.8, 0.5],
      ].map(([x, y]) => diff(sample(v.x + x * v.w, v.y + y * v.h), host)),
    );
    if (delta >= 6 || v.border.some(Boolean)) wrapper = v;
  }
  const iconBox = wrapper ?? ic;
  const scanWrapper = wrapper ?? (ic?.pseudoIcon ? ic : undefined);
  const label = union(parts);
  if (ic && label && overlapY(iconBox, label) > 0 && overlapX(iconBox, label) <= 2) {
    const ii = scan(iconBox, scanWrapper, host),
      li = parts.length === 1 ? parts[0].ink : scan(label);
    if (ii && li) {
      const iconOffsetPx = round(ii.Y.center - li.Y.trim);
      const m1OffsetPx = round((ii.y + ii.b - li.y - li.b) / 2);
      const m3OffsetPx = round(ii.Y.trim - li.Y.trim);
      const iconShapeSkewPx = round(ii.Y.center - ii.Y.trim);
      const iconHeightPx = ii.b - ii.y;
      const labelHeightPx = li.b - li.y;
      const labelText = parts.map((t) => t.text).join("").trim();
      const isSuperscriptUnitGlyph =
        /^[°™®′″'"^*·•]+$/.test(labelText) || (labelHeightPx <= 5 && iconHeightPx >= labelHeightPx * 1.8);
      const isBrandLogoSkew =
        iconHeightPx >= 18 &&
        iconHeightPx > labelHeightPx * 1.25 &&
        abs(m1OffsetPx) <= 1.8 &&
        abs(iconOffsetPx - m1OffsetPx) >= 1.5;
      if (abs(iconOffsetPx) >= CAPTURE_FLOORS.iconMinAbsOffsetPx)
        emit(
          "icon-alignment",
          a,
          {
            iconOffsetPx,
            iconHeightPx,
            labelHeightPx,
            m1OffsetPx,
            m2OffsetPx: round(ii.Y.center - li.Y.center),
            m3OffsetPx,
          },
          {
            hasOverlapWithLabel: overlapX(iconBox, label) > 0,
            isShapeSkewDominated: (abs(iconShapeSkewPx) >= 0.6 && abs(m3OffsetPx) < 1.8) || isBrandLogoSkew,
            isSuperscriptUnitGlyph,
            clippedByViewportBottom: band ? a.b > (band.viewportHeight ?? band.capH) + 2 : false,
          },
        );
    }
  }
  if (!(a.ctrl || pill) || !(a.bg || a.border.some(Boolean) || a.shadow)) return;
  const ink =
    !iconBox && parts.length === 1 ? parts[0].ink : scan(union([label, iconBox].filter(Boolean)), scanWrapper, host);
  if (!ink) return;
  const read = (x, y, width, offset = false) => {
    const v = 2 * (y - cy(a)),
      h = 2 * (x - cx(a));
    return {
      ...(offset ? { vOffsetPx: round(v), hOffsetPx: round(h) } : { vDeltaPx: round(v), hDeltaPx: round(h) }),
      vRatio: round(abs(v) / a.h),
      hRatio: round(abs(h) / max(1, a.w - width)),
    };
  };
  const opticalRulers = {
    controlKind: wrapper ? "painted-icon-tile" : ic ? (label ? "icon-text" : "single-icon") : "text-only",
    m1: read((ink.x + ink.r) / 2, (ink.y + ink.b) / 2, ink.r - ink.x),
    m2: read(ink.X.center, ink.Y.center, ink.r - ink.x, true),
    m3: read(ink.X.trim, ink.Y.trim, ink.X.span),
  };
  const [padTopPx, padRightPx, padBottomPx, padLeftPx] = a.padding;
  const leftPx = ink.x - a.x,
    rightPx = a.r - ink.r,
    topPx = ink.y - a.y,
    bottomPx = a.b - ink.b;
  const siblings = index.parent(a) ? index.kids(index.parent(a)) : [];
  const isFlex = a.display === "flex" || a.display === "inline-flex";
  const isGrid = a.display === "grid" || a.display === "inline-grid";
  const isCol = isFlex && /^column/.test(a.flexDir || "");
  const isHorizontallyCentered = isFlex
    ? isCol
      ? a.alignItems === "center"
      : a.justify === "center"
    : isGrid
      ? a.justifyItems === "center" || a.justify === "center"
      : a.align === "center";
  const isVerticallyCentered = isFlex
    ? isCol
      ? a.justify === "center"
      : a.alignItems === "center"
    : isGrid
      ? a.alignItems === "center"
      : a.h <= 64;
  emit(
    "optical-centering",
    a,
    {
      opticalRulers,
      iconWrapperApplied: !!wrapper,
      topPx,
      bottomPx,
      leftPx,
      rightPx,
      padTopPx,
      padRightPx,
      padBottomPx,
      padLeftPx,
      boxWidthPx: a.w,
      boxHeightPx: a.h,
    },
    {
      isCJK: /[一-鿿ぁ-ヿ가-힣]/.test(a.textSample),
      hasDescender: /[gjpqy]/.test(a.textSample),
      isSingleGlyphIconOnly: !!ic && !label,
      isCenteredLayout: isHorizontallyCentered,
      isHorizontallyCentered,
      isVerticallyCentered,
      isSplitButtonHalf: siblings.some((c) => c !== a && c.ctrl && abs(c.h - a.h) < 2 && abs(overlapX(c, a)) < 2),
      isLeftSquareAnchoredRow:
        rightPx > leftPx * 2 &&
        leftPx <= 24 &&
        abs(topPx - leftPx) < 8 &&
        (abs(bottomPx - leftPx) < 8 || abs(padTopPx - padBottomPx) <= 2),
      hasInlineShortcutChild: index.kids(a).some((c) => c.tag === "kbd" || /[⌘⌥]/.test(c.textSample)),
      isUnderlineTab: Boolean(
        a.border[2] >= 1 && !a.border[0] && !a.border[1] && !a.border[3] && padBottomPx > padTopPx,
      ),
    },
  );
}

export function extractBandMeasurements(band, index = band.bandIndex ?? 0) {
  const idx = bandIndex(band),
    out = [];
  const hasScopeFilter = band.nodes.some((n) => n.inScope === false);
  function emit(category, a, metrics, flags = {}, parent = null, box = a, peer = null) {
    if (hasScopeFilter && a.inScope === false && (!peer || peer.inScope === false)) return;
    const captureBox = rect(box);
    const common = idx.get(a).flags;
    if (peer) {
      const other = idx.get(peer).flags;
      flags = {
        ...flags,
        isDisabled: common.isDisabled || other.isDisabled,
        isAriaHidden: common.isAriaHidden || other.isAriaHidden,
        involvesFixedAncestor: common.involvesFixedAncestor || other.involvesFixedAncestor,
        differentFloatingLayer: a.floatingLayerId !== peer.floatingLayerId,
        occludedByBackdrop: common.occludedByBackdrop || other.occludedByBackdrop,
        occludedByOpaqueOverlay: common.occludedByOpaqueOverlay || other.occludedByOpaqueOverlay,
      };
    }
    out.push({
      measurementId: "b" + index + ":m" + out.length,
      category,
      geometry: {
        bandIndex: index,
        selector: a.selector,
        captureBox,
        parentCaptureBox: parent ? rect(parent) : null,
        viewportBbox: translate(box, band.originX ?? 0, band.originY ?? 0),
        docBbox: toDocument(box, band),
      },
      metrics,
      flags: { ...common, ...flags },
    });
  }
  for (const a of idx.nodes) {
    optics(a, idx, emit, band);
    craft(a, idx, emit, band);
    surfaces(a, idx, emit, band);
  }
  collisions(idx, emit);
  mediaObjectBalance(idx, emit);
  textMeasurements(idx, band, emit);
  return out;
}
export function buildMeasurementSnapshot(bands, meta = {}) {
  const first = bands[0];
  const viewport = {
    width: meta.viewport?.width ?? first?.viewportWidth ?? first?.capW ?? 0,
    height: meta.viewport?.height ?? first?.viewportHeight ?? first?.capH ?? 0,
  };
  const descriptors = bands.map(({ bandIndex, capW, capH, imgW, imgH, docOriginX = 0, docOriginY = 0 }, i) => ({
    bandIndex: bandIndex ?? i,
    capW,
    capH,
    imgW,
    imgH,
    docOriginX,
    docOriginY,
  }));
  const scanHeight =
    meta.scanHeight ??
    max(0, ...descriptors.map((b) => b.docOriginY + b.capH)) - (descriptors[0]?.docOriginY ?? 0);
  return {
    schemaVersion: 1,
    meta: {
      url: meta.url ?? "",
      viewport,
      captureMode: meta.captureMode ?? meta.modeUsed ?? (bands.length > 1 ? "full-page-banded" : "viewport"),
      scrollHeight: meta.scrollHeight ?? scanHeight,
      scanHeight,
      bands: descriptors,
    },
    measurements: bands.flatMap((b, i) =>
      extractBandMeasurements(
        meta.viewport && (b.viewportWidth == null || (b.viewportHeight == null && b.viewportH == null))
          ? {
              ...b,
              viewportWidth: b.viewportWidth ?? viewport.width,
              viewportHeight: b.viewportHeight ?? b.viewportH ?? viewport.height,
            }
          : b,
        descriptors[i].bandIndex,
      ),
    ),
  };
}

function collisions(idx, emit) {
  const stack = new Set();
  const circle = (v) => v.w >= 16 && v.w <= 64 && abs(v.w - v.h) <= 4 && min(...v.radius) >= 0.45 * min(v.w, v.h);
  const clipped = (n, t) =>
    idx
      .get(n)
      .clips.some(
        (c) => (c.clip && (c.x > t.x || c.r < right(t))) || (c.clipY && (c.y > t.y || c.b < bottom(t))),
      );
  function pair(a, b, u, v, kind, extra = {}, flags = {}) {
    const x = overlapX(u, v),
      y = overlapY(u, v);
    if (min(x, y) < CAPTURE_FLOORS.overlapMinPx) return;
    const inter = intersection(u, v);
    emit(
      "layout-overlap",
      a,
      {
        kind,
        overlapPx: round(min(x, y)),
        overlapXPx: x,
        overlapYPx: y,
        overlapYRatio: round(y / min(u.h, v.h)),
        ...extra,
      },
      {
        involvesControlAncestor: [a, b].some((n) => idx.get(n).chain.some((c) => c.ctrl)),
        involvesClippedText: !inter || clipped(a, inter) || clipped(b, inter),
        ...flags,
      },
      idx.parent(a),
      union([u, v]),
      b,
    );
  }
  for (const row of idx.nodes.filter((v) => v.flex)) {
    const kids = idx.kids(row).filter((c) => !c.out);
    for (let i = 1; i < kids.length; i++) {
      const a = kids[i - 1],
        b = kids[i],
        x = overlapX(a, b);
      if (circle(a) && circle(b) && x >= 2 && x <= 0.55 * a.w && overlapY(a, b) > 0) {
        const [under, over] = a.paintRank < b.paintRank ? [a, b] : [b, a];
        const info = idx.get(under),
          text = info.parts[0],
          svg = under.svgTextRect ?? info.icons.find((v) => v.svgTextRect)?.svgTextRect;
        const glyph = svg ?? text,
          forward = over.x > under.x;
        const enc = glyph ? (forward ? glyph.r - over.x : over.r - glyph.x) : 0;
        const touch = !!text?.ink && (forward ? text.ink.r >= over.x - 1.5 : text.ink.x <= over.r + 1.5);
        const cut = enc > 0 && (!!svg || touch);
        stack.add(a);
        stack.add(b);
        pair(
          under,
          over,
          under,
          over,
          cut ? "avatar-glyph-encroachment" : "flex-adjacent",
          { glyphEncroachmentPx: round(enc), inkTouchesNeighborWall: touch },
          { avatarStackBoxOnly: !cut, avatarGlyphEncroached: cut },
        );
      } else if ((a.ctrl || b.ctrl) && !a.lineRects && !b.lineRects) pair(a, b, a, b, "flex-adjacent");
    }
  }
  const fieldTargets = idx.nodes.filter(
    (b) => (b.fieldSurface || b.isFormControl) && !stack.has(b) && b.w >= 16 && b.h >= 14,
  );
  const fieldSurfaceHits = [];
  if (fieldTargets.length) {
    for (const t of idx.lines) {
      const a = t.owner;
      const chainA = idx.get(a).chain;
      if (chainA.some((c) => stack.has(c))) continue;
      const hits = [];
      for (const b of fieldTargets) {
        if (chainA.includes(b) || idx.get(b).chain.includes(a)) continue;
        const ox = overlapX(t, b),
          oy = overlapY(t, b);
        if (ox < 2 || oy < min(t.h, b.h) * 0.45) continue;
        if (t.y < b.y && oy <= 6) continue;
        if (cy(t) <= b.y + 1 || cy(t) >= b.b - 1) continue;
        const intrudesLeft = t.x < b.x - 1;
        const intrudesRight =
          t.r > b.r + 1 &&
          t.r - b.r >= (b.r - t.x) * 0.5 &&
          !(a.out && t.x >= b.x && t.x <= b.x + b.w * 0.5);
        if (!intrudesLeft && !intrudesRight) continue;
        hits.push({ b, ox });
      }
      const outerHits = hits.filter(
        (h) => !hits.some((other) => other !== h && idx.get(h.b).chain.includes(other.b)),
      );
      for (const { b, ox } of outerHits) {
        pair(a, b, t, b, "text-field-surface");
        const inter = intersection(t, b);
        const isClipped = !inter || clipped(a, inter) || clipped(b, inter);
        if (
          !isClipped &&
          ox >= 3 &&
          a.floatingLayerId === b.floatingLayerId &&
          !idx.get(a).flags.isAriaHidden &&
          !idx.get(b).flags.isAriaHidden
        )
          fieldSurfaceHits.push({ a, b });
      }
    }
  }
  const sameSubtree = (x, y) => x === y || idx.get(x).chain.includes(y) || idx.get(y).chain.includes(x);
  const items = [];
  for (const t of idx.lines) {
    if (idx.get(t.owner).chain.some((c) => c.ctrl || stack.has(c))) continue;
    items.push({ a: t.owner, t });
  }
  for (const a of idx.nodes.filter((a) => a.ctrl && !stack.has(a)))
    for (const t of a.lineRects ?? [a]) items.push({ a, t, ctrl: true });
  items.sort((a, b) => a.t.y - b.t.y);
  for (const [i, u] of items.entries())
    for (let j = i + 1; j < items.length && items[j].t.y < u.t.b; j++) {
      const v = items[j];
      if (u.a === v.a || (u.ctrl && v.ctrl)) continue;
      if (
        fieldSurfaceHits.some(
          ({ a: ta, b: fb }) =>
            (sameSubtree(u.a, ta) && idx.get(v.a).chain.includes(fb)) ||
            (sameSubtree(v.a, ta) && idx.get(u.a).chain.includes(fb)),
        )
      )
        continue;
      const kind = u.ctrl || v.ctrl ? "text-control" : "text-text";
      const extraFlags = {};
      if (kind === "text-text") {
        const uInk = u.t.ink,
          vInk = v.t.ink;
        const noInkTouch =
          !!uInk && !!vInk && (overlapY(uInk, vInk) <= 0.5 || overlapX(uInk, vInk) <= 0.5);
        const hU = idx.get(u.a).chain.find((c) => /^h[1-6]$/.test(c.tag));
        const hV = idx.get(v.a).chain.find((c) => /^h[1-6]$/.test(c.tag));
        const tightLeading = u.a.lineHeight <= u.a.font * 1.15 || v.a.lineHeight <= v.a.font * 1.15;
        const oyRatio = overlapY(u.t, v.t) / min(u.t.h, v.t.h);
        if (
          u.a.isHeading &&
          v.a.isHeading &&
          tightLeading &&
          (noInkTouch || (hU && hU === hV && oyRatio < 0.25))
        ) {
          extraFlags.zeroInkOverlap = true;
        }
        const uRot = idx.get(u.a).chain.some((c) => c.hasRotation);
        const vRot = idx.get(v.a).chain.some((c) => c.hasRotation);
        if (uRot || vRot) {
          const domSeparate =
            (uRot && (overlapY(u.a, v.t) <= 0.5 || overlapX(u.a, v.t) <= 0.5)) ||
            (vRot && (overlapY(v.a, u.t) <= 0.5 || overlapX(v.a, u.t) <= 0.5));
          if (noInkTouch || domSeparate) extraFlags.rotatedEmptyAabb = true;
        }
      } else {
        const ctrlItem = u.ctrl ? u : v;
        const textItem = u.ctrl ? v : u;
        if (ctrlItem.a.w >= 160 && ctrlItem.a.h >= 80) {
          const badge = idx
            .get(textItem.a)
            .chain.find((c) => c.out && c.w <= 120 && c.h <= 36 && c !== ctrlItem.a);
          if (
            badge &&
            min(abs(badge.y - ctrlItem.a.y), abs(badge.b - ctrlItem.a.b)) <= 36 &&
            (badge.r > ctrlItem.a.r + 2 || badge.x < ctrlItem.a.x - 2 || badge.y < ctrlItem.a.y - 2)
          ) {
            extraFlags.isCornerRibbonBadge = true;
          }
        }
      }
      pair(u.a, v.a, u.t, v.t, kind, {}, extraFlags);
    }
}

const edges = ["top", "right", "bottom", "left"];
const gaps = (a, p) => [a.y - p.y, p.r - a.r, p.b - a.b, a.x - p.x].map((g, i) => g - p.border[i]);
const field = (a) => a.ctrl || /^(input|select|textarea)$/.test(a.tag);
function craft(a, idx, emit, band) {
  const p = idx.parent(a),
    kids = idx.kids(a),
    info = idx.get(a);
  if (!p) return;
  function corner(anchorCorner, primaryInsetPx, secondaryInsetPx, host, extraFlags = {}) {
    emit(
      "corner-inset",
      a,
      {
        anchorCorner,
        primaryInsetPx,
        secondaryInsetPx,
        cornerInsetDeltaPx: round(primaryInsetPx - secondaryInsetPx),
      },
      { isSingleSidedCorner: anchorCorner !== "left-square-row", ...extraFlags },
      host,
    );
  }
  if (a.out) {
    const host = info.chain.find((v) => v.n === a.anchor) ?? p;
    const [top, r, b, left] = gaps(a, host);
    const near = (x) => x >= -2 && x <= 36;
    if (
      near(top) !== near(b) &&
      near(left) !== near(r) &&
      a.w < host.w * 0.55 &&
      a.h < host.h * 0.55 &&
      (a.ctrl || a.bg || info.icons.length)
    )
      corner(
        (near(top) ? "top" : "bottom") + "-" + (near(left) ? "left" : "right"),
        near(top) ? top : b,
        near(left) ? left : r,
        host,
        { isDecorativeGraphic: Boolean(a.pointerNone && !a.ctrl && !info.parts.length) },
      );
  }
  if (
    a.flex &&
    a.bg &&
    a.w > 2 * a.h &&
    info.icons.length &&
    info.parts.length &&
    a.padding[3] &&
    a.padding[3] <= 36 &&
    info.icons.some((ic) => ic.r <= min(...info.parts.map((t) => t.x)) + 4)
  )
    corner("left-square-row", a.padding[0], a.padding[2], a);
  if (a.bg && p.bg && max(...p.radius) > 0 && a.w >= 28 && a.h >= 16) {
    const g = gaps(a, p);
    const corners = [
      [0, 3],
      [0, 1],
      [2, 1],
      [2, 3],
    ];
    const matched = corners
      .map(([v, h], i) => ({ i, v, h }))
      .filter(({ i, v, h }) => p.radius[i] && min(g[v], g[h]) >= 0 && abs(g[v] - g[h]) <= 2 && g[v] <= 48);
    const seen = new Set();
    for (const { i, v, h } of matched) {
      const insetPx = (g[v] + g[h]) / 2,
        outerRadiusPx = min(p.radius[i], p.w / 2, p.h / 2),
        innerRadiusPx = min(a.radius[i], a.w / 2, a.h / 2);
      const expectedInnerRadiusPx = max(0, outerRadiusPx - insetPx);
      const key = [insetPx, outerRadiusPx, innerRadiusPx].join();
      if (seen.has(key)) continue;
      seen.add(key);
      emit(
        "concentric-radius",
        a,
        {
          outerRadiusPx,
          innerRadiusPx,
          insetPx,
          expectedInnerRadiusPx,
          concentricRadiusDeltaPx: round(innerRadiusPx - expectedInnerRadiusPx),
        },
        {
          insetExceedsCouplingLimit: insetPx > 24 || outerRadiusPx <= 2 || insetPx >= outerRadiusPx * 0.65,
          isFullPillOrCircleInner: innerRadiusPx >= min(a.w, a.h) / 2 - 1 || max(...a.radius) >= 999,
          isSingleCornerFloating: matched.length < 2 && a.out,
        },
        p,
      );
    }
  }
  if (a.flex) {
    const flow = kids.filter((c) => !c.out);
    let peers = flow.filter(field),
      footer = false;
    if (peers.length < 3 && flow.length >= 3) {
      const listItems = flow.filter((c) => c.tag === "li");
      if (listItems.length >= 3 && listItems.length === flow.length) {
        const unwrapped = listItems
          .map((li) => {
            const direct = idx.kids(li).filter(field);
            if (direct.length === 1 && direct[0].h <= 64) return direct[0];
            if (direct.length === 0) {
              const nested = [...new Set(idx.get(li).parts.map((t) => t.owner).filter(field))];
              if (nested.length === 1 && nested[0].h <= 64) return nested[0];
            }
            return null;
          })
          .filter(Boolean);
        if (unwrapped.length >= 3) peers = unwrapped;
      }
    }
    if (
      peers.length < 3 &&
      flow.length >= 3 &&
      flow.every((c) => abs(c.y - flow[0].y) < 2 && abs(c.h - flow[0].h) < 2 && c.h >= 80)
    ) {
      peers = flow
        .map((c) =>
          idx
            .get(c)
            .parts.map((t) => t.owner)
            .findLast(field),
        )
        .filter(Boolean);
      if (peers.length < flow.length) {
        const slotLists = flow.map((c) => idx.kids(c).filter((k) => !k.out));
        const nSlots = slotLists[0].length;
        if (nSlots >= 2 && slotLists.every((list) => list.length === nSlots)) {
          const lasts = slotLists.map((list) => list[nSlots - 1]);
          if (
            lasts.every(
              (el) =>
                el.tag === lasts[0].tag &&
                el.h >= 14 &&
                abs(el.h - lasts[0].h) <= 4 &&
                idx.get(el).parts.length > 0,
            )
          )
            peers = lasts;
        }
      }
      footer = true;
    }
    if (peers.length >= 3 && peers.every((c) => overlapY(c, peers[0]) > 0)) {
      const peerHeights = peers.map((c) => c.h);
      const isTallCardGrid =
        !footer &&
        (median(peerHeights) >= 80 ||
          (peers.every((c) => abs(c.y - peers[0].y) <= 2) &&
            max(...peerHeights) - min(...peerHeights) >= 4 &&
            max(...peerHeights) >= 64));
      const mid = median(peers.map(cy));
      for (const c of peers) {
        const siblingDriftPx = round(cy(c) - mid);
        if (abs(siblingDriftPx) >= 0.5) {
          const visC = clampToViewport(c, band.capW, band.capH);
          const fullyOccluded =
            !visC ||
            idx.panels.some(
              (v) => !idx.get(c).chain.includes(v) && c.paintRank < v.paintRank && overlapRatio(visC, v) >= 0.9,
            );
          emit(
            "sibling-alignment",
            c,
            {
              groupKind: footer ? "card-grid-footer" : peers.some((v) => !v.ctrl) ? "form-row" : "toolbar-row",
              siblingDriftPx,
              peerCount: peers.length,
            },
            { equalHeightPeerCards: footer, occludedByOpaqueOverlay: fullyOccluded, isTallCardGrid },
            a,
          );
        }
      }
    }
  }
  const floating = a.floatingLayerId === a.n;
  const hasOutsetShadow = a.shadows.length > 0;
  if (!floating && !hasOutsetShadow && !a.outline) return;
  const ring = max(0, a.outline, ...a.shadows.filter(([x, y, b]) => !x && !y && !b).map((s) => s[3]));
  const spread = edges.map((_, i) =>
    max(ring, ...a.shadows.map(([x, y, blur, s]) => s + blur + [-y, x, y, -x][i])),
  );
  const visA = clampToViewport(a, band.capW, band.capH);
  const isFalsePopover =
    a.pointerNone ||
    (!info.parts.length && !info.icons.length && !a.ctrl && a.imageBackground) ||
    info.chain.some((v) => v.role === "img" || /screenshot/i.test(v.ariaLabel || "")) ||
    !visA ||
    visA.width < 12 ||
    visA.height < 12;
  for (const c of info.clips) {
    if (c === a || a.position === "fixed") continue;
    const g = gaps(a, c);
    const losses = g.map((gap, i) =>
      (i % 2 ? c.clip && !c.scrollX : c.clipStrictY) ? spread[i] - gap : -Infinity,
    );
    const layerClipPx = max(...losses);
    if (layerClipPx < 0.5) continue;
    const boxClipPx = max(
      0,
      ...g.map((gap, i) => ((i % 2 ? c.clip && !c.scrollX : c.clipStrictY) ? -gap : 0)),
    );
    const side = losses.indexOf(layerClipPx);
    const kind = floating && boxClipPx >= 0.5 ? "open-popover" : ring ? "focus-ring" : "elevation-shadow";
    if (kind === "open-popover" && isFalsePopover) continue;
    if (kind !== "open-popover" && (boxClipPx > 2 || !intersection(a, c))) continue;
    const cIdx = info.chain.indexOf(c);
    const inScrollYContainer =
      (cIdx > 0 && info.chain.slice(0, cIdx + 1).some((v) => v.scrollY)) ||
      (/^(dialog|alertdialog)$/.test(a.role || "") && info.chain.some((v) => v.scrollY));
    const viewportW = band.viewportWidth ?? band.viewportW ?? band.capW;
    const viewportH = band.viewportHeight ?? band.viewportH ?? band.capH;
    const isViewportRootClip =
      /^(html|body)$/.test(c.tag) || (c.w >= viewportW - 2 && c.h >= viewportH - 2);
    emit(
      "layer-clipping",
      a,
      {
        kind,
        edge: edges[side],
        layerClipPx,
        spreadAndBlurPx: spread[side],
      },
      { decorativeCroppedHero: hero(c, idx), isViewportRootClip, inScrollYContainer },
      c,
    );
  }
}

function hero(c, idx) {
  const p = idx.parent(c);
  return !!(
    p &&
    c.clipStrictY &&
    c.h >= 120 &&
    c.w >= p.w * 0.6 &&
    c.radius[0] &&
    c.radius[1] &&
    !c.radius[2] &&
    !c.radius[3] &&
    idx.get(p).parts.some((t) => t.owner.isHeading && t.b <= c.y) &&
    !idx.get(c).parts.some((t) => t.b > c.b && idx.get(t.owner).chain.some(field))
  );
}
function textMeasurements(idx, band, emit) {
  const width = band.viewportWidth ?? band.capW;
  function overflow(a, t, host = null) {
    const info = idx.get(a);
    const left = host ? host.x : -(band.originX ?? 0),
      r = host ? host.r : left + width;
    if (!host) {
      if (info.clips.some((c) => c !== a && c.clip && !c.scrollX && c.x >= left - 1 && c.r <= r + 1)) return;
      if (info.chain.some((v) => v.role === "img" || /screenshot/i.test(v.ariaLabel || ""))) return;
    }
    const excess = max(t.r - r, left - t.x);
    if (excess < CAPTURE_FLOORS.horizontalOverflowMinPx) return;
    emit(
      "horizontal-overflow",
      a,
      {
        kind: host ? "non-ellipsis-clip" : a === t ? "viewport-block" : "viewport-text",
        edge: t.r - r >= left - t.x ? "right" : "left",
        overflowPx: excess,
        containerWidthPx: r - left,
        contentWidthPx: t.w,
      },
      {
        hasEllipsis: info.chain.some((c) => c.ellipsis),
        insideHorizontalScroll: info.chain.some((c) => c.scrollX),
        insideMaskedFade: info.chain.some((c) => c.hasMaskFade),
        isIntentionalFixedEdgeTab: !host && info.chain.some((c) => c.fixedNegativeInset),
      },
      host,
      t,
    );
  }
  for (const a of idx.nodes) {
    const info = idx.get(a);
    const { parts } = info;
    if ((a.bg || a.border.some(Boolean)) && parts.length) overflow(a, a);
    const isStandalonePaintedControl =
      a.isFormControl &&
      !info.chain.slice(1).some((v) => v.fieldSurface) &&
      ((a.bg && a.bgAlpha > 0.02) || a.border.some(Boolean));
    if ((a.fieldSurface || isStandalonePaintedControl) && !info.flags.isAriaHidden) {
      for (const c of info.clips) {
        if (c === a || !c.clip || c.scrollX || c.fieldSurface || c.w < 40) continue;
        const visInC = intersection(a, c);
        if (!visInC || visInC.width < 8 || visInC.height < 8) continue;
        overflow(a, a, c);
      }
    }
    const excess = a.scrollHeight - a.clientHeight;
    if (
      a.clipStrictY &&
      excess >= CAPTURE_FLOORS.verticalClipMinPx &&
      hero(a, idx) &&
      !parts.some((t) => t.b > a.b)
    )
      emit(
        "vertical-clipping",
        a,
        {
          clipPx: excess,
          topClipPx: 0,
          bottomClipPx: excess,
          containerHeightPx: a.clientHeight > 0 ? a.clientHeight : round(max(0, a.h - a.border[0] - a.border[2])),
          scrollHeightPx: a.scrollHeight,
          totalLines: parts.length,
          lineHeightPx: a.lineHeight,
        },
        { decorativeCroppedHero: true, clippedFullLine: false, isHeading: false, hasLineClamp: !!a.lineClamp },
      );
  }
  for (const t of idx.lines) {
    const a = t.owner,
      info = idx.get(a);
    overflow(a, t);
    for (const c of info.clips) {
      if (c.clip && !c.scrollX) overflow(a, t, c);
      if (!c.clipStrictY) continue;
      const cIdx = info.chain.indexOf(c);
      if (idx.isScrolledOutBefore(a, t, cIdx)) continue;
      const topClipPx = c.y + c.border[0] - t.y,
        bottomClipPx = t.b - c.b + c.border[2],
        clipPx = max(topClipPx, bottomClipPx);
      if (clipPx < CAPTURE_FLOORS.verticalClipMinPx) continue;
      // A line crossing a scrollport edge can be revealed unless the outer clip is tighter.
      const crossesScrollFold = info.chain.slice(0, cIdx).some((sc) => {
        if (!sc.scrollY || sc.scrollHeight <= sc.clientHeight + 1) return false;
        if (bottomClipPx >= topClipPx) {
          const edge = sc.b - sc.border[2];
          return t.b > edge && c.b - c.border[2] >= edge - 2;
        }
        const edge = sc.y + sc.border[0];
        return t.y < edge && c.y + c.border[0] <= edge + 2;
      });
      if (crossesScrollFold) continue;
      const hasVisibleSiblingLineInClip = info.parts.some(
        (other) =>
          other.owner === a &&
          other.textNodeId === t.textNodeId &&
          !!other.ink &&
          other.y >= c.y + c.border[0] - 2 &&
          other.b <= c.b - c.border[2] + 2,
      );
      const scrolledAboveTop = Boolean(topClipPx >= t.h && t.y < 0 && info.chain.some((v) => v.scrollY));
      const flags = {
        clippedFullLine: clipPx >= t.h,
        isHeading: a.isHeading,
        hasLineClamp: !!c.lineClamp,
        decorativeCroppedHero: hero(c, idx),
        ...(scrolledAboveTop ? { scrolledAboveTop: true } : {}),
        ...(hasVisibleSiblingLineInClip ? { hasVisibleSiblingLineInClip: true } : {}),
      };
      emit(
        "vertical-clipping",
        a,
        {
          clipPx,
          topClipPx,
          bottomClipPx,
          lineHeightPx: a.lineHeight,
          containerHeightPx: c.clientHeight > 0 ? c.clientHeight : round(max(0, c.h - c.border[0] - c.border[2])),
          scrollHeightPx: c.scrollHeight,
          totalLines: idx.get(c).parts.length,
        },
        flags,
        c,
        t,
      );
      if (clipPx < t.h) {
        const inkTouchesClipEdge =
          !!t.ink &&
          (topClipPx > bottomClipPx ? t.ink.y <= c.y + c.border[0] + 1 : t.ink.b >= c.b - c.border[2] - 1);
        const viewportH = band.viewportHeight ?? band.capH;
        const clippedByViewportBottom = Boolean(t.b > viewportH - 1 && abs(c.b - viewportH) <= 2);
        emit(
          "micro-clip",
          a,
          { microClipPx: clipPx, inkTouchesClipEdge, lineHeightPx: a.lineHeight },
          {
            ...flags,
            hasDescenderOrCjk: /[gjpqy一-鿿ぁ-ヿ가-힣]/.test(t.text),
            ...(clippedByViewportBottom ? { clippedByViewportBottom: true } : {}),
          },
          c,
          t,
        );
      }
    }
    const visT = clampToViewport(t, band.capW, band.capH);
    if (!visT || visT.height < t.h * 0.75) continue;
    const control = info.chain.some(field);
    const decorativeIndexNumeral =
      !control && (a.font >= 20 || (a.fontWeight >= 700 && a.font >= 18.667)) && /^\d{1,2}$/.test(t.text);
    const flags = {
      decorativeIndexNumeral,
      isControlOrHeading: control || a.isHeading,
      hasShadow: a.textShadow ?? false,
    };
    // A hidden SVG in the base frame also removes the artwork. Sample the
    // visible frame beside glyphs when a large illustration lies underneath.
    const art = info.chain.find(
      (c) => c.imageBackground || idx.kids(c).some((v) => v.icon && v.w >= 100 && overlapRatio(t, v) > 0.5),
    );
    if (art && /^#[a-f\d]{6}$/i.test(a.colorHex)) {
      if (t.w < 8 && t.text.length <= 1) continue;
      const fg = a.colorHex
        .slice(1)
        .match(/../g)
        .map((v) => parseInt(v, 16));
      const background = [];
      for (let i = 0; i < 9; i++)
        for (const y of [t.y + 0.5, t.b - 0.5])
          background.push(idx.px.sample(t.x + (t.w * (i + 0.5)) / 9, y, band.fullRaw));
      const contrastRatio = median(background.map((b) => ratio(lum(fg), lum(b))));
      const overlayApcaLc = apcaRound(median(background.map((b) => apcaLc(fg[0], fg[1], fg[2], b[0], b[1], b[2]))));
      const bgVarianceRgb = max(
        ...[0, 1, 2].map((k) => {
          const mean = background.reduce((s, b) => s + b[k], 0) / background.length;
          return background.reduce((s, b) => s + (b[k] - mean) ** 2, 0) / background.length;
        }),
      );
      if (contrastRatio <= CAPTURE_FLOORS.textContrastMaxRatio)
        emit(
          "overlay-contrast",
          a,
          { contrastRatio: round(contrastRatio), apcaLc: overlayApcaLc, bgVarianceRgb: round(bgVarianceRgb) },
          { ...flags, isControlOrPill: control || a.radius[0] >= a.h / 2 },
          art,
          t,
        );
    } else if (t.ink && t.ink.contrast <= CAPTURE_FLOORS.textContrastMaxRatio) {
      emit(
        "contrast-blend",
        a,
        { kind: "text", contrastRatio: round(t.ink.contrast), apcaLc: apcaRound(t.ink.apcaLc), fontSizePx: a.font },
        flags,
        null,
        t,
      );
    }
  }
}

function surfaces(a, idx, emit, band) {
  const { sample } = idx.px,
    info = idx.get(a),
    kids = idx.kids(a);
  if (a.out && (a.bg || a.ctrl || info.parts.length)) {
    const isUnpaintedWrapper = !a.bg && !a.border.some(Boolean) && !a.ctrl && info.parts.length > 0;
    const rawContent = isUnpaintedWrapper ? union([...info.parts, ...info.icons]) : null;
    const probe = rawContent
      ? {
          x: rawContent.x,
          y: rawContent.y,
          w: rawContent.width,
          h: rawContent.height,
          r: rawContent.x + rawContent.width,
          b: rawContent.y + rawContent.height,
        }
      : a;
    for (const c of info.chain.slice(1)) {
      if (/^(body|html)$/.test(c.tag)) continue;
      const g = gaps(probe, c),
        p = idx.parent(c),
        peers = p ? idx.kids(p).filter((v) => !v.out) : [],
        i = peers.indexOf(c);
      const prev = peers[i - 1],
        next = i >= 0 && peers[i + 1];
      const mediaScrubberBar = a.h <= 12 && a.w >= c.w * 0.8 && abs(g[2]) <= 2 && idx.kids(c).some((v) => v.media);
      const borders = [
        c.border[0] || (prev && prev.border[2] && abs(prev.b - c.y) <= 2),
        c.border[1],
        c.border[2] || (next && next.border[0] && abs(next.y - c.b) <= 2) || mediaScrubberBar,
        c.border[3],
      ];
      const pad = !a.bg && !a.border.some(Boolean) && !a.ctrl && !rawContent ? a.padding : [0, 0, 0, 0];
      const effG = g.map((gap, k) => gap + pad[k]);
      const edge = effG.findIndex(
        (gap, k) =>
          borders[k] &&
          gap >= -(k % 2 ? probe.w : probe.h) &&
          gap <= max(CAPTURE_FLOORS.intrusionMaxGapPx, c.padding[k] * 0.8),
      );
      if (edge < 0) continue;
      const clearancePx = effG[edge],
        oppositeGapPx = effG[(edge + 2) % 4];
      emit(
        "intrusion-collision",
        a,
        {
          edge: edges[edge],
          clearancePx,
          oppositeGapPx,
          asymmetryPx: oppositeGapPx - clearancePx,
          hostPaddingPx: c.padding[edge],
          elementWidthPx: a.w,
          elementHeightPx: a.h,
        },
        {
          mediaScrubberBar,
          escapedHost: min(...g) < 0,
          inCornerZone: min(g[0], g[2]) < 18 && min(g[1], g[3]) < 18 && a.w < c.w * 0.5 && c.h > 2.4 * a.h,
          isFullHostOverlay: a.w >= 0.7 * c.w && a.h >= 0.7 * c.h,
          isSmallBadgeDot: a.w <= 12 && a.h <= 12,
          insideControl: info.chain.slice(1).some(field),
        },
        c,
        a,
        c,
      );
      break;
    }
  }
  const track =
    a.role === "progressbar" ||
    a.tag === "progress" ||
    (a.bgAlpha >= 0.99 &&
      !info.parts.length &&
      a.w >= 45 &&
      a.h <= 18 &&
      a.w >= 5 * a.h &&
      (kids.some((k) => k.h >= 0.65 * a.h && k.w < a.w) || (!kids.length && max(...a.radius) >= 2)));
  const card =
    !/^(td|th|tr|tbody|table|thead|tfoot)$/.test(a.tag) &&
    a.border.every(Boolean) &&
    a.w >= 75 &&
    a.h >= 30 &&
    info.parts.length;
  if ((track || card || (a.ctrl && a.bg)) && a.y >= 2 && a.b < band.capH - 2) {
    const x = track ? a.r - 2 : cx(a),
      yOut = a.y - 1.5,
      yFill = track ? cy(a) : a.y + a.border[0] + 1,
      outside = sample(x, yOut),
      fill = sample(x, yFill);
    const pointCovered = (px, py) =>
      idx.panels.some(
        (v) => !info.chain.includes(v) && a.paintRank < v.paintRank && px >= v.x && px <= v.r && py >= v.y && py <= v.b,
      );
    const sampleOccluded = pointCovered(x, yOut) || pointCovered(x, yFill);
    let contrastRatio = ratio(lum(fill), lum(outside));
    if (a.border[0]) {
      const bw = min(3, max(1, a.border[0]));
      const yOffsets = bw > 1.2 ? [0.25, 0.75, bw - 0.25] : [0.25, 0.75];
      for (const frac of [0.2, 0.35, 0.5, 0.65, 0.8]) {
        const sx = a.x + a.w * frac;
        const outP = sample(sx, yOut);
        for (const dy of yOffsets) {
          contrastRatio = max(contrastRatio, ratio(lum(sample(sx, a.y + dy)), lum(outP)));
        }
      }
    }
    if (a.border[3] && a.x >= 2) {
      const bw = min(3, max(1, a.border[3]));
      const xOffsets = bw > 1.2 ? [0.25, 0.75, bw - 0.25] : [0.25, 0.75];
      for (const frac of [0.25, 0.5, 0.75]) {
        const sy = a.y + a.h * frac;
        const outP = sample(a.x - 1.5, sy);
        for (const dx of xOffsets) {
          contrastRatio = max(contrastRatio, ratio(lum(sample(a.x + dx, sy)), lum(outP)));
        }
      }
    }
    if (contrastRatio <= CAPTURE_FLOORS.surfaceContrastMaxRatio) {
      const labelMaxContrastRatio = max(0, ...info.parts.map((t) => t.ink?.contrast ?? 0));
      emit(
        "contrast-blend",
        a,
        {
          kind: "surface",
          surfaceKind: track ? "track" : card ? "card" : "control",
          contrastRatio: round(contrastRatio),
          labelMaxContrastRatio: round(labelMaxContrastRatio),
          surfaceRgbDiff: diff(fill, outside),
          surroundUniformityRatio: round(ratio(lum(sample(x, a.b + 1)), lum(outside))),
        },
        {
          hasShadow: a.shadow,
          isControlOrHeading: a.ctrl || a.isHeading,
          ...(sampleOccluded ? { occludedByOpaqueOverlay: true } : {}),
        },
      );
    }
  }
  if (!a.bg || a.w < 75 || a.h < 70 || max(...a.radius) < 6 || a.out) return;
  for (const sign of [-1, 1]) {
    const edge = sign < 0 ? a.x : a.r;
    const rail = idx.nodes.find((v) => {
      const gap = sign < 0 ? edge - v.r : v.x - edge;
      return (
        v.bg &&
        v.w >= 32 &&
        v.w <= a.w * 0.9 &&
        v.h >= a.h * 0.6 &&
        overlapY(a, v) >= 0.72 * min(a.h, v.h) &&
        gap >= -1 &&
        gap <= 4 &&
        !info.chain.includes(v) &&
        !idx.get(v).chain.includes(a)
      );
    });
    if (!rail) continue;
    const x = sign < 0 ? rail.r - 6 : rail.x + 6;
    for (const lower of [false, true]) {
      const radiusPx = a.radius[sign < 0 ? (lower ? 3 : 0) : lower ? 2 : 1];
      if (radiusPx < 6) continue;
      const y = lower ? a.b - 1 : a.y + 1,
        ref = sample(x, max(rail.y + 4, min(rail.b - 4, y)));
      const seamRgbDelta = diff(sample(edge - sign, y), ref);
      if (seamRgbDelta < CAPTURE_FLOORS.seamMinRgbDiff) continue;
      const gutterY = lower ? a.b + 2 : a.y - 2;
      const gutterRgbDiff =
        gutterY >= 0 && gutterY < band.capH ? diff(sample(edge - sign * 24, gutterY), ref) : seamRgbDelta;
      emit(
        "surface-seam",
        a,
        {
          side: sign < 0 ? "left" : "right",
          radiusPx,
          seamRgbDelta,
          gutterRgbDiff,
          railUniformityDiff: diff(ref, sample(x, cy(rail))),
        },
        { bottomCorner: lower },
        rail,
        { x: edge - radiusPx, y: y - radiusPx, width: 2 * radiusPx, height: 2 * radiusPx },
        rail,
      );
    }
  }
}

function mediaObjectBalance(idx, emit) {
  const isSquareThumb = (el) => {
    if (el.w < 32 || el.w > 64 || el.h < 32 || el.h > 64 || abs(el.w - el.h) > 8 || el.isFormControl)
      return false;
    const info = idx.get(el);
    if (el.icon || info.icons.length > 0) return true;
    if ((el.bg && el.bgAlpha > 0.02) || el.border.some(Boolean))
      return info.parts.length <= 1 && (info.parts[0]?.text.length ?? 0) <= 4;
    return false;
  };
  const isProgressTrack = (v) => {
    if (v.w < 16 || v.h < 2 || v.h > 20) return false;
    if (v.role === "progressbar" || v.tag === "progress") return true;
    if (idx.get(v).parts.length || v.w < 24 || v.h > 16 || v.w < 3 * v.h) return false;
    if (!((v.bg && v.bgAlpha > 0.04) || v.border.filter(Boolean).length >= 3)) return false;
    return (
      idx.kids(v).some((k) => k.bg && k.bgAlpha > 0.04 && k.h >= 0.6 * v.h) ||
      (v.h >= 2 && max(...v.radius) >= 1)
    );
  };
  const countTextRows = (boxes) => {
    if (!boxes.length) return 0;
    const sorted = [...boxes].sort((u, v) => u.y - v.y);
    let rows = 1,
      rowTop = sorted[0].y,
      rowBot = bottom(sorted[0]);
    for (let i = 1; i < sorted.length; i++) {
      const b = sorted[i],
        bBot = bottom(b);
      const ov = min(rowBot, bBot) - max(rowTop, b.y);
      if (ov > 0.4 * min(rowBot - rowTop, b.height)) {
        rowTop = min(rowTop, b.y);
        rowBot = max(rowBot, bBot);
      } else {
        rows++;
        rowTop = b.y;
        rowBot = bBot;
      }
    }
    return rows;
  };
  const candidates = [];
  for (const row of idx.nodes) {
    if (!row.flex || /^column/.test(row.flexDir || "")) continue;
    const flow = idx.kids(row).filter((c) => !c.out);
    if (flow.length < 2) continue;
    const starts = flow.length >= 3 && flow[0].w <= 28 && flow[0].h <= 28 ? [0, 1] : [0];
    let thumb = null,
      body = null;
    for (const i of starts) {
      const t = flow[i],
        b = flow[i + 1];
      if (
        t &&
        b &&
        isSquareThumb(t) &&
        !b.icon &&
        !b.isFormControl &&
        b.w >= 48 &&
        b.x >= t.r + 4 &&
        overlapY(t, b) > 0
      ) {
        thumb = t;
        body = b;
        break;
      }
    }
    if (!thumb || !body) continue;
    const visInBody = (box, owner) => {
      let cur = rect(box);
      for (const c of idx.get(owner).clips) {
        if (c !== body && !idx.get(c).chain.includes(body)) continue;
        cur = intersection(cur, c);
        if (!cur || cur.width <= 0 || cur.height <= 0) return null;
      }
      return cur;
    };
    const visTexts = [];
    for (const t of idx.get(body).parts) {
      if (t.owner.floatingLayerId !== body.floatingLayerId || idx.get(t.owner).flags.isAriaHidden) continue;
      const v = visInBody(t, t.owner);
      if (v) visTexts.push(v);
    }
    if (!visTexts.length) continue;
    const visTracks = [];
    const stack = [...idx.kids(body)];
    while (stack.length) {
      const v = stack.pop();
      if (v.floatingLayerId !== body.floatingLayerId || idx.get(v).flags.isAriaHidden) continue;
      if (isProgressTrack(v)) {
        const vb = visInBody(v, v);
        if (vb) visTracks.push(vb);
      } else {
        for (const k of idx.kids(v)) stack.push(k);
      }
    }
    const lineRowCount = countTextRows(visTexts);
    if (lineRowCount < 2 && !visTracks.length) continue;
    const bodyVis = union([...visTexts, ...visTracks]);
    if (!bodyVis) continue;
    const topOffsetPx = round(bodyVis.y - thumb.y);
    const centerOffsetPx = round(bodyVis.y + bodyVis.height / 2 - cy(thumb));
    const bottomOverhangPx = round(bodyVis.y + bodyVis.height - thumb.b);
    candidates.push({
      row,
      thumb,
      bodyVis,
      topOffsetPx,
      centerOffsetPx,
      bottomOverhangPx,
      thumbHeightPx: round(thumb.h),
      bodyVisHeightPx: round(bodyVis.height),
      lineRowCount,
      hasProgressBar: visTracks.length > 0,
    });
  }
  for (const item of candidates) {
    const p1 = idx.parent(item.row);
    const p2 = p1 ? idx.parent(p1) : null;
    const peers = candidates.filter((other) => {
      const op1 = idx.parent(other.row);
      const op2 = op1 ? idx.parent(op1) : null;
      const sameList = (p1 && op1 === p1) || (p2 && op1 !== p1 && op2 === p2);
      if (!sameList) return false;
      if (abs(other.thumb.w - item.thumb.w) > 6 || abs(other.thumb.h - item.thumb.h) > 6) return false;
      if (abs(other.thumb.x - item.thumb.x) > 8) return false;
      return other === item || overlapY(other.row, item.row) <= 2;
    });
    const hasPeerRows = peers.length >= 2;
    const refOffset =
      peers.length >= 3
        ? round(median(peers.map((p) => p.centerOffsetPx)))
        : peers.length === 2
          ? peers.find((p) => p !== item).centerOffsetPx
          : null;
    const peerCenterDriftPx = refOffset != null ? round(item.centerOffsetPx - refOffset) : 0;
    const peersCentered = refOffset != null && abs(refOffset) <= 2.5;
    emit(
      "media-object-balance",
      item.row,
      {
        kind: "media-object-balance",
        topOffsetPx: item.topOffsetPx,
        centerOffsetPx: item.centerOffsetPx,
        bottomOverhangPx: item.bottomOverhangPx,
        peerCenterDriftPx,
        peerMedianCenterOffsetPx: refOffset,
        peerCount: peers.length,
        thumbHeightPx: item.thumbHeightPx,
        bodyVisHeightPx: item.bodyVisHeightPx,
        lineRowCount: item.lineRowCount,
      },
      {
        isTopAligned: abs(item.topOffsetPx) <= 4,
        hasPeerRows,
        peersCentered,
        hasProgressBar: item.hasProgressBar,
      },
      item.row,
      union([item.thumb, item.bodyVis]),
    );
  }
}
