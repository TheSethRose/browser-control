// The toolbar icon with a small dot in the top-right corner: an agent is waiting for the user's approval.

export const DOT_COLOR = "#f97316";

/** Dot centre and radius for a square icon of `size` px, plus the clear ring that keeps it readable on the icon. */
export function dotGeometry(size) {
  const r = Math.max(2.5, size * 0.21);
  return { cx: size - r, cy: r, r, ring: Math.max(1, size * 0.07) };
}

/** `{size: path}` in, `{size: ImageData}` out, for chrome.action.setIcon({ imageData }). */
export async function dottedIcon(paths, load = loadBitmap) {
  const out = {};
  for (const [key, path] of Object.entries(paths)) {
    const size = Number(key);
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(await load(path), 0, 0, size, size);
    const { cx, cy, r, ring } = dotGeometry(size);
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(cx, cy, r + ring, 0, 2 * Math.PI);
    ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = DOT_COLOR;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fill();
    out[key] = ctx.getImageData(0, 0, size, size);
  }
  return out;
}

async function loadBitmap(path) {
  const res = await fetch(chrome.runtime.getURL(path));
  return createImageBitmap(await res.blob());
}
