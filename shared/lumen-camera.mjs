// Viewport and camera interpolation adapted from Lumen's CanvasEngine.ts and cameraMotion.ts.
const minZoom = 0.1;
const maxZoom = 3;

export function zoomAtPoint(view, point, zoom) {
  zoom = Math.min(maxZoom, Math.max(minZoom, zoom));
  const ratio = zoom / view.zoom;
  return { zoom, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio };
}

export function centerOn(box, size, zoom) {
  return {
    zoom,
    x: size.width / 2 - (box.x + box.w / 2) * zoom,
    y: size.height / 2 - (box.y + box.h / 2) * zoom,
  };
}

export function fitToBounds(box, size, padding = 42) {
  const zoom = Math.max(minZoom, Math.min(1, (size.width - padding * 2) / box.w, (size.height - padding * 2) / box.h));
  return centerOn(box, size, zoom);
}

export function interpolateViewport(from, to, progress) {
  const ratio = Math.log(to.zoom / from.zoom);
  const mix = Math.abs(ratio) < 1e-6 ? progress : Math.expm1(ratio * progress) / Math.expm1(ratio);
  return {
    x: from.x + (to.x - from.x) * mix,
    y: from.y + (to.y - from.y) * mix,
    zoom: from.zoom * Math.exp(ratio * progress),
  };
}
