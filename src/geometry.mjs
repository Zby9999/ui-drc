// DOM uses w/h, public geometry uses width/height. All coordinates are CSS px.
export const rect = ({ x, y, width, height, w, h }) => ({ x, y, width: width ?? w, height: height ?? h });
export const right = (a) => a.x + (a.width ?? a.w);
export const bottom = (a) => a.y + (a.height ?? a.h);
export const overlapX = (a, b) => Math.min(right(a), right(b)) - Math.max(a.x, b.x);
export const overlapY = (a, b) => Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y);
export const overlaps = (a, b, pad = 0) => overlapX(a, b) > -pad && overlapY(a, b) > -pad;
export const intersection = (a, b) =>
  overlaps(a, b)
    ? { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), width: overlapX(a, b), height: overlapY(a, b) }
    : null;
export function union(boxes) {
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((a) => a.x)),
    y = Math.min(...boxes.map((a) => a.y));
  return { x, y, width: Math.max(...boxes.map(right)) - x, height: Math.max(...boxes.map(bottom)) - y };
}
export function overlapRatio(a, b) {
  const i = intersection(a, b),
    { width, height } = rect(a);
  return i ? (i.width * i.height) / (width * height) : 0;
}
export const clampToViewport = (a, width, height) => intersection(a, { x: 0, y: 0, width, height });
export const translate = (a, x, y) => ({ ...rect(a), x: a.x + x, y: a.y + y });
export const toDocument = (a, { docOriginX = 0, docOriginY = 0 }) => translate(a, docOriginX, docOriginY);

// Output in physical pixels. No image or renderer dependency.
export function layoutLoupeStrip(crops) {
  const tiles = crops.slice(0, 3).map((crop, i) => {
    const { width, height } = rect(crop);
    const scale = Math.min(2, 240 / width, 228 / height);
    return { x: 256 * i + 8, y: 30, width: Math.round(width * scale), height: Math.round(height * scale), scale };
  });
  return { width: tiles.length * 256, height: tiles.length ? 264 : 0, tiles };
}
