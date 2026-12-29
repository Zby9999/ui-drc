// In-page DOM collector & stable semantic CSS selector generator.
// 100% framework-agnostic: zero hardcoded app classes or selectors.

/**
 * Single owner of physical visual-hiding detection (sr-only / screen-reader clips).
 * Covers:
 *  (a) zero-area CSS `clip: rect(t, r, b, l)` (r <= l || b <= t),
 *  (b) near-total `clip-path: inset(...)` (opposite percentage sum >= 99%),
 *  (c) tiny clipped sr-only strip (`<= 2x2`, or out-of-flow `w <= 2`) with `overflow-x: hidden|clip`.
 */
export function isVisuallyHiddenSrOnly(rect, style) {
  const w = rect?.w ?? rect?.width ?? 0;
  const h = rect?.h ?? rect?.height ?? 0;
  const clip = String(style?.clip || "").trim();
  const rectMatch = clip.match(/^rect\(\s*([^,\s)]+)[,\s]+([^,\s)]+)[,\s]+([^,\s)]+)[,\s]+([^,\s)]+)\s*\)$/i);
  if (rectMatch) {
    const [t, r, b, l] = rectMatch.slice(1).map((v) => (/^auto$/i.test(v) ? NaN : parseFloat(v)));
    if ((!Number.isNaN(r) && !Number.isNaN(l) && r <= l) || (!Number.isNaN(b) && !Number.isNaN(t) && b <= t)) {
      return true;
    }
  }
  const clipPath = String(style?.clipPath || "").trim();
  const insetMatch = clipPath.match(/^inset\(\s*([^)]+)\s*\)$/i);
  if (insetMatch) {
    const tokens = insetMatch[1]
      .split(/\bround\b/i)[0]
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length >= 1 && tokens.length <= 4) {
      const pct = (tok) => {
        if (tok.endsWith("%")) return parseFloat(tok);
        const n = parseFloat(tok);
        return Number.isFinite(n) && n >= 0 ? 0 : NaN;
      };
      const [a, b = a, c = a, d = b] = tokens.map(pct);
      if (a + c >= 99 || b + d >= 99) return true;
    }
  }
  const ovX = style?.overflowX || style?.overflow || "";
  const isOutOfFlow = /^(absolute|fixed)$/i.test(style?.position || "");
  if (((w <= 2 && h <= 2) || (isOutOfFlow && w <= 2)) && (ovX === "hidden" || ovX === "clip")) {
    return true;
  }
  return false;
}

/**
 * Runs inside Chromium via page.evaluate(collectDom, options).
 * Coordinates are returned in capture-frame CSS pixels (relative to originX, originY),
 * alongside document coordinates (docX, docY) for cross-band deduplication.
 */
export function collectDomInPage(opts = {}) {
  const originX = opts.originX || 0;
  const originY = opts.originY || 0;
  const capW = opts.capW || window.innerWidth;
  const capH = opts.capH || window.innerHeight;
  const scrollX = window.scrollX || 0;
  const scrollY = window.scrollY || 0;
  const isFullPage = Boolean(opts.fullPage);
  const scopeRoot = opts.scopeSelector ? document.querySelector(opts.scopeSelector) : null;

  const nodes = [];
  const map = new Map();
  const contexts = new Map([[-1, []]]);

  // Convert viewport client rect -> capture-local rect
  const toCapRect = ({ x, y, width: w, height: h }) => {
    const docX = x + scrollX;
    const docY = y + scrollY;
    const lx = isFullPage ? docX - originX : x - originX;
    const ly = isFullPage ? docY - originY : y - originY;
    return { x: lx, y: ly, w, h, r: lx + w, b: ly + h, docX, docY };
  };

  const intersectsCap = (a) => a.r > 0 && a.b > 0 && a.x < capW && a.y < capH && a.w > 0 && a.h > 0;

  function isUnique(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  }

  function escapeAttr(val) {
    return String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  // Stable semantic selector priority:
  // 1. Unique #id
  // 2. Unique [data-testid="..."]
  // 3. Unique tag[aria-label="..."]
  // 4. Short unique structural path anchored at nearest #id / [data-testid] / landmark tag
  function stableSelector(el) {
    if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id)) {
      const s = "#" + CSS.escape(el.id);
      if (isUnique(s)) return s;
    }
    const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
    if (testId) {
      const s = `[data-testid="${escapeAttr(testId)}"]`;
      if (isUnique(s)) return s;
    }
    const aria = el.getAttribute("aria-label")?.trim();
    if (aria && aria.length <= 48) {
      const s = `${el.localName}[aria-label="${escapeAttr(aria)}"]`;
      if (isUnique(s)) return s;
    }
    const parts = [];
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.id && /^[A-Za-z_][\w-]*$/.test(cur.id)) {
        const s = "#" + CSS.escape(cur.id);
        if (isUnique(s)) {
          parts.unshift(s);
          break;
        }
      }
      const cTestId = cur.getAttribute("data-testid");
      if (cTestId) {
        const s = `[data-testid="${escapeAttr(cTestId)}"]`;
        if (isUnique(s)) {
          parts.unshift(s);
          break;
        }
      }
      let seg = cur.localName;
      if (cur === document.body || cur === document.documentElement) {
        parts.unshift(seg);
        break;
      }
      const parent = cur.parentElement;
      if (parent && parent.childElementCount > 1) {
        const sameTag = [...parent.children].filter((ch) => ch.localName === cur.localName);
        if (sameTag.length > 1) {
          seg += `:nth-of-type(${sameTag.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(seg);
      const candidate = parts.join(" > ");
      if (parts.length >= 2 && isUnique(candidate)) return candidate;
    }
    return parts.join(" > ");
  }

  const rgbHex = (s) =>
    s.replace(
      /^rgb\((\d+), (\d+), (\d+)\)$/,
      (_, r, g, b) => "#" + [r, g, b].map((c) => Number(c).toString(16).padStart(2, "0")).join(""),
    );

  const hasOpaqueColor = (c) => {
    if (!c || c === "transparent") return false;
    const m = c.match(/rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/);
    return m ? parseFloat(m[1]) > 0.02 : true;
  };

  // Keep in sync with exported isVisuallyHiddenSrOnly (collectDomInPage is serialized via page.evaluate).
  const isVisuallyHidden = (rect, style) => {
    const w = rect?.w ?? rect?.width ?? 0;
    const h = rect?.h ?? rect?.height ?? 0;
    const clip = String(style?.clip || "").trim();
    const rectMatch = clip.match(/^rect\(\s*([^,\s)]+)[,\s]+([^,\s)]+)[,\s]+([^,\s)]+)[,\s]+([^,\s)]+)\s*\)$/i);
    if (rectMatch) {
      const [t, r, b, l] = rectMatch.slice(1).map((v) => (/^auto$/i.test(v) ? NaN : parseFloat(v)));
      if ((!Number.isNaN(r) && !Number.isNaN(l) && r <= l) || (!Number.isNaN(b) && !Number.isNaN(t) && b <= t)) {
        return true;
      }
    }
    const clipPath = String(style?.clipPath || "").trim();
    const insetMatch = clipPath.match(/^inset\(\s*([^)]+)\s*\)$/i);
    if (insetMatch) {
      const tokens = insetMatch[1]
        .split(/\bround\b/i)[0]
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      if (tokens.length >= 1 && tokens.length <= 4) {
        const pct = (tok) => {
          if (tok.endsWith("%")) return parseFloat(tok);
          const n = parseFloat(tok);
          return Number.isFinite(n) && n >= 0 ? 0 : NaN;
        };
        const [ta, tb = ta, tc = ta, td = tb] = tokens.map(pct);
        if (ta + tc >= 99 || tb + td >= 99) return true;
      }
    }
    const ovX = style?.overflowX || style?.overflow || "";
    const isOutOfFlow = /^(absolute|fixed)$/i.test(style?.position || "");
    if (((w <= 2 && h <= 2) || (isOutOfFlow && w <= 2)) && (ovX === "hidden" || ovX === "clip")) {
      return true;
    }
    return false;
  };

  let nextTextNodeId = 1;
  const sides = ["Top", "Right", "Bottom", "Left"];
  const corners = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"];

  for (const el of document.querySelectorAll("*")) {
    if (el.ownerSVGElement) continue;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const rawRect = el.getBoundingClientRect();
    const a = toCapRect(rawRect);
    if (!intersectsCap(a)) continue;

    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || parseFloat(s.opacity) <= 0.01) continue;

    const tag = el.localName;
    const role = el.getAttribute("role");
    const n = nodes.length;

    let parent = el.parentElement;
    while (parent && !map.has(parent)) parent = parent.parentElement;
    const p = map.get(parent);
    const par = p != null ? nodes[p] : undefined;

    const out = /^(absolute|fixed)$/.test(s.position);
    const ctrl =
      /^(button|summary)$/.test(tag) ||
      /^(button|tab|switch|menuitem|option|link)$/.test(role || "") ||
      (tag === "a" && el.hasAttribute("href"));
    const isFormControl =
      (tag === "input" && el.type !== "hidden") ||
      /^(select|textarea)$/.test(tag) ||
      /^(textbox|spinbutton|combobox|searchbox|slider)$/.test(role || "");
    const pseudoIcon =
      !ctrl &&
      !isFormControl &&
      el.childElementCount === 0 &&
      !el.textContent?.trim() &&
      a.w >= 4 &&
      a.w <= 48 &&
      a.h >= 4 &&
      a.h <= 48 &&
      ["before", "after"].some((k) => {
        const ps = getComputedStyle(el, "::" + k);
        if (["none", "normal"].includes(ps.content)) return false;
        const pw = parseFloat(ps.width) || 0;
        const ph = parseFloat(ps.height) || 0;
        const pBorder =
          (parseFloat(ps.borderTopWidth) || 0) +
          (parseFloat(ps.borderRightWidth) || 0) +
          (parseFloat(ps.borderBottomWidth) || 0) +
          (parseFloat(ps.borderLeftWidth) || 0);
        return pw > 0 || ph > 0 || pBorder > 0 || hasOpaqueColor(ps.backgroundColor) || ps.backgroundImage !== "none";
      });
    const icon = /^(svg|img|canvas)$/.test(tag) || role === "img" || pseudoIcon;

    const border = sides.map((k) => {
      const w = parseFloat(s["border" + k + "Width"]);
      const st = s["border" + k + "Style"];
      const col = s["border" + k + "Color"];
      return w > 0 && st !== "none" && st !== "hidden" && hasOpaqueColor(col) ? w : 0;
    });
    const padding = sides.map((k) => parseFloat(s["padding" + k]) || 0);
    const radius = corners.map((k) => parseFloat(s["border" + k + "Radius"]) || 0);
    const bg = hasOpaqueColor(s.backgroundColor) || s.backgroundImage !== "none";

    const texts = [];
    for (const child of el.childNodes) {
      if (child.nodeType !== 3 || !child.textContent || !child.textContent.trim()) continue;
      const str = child.textContent;
      const startIdx = str.search(/\S/);
      const endIdx = str.trimEnd().length;
      if (startIdx < 0 || endIdx <= startIdx) continue;
      const range = document.createRange();
      range.setStart(child, startIdx);
      range.setEnd(child, endIdx);
      const tNodeId = nextTextNodeId++;
      const cleanStr = str.trim().slice(0, 80);
      const rawBoxes = [...range.getClientRects()].map(toCapRect).filter((b) => b.w > 0 && b.h > 0);
      // Keep boxes if at least one line of this text node intersects the capture area
      if (!rawBoxes.some(intersectsCap)) continue;
      for (const t of rawBoxes) {
        texts.push({ ...t, textNodeId: tNodeId, text: cleanStr });
      }
    }

    const lineClamp = parseInt(s.webkitLineClamp || s.lineClamp || "0", 10) || 0;
    const isHeading = /^h[1-6]$/.test(tag) || el.closest("h1,h2,h3,h4,h5,h6") !== null;
    const isSrOnly = isVisuallyHidden(a, s);

    const isTopLayer = el.matches(":modal,:popover-open");
    const hasBackdropFilter = s.backdropFilter !== "none" && !!s.backdropFilter;
    const alpha = /^(rgba|hsla)|\//.test(s.backgroundColor)
      ? s.backgroundColor.match(/(?:,|\/)\s*([.\d]+)\)$/)?.[1]
      : null;
    const bgAlpha = Math.max(s.backgroundImage !== "none" ? 0.85 : 0, Number(alpha ?? 1)) * Number(s.opacity);
    const isBackdropScrimCandidate =
      out &&
      !/^(html|body)$/.test(tag) &&
      !texts.length &&
      Math.min(rawRect.right, innerWidth) - Math.max(rawRect.left, 0) >= innerWidth * 0.7 &&
      Math.min(rawRect.bottom, innerHeight) - Math.max(rawRect.top, 0) >= innerHeight * 0.7 &&
      (bgAlpha >= 0.15 || hasBackdropFilter);
    const positioned = s.position !== "static";
    const z = (positioned || par?.flex) && s.zIndex !== "auto" ? Number(s.zIndex) : null;
    const pinned = /^(fixed|sticky)$/.test(s.position);
    const pointerNone = s.pointerEvents === "none";
    const ariaHidden = el.closest('[aria-hidden="true"]') !== null;
    const insideCtrl = Boolean(par && (par.ctrl || par.insideCtrl));
    const isCoveringRelativeDrawer =
      s.position === "relative" &&
      z > 0 &&
      !ctrl &&
      !isFormControl &&
      bgAlpha >= 0.95 &&
      s.boxShadow !== "none" &&
      a.w >= 120 &&
      a.h >= 120 &&
      !ariaHidden &&
      !pointerNone &&
      !insideCtrl;
    const floating =
      isTopLayer ||
      pinned ||
      isBackdropScrimCandidate ||
      /^(menu|dialog|alertdialog|listbox|tooltip)$/.test(role) ||
      (out && z > 0) ||
      (out && bgAlpha >= 0.5 && s.boxShadow !== "none" && !ariaHidden && !pointerNone && !insideCtrl) ||
      isCoveringRelativeDrawer;
    const createsSC =
      !par ||
      isTopLayer ||
      pinned ||
      z !== null ||
      Number(s.opacity) < 1 ||
      s.transform !== "none" ||
      s.filter !== "none" ||
      hasBackdropFilter ||
      s.isolation === "isolate" ||
      s.clipPath !== "none" ||
      s.mixBlendMode !== "normal" ||
      /paint|layout|strict|content/.test(s.contain);
    // Flatten non-context descendants into the containing Appendix E bucket.
    const context = isTopLayer ? -1 : (par?.scId ?? -1);
    const scId = createsSC ? n : context;
    const bucket = isTopLayer ? 4 : z < 0 ? 0 : z > 0 ? 3 : positioned || createsSC || par?.positionedFlow ? 2 : 1;
    contexts.get(context).push({ n, bucket, z: z ?? 0 });
    if (createsSC) contexts.set(n, []);
    const svgText = tag === "svg" && a.w <= 64 && a.h <= 64 && el.querySelector("text");
    const waive = el.getAttribute("data-drc-waive");
    const splitShadowLayers = (str) => {
      if (!str || str === "none") return [];
      const layers = [];
      let depth = 0,
        start = 0;
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if (ch === "," && depth === 0) {
          layers.push(str.slice(start, i));
          start = i + 1;
        }
      }
      layers.push(str.slice(start));
      return layers;
    };
    const shadows = splitShadowLayers(s.boxShadow)
      .filter((layer) => !/\binset\b/i.test(layer))
      .flatMap((layer) =>
        [...layer.matchAll(/(-?[.\d]+)px (-?[.\d]+)px ([.\d]+)px (-?[.\d]+)px/g)].map((m) =>
          m.slice(1).map(Number),
        ),
      );
    const hasMaskFade =
      (s.maskImage !== "none" && /gradient/i.test(s.maskImage)) ||
      (s.webkitMaskImage !== "none" && /gradient/i.test(s.webkitMaskImage));
    const fixedNegativeInset =
      s.position === "fixed" &&
      ((s.left !== "auto" && parseFloat(s.left) < -1) || (s.right !== "auto" && parseFloat(s.right) < -1));
    const rotMatch = s.transform !== "none" ? s.transform.match(/matrix\([^,]+,\s*(-?[\d.]+)/) : null;
    const hasRotation =
      (!!s.rotate && s.rotate !== "none" && Math.abs(parseFloat(s.rotate)) > 0.01) ||
      (!!rotMatch && Math.abs(parseFloat(rotMatch[1])) > 0.01);
    let hitCoveredByNonDescendant = false;
    let hitOccludedOpaque = false;
    if (!/^(html|body)$/.test(tag) && (texts.length > 0 || ctrl || border.every(Boolean))) {
      const vl = Math.max(0, rawRect.left);
      const vt = Math.max(0, rawRect.top);
      const vr = Math.min(innerWidth, rawRect.right);
      const vb = Math.min(innerHeight, rawRect.bottom);
      if (vr - vl >= 4 && vb - vt >= 4) {
        const pts = [
          [vl + (vr - vl) * 0.25, vt + (vb - vt) * 0.5],
          [vl + (vr - vl) * 0.5, vt + (vb - vt) * 0.5],
          [vl + (vr - vl) * 0.75, vt + (vb - vt) * 0.5],
        ];
        let coveredAll = true;
        let opaqueAll = true;
        for (const [px, py] of pts) {
          const stack = document.elementsFromPoint(px, py);
          let hasNonDescAbove = false;
          let hasOpaqueAbove = false;
          for (const top of stack) {
            if (top === el || el.contains(top)) break;
            if (top.contains(el)) continue;
            hasNonDescAbove = true;
            const ts = getComputedStyle(top);
            const tOp = parseFloat(ts.opacity);
            if (tOp >= 0.85) {
              const tTag = top.localName;
              const tAlphaMatch = /^(rgba|hsla)|\//.test(ts.backgroundColor)
                ? ts.backgroundColor.match(/(?:,|\/)\s*([.\d]+)\)$/)?.[1]
                : null;
              const tBgAlpha = Math.max(ts.backgroundImage !== "none" ? 0.85 : 0, Number(tAlphaMatch ?? 1)) * tOp;
              if (tBgAlpha >= 0.85 || /^(img|video|canvas)$/.test(tTag)) {
                hasOpaqueAbove = true;
                break;
              }
            }
          }
          if (!hasNonDescAbove) coveredAll = false;
          if (!hasOpaqueAbove) opaqueAll = false;
          if (!coveredAll && !opaqueAll) break;
        }
        hitCoveredByNonDescendant = coveredAll;
        hitOccludedOpaque = opaqueAll;
      }
    }

    nodes.push({
      scId,
      positionedFlow: !createsSC && bucket === 2,
      isTopLayer,
      bgAlpha,
      opacity: Number(s.opacity),
      hitCoveredByNonDescendant,
      hitOccludedOpaque,
      hasBackdropFilter,
      isBackdropScrimCandidate,
      floatingLayerId: floating ? n : (par?.floatingLayerId ?? 0),
      waiveAttr: waive == null ? null : waive.split(/[,\s]+/).filter(Boolean),
      waiveReason: el.getAttribute("data-drc-reason"),
      svgTextRect: svgText ? toCapRect(svgText.getBoundingClientRect()) : null,
      lineRects:
        ctrl && s.display === "inline" ? [...el.getClientRects()].map(toCapRect).filter((v) => v.w && v.h) : null,
      shadows,
      outline: s.outlineStyle === "none" ? 0 : parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset),
      imageBackground: s.backgroundImage !== "none",
      media: /^(video|audio)$/.test(tag) || /\b(play|video|audio)\b/i.test(el.getAttribute("aria-label") || ""),
      display: s.display,

      ...a,
      n,
      p,
      tag,
      role,
      ariaLabel: el.getAttribute("aria-label")?.slice(0, 64) || null,
      selector: stableSelector(el),
      out,
      ctrl,
      isFormControl,
      fieldSurface: false,
      icon,
      pseudoIcon,
      border,
      padding,
      radius,
      bg,
      texts,
      textSample: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 64),
      children: [],
      fontWeight: Number(s.fontWeight),
      font: parseFloat(s.fontSize) || 14,
      lineHeight: parseFloat(s.lineHeight) || (parseFloat(s.fontSize) || 14) * 1.2,
      flex: /flex|grid/.test(s.display),
      flexDir: s.flexDirection,
      justify: s.justifyContent,
      alignItems: s.alignItems,
      justifyItems: s.justifyItems,
      align: s.textAlign,
      color: s.webkitTextFillColor || s.color,
      colorHex: rgbHex(s.color),
      bgHex: s.backgroundColor !== "rgba(0, 0, 0, 0)" ? rgbHex(s.backgroundColor) : null,
      borderTopHex: border[0] ? rgbHex(s.borderTopColor) : null,
      gradient: s.backgroundClip === "text" || s.webkitBackgroundClip === "text",
      clip: ["hidden", "clip", "auto", "scroll"].includes(s.overflowX),
      clipY: ["hidden", "clip", "auto", "scroll"].includes(s.overflowY),
      clipStrictY: ["hidden", "clip"].includes(s.overflowY),
      scrollX: ["auto", "scroll"].includes(s.overflowX),
      scrollY: ["auto", "scroll"].includes(s.overflowY),
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      lineClamp,
      isHeading,
      isSrOnly,
      pointerNone,
      ariaHidden,
      insideCtrl,
      ...(opts.scopeSelector ? { inScope: Boolean(scopeRoot && scopeRoot.contains(el)) } : {}),
      ellipsis: s.textOverflow === "ellipsis",
      disabled:
        el.matches(":disabled,[aria-disabled=true]") || Boolean(par?.disabled) || parseFloat(s.opacity) < 0.55,
      shadow: s.boxShadow !== "none",
      textShadow: s.textShadow !== "none",
      hasMaskFade,
      fixedNegativeInset,
      hasRotation,
      position: s.position,
      anchor: map.get(el.offsetParent),
      pseudo: ["before", "after"].some(
        (k) => !["none", "normal"].includes(getComputedStyle(el, "::" + k).content),
      ),
    });
    if (par) par.children.push(n);
    map.set(el, n);
  }

  const formCtrlCount = new Int32Array(nodes.length);
  const minFormCtrlDepth = new Int32Array(nodes.length).fill(999);
  const hasFieldSurfaceDesc = new Uint8Array(nodes.length);
  const nonFieldContainerTag =
    /^(html|body|main|header|footer|nav|aside|section|article|details|fieldset|dialog|table|thead|tbody|tfoot|tr|td|th|ul|ol|menu)$/;
  const nonFieldContainerRole =
    /^(dialog|alertdialog|navigation|banner|main|complementary|contentinfo|region|table|grid|list|menu|menubar|toolbar|tablist)$/;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const a = nodes[i];
    if (a.isFormControl && !a.isSrOnly) {
      formCtrlCount[i] += 1;
      minFormCtrlDepth[i] = 0;
    } else if (
      !a.ctrl &&
      !a.isSrOnly &&
      !nonFieldContainerTag.test(a.tag) &&
      !nonFieldContainerRole.test(a.role || "") &&
      a.h >= 18 &&
      a.h <= 64 &&
      a.w >= 24 &&
      a.w <= 480 &&
      formCtrlCount[i] >= 1 &&
      formCtrlCount[i] <= 2 &&
      minFormCtrlDepth[i] <= 3 &&
      !hasFieldSurfaceDesc[i] &&
      ((a.bg && a.bgAlpha > 0.02) || a.border.filter(Boolean).length >= 3)
    ) {
      a.fieldSurface = true;
    }
    if (a.p != null) {
      formCtrlCount[a.p] += formCtrlCount[i];
      if (minFormCtrlDepth[i] + 1 < minFormCtrlDepth[a.p]) {
        minFormCtrlDepth[a.p] = minFormCtrlDepth[i] + 1;
      }
      if (a.fieldSurface || hasFieldSurfaceDesc[i]) hasFieldSurfaceDesc[a.p] = 1;
    }
  }

  let rank = 0;
  function paint(id) {
    const entries = contexts.get(id);
    if (!entries) return;
    entries.sort((a, b) => a.bucket - b.bucket || a.z - b.z || a.n - b.n);
    for (const { n } of entries) {
      nodes[n].paintRank = rank++;
      paint(n);
    }
  }
  paint(-1);
  return nodes;
}

// Diagnostic only. Compare each center against the browser's hit-test stack.
export async function debugComparePaintOrderVsHitTest(page) {
  const nodes = await page.evaluate(collectDomInPage);
  return page.evaluate((nodes) => {
    const lookup = new Map(nodes.map((n) => [document.querySelector(n.selector), n]));
    const errors = [];
    for (const a of nodes) {
      const stack = document
        .elementsFromPoint(a.x + a.w / 2, a.y + a.h / 2)
        .map((el) => lookup.get(el))
        .filter(Boolean);
      if (stack.some((n) => n.paintRank > stack[0].paintRank)) errors.push(a.selector);
    }
    return errors;
  }, nodes);
}
