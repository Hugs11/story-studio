// Calculs purs de la forme d'onde : pics (min/max par fenêtre) -> colonnes, pixels <-> secondes, zoom.
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 200;
const SAMPLE_SCALE = 32768;

export const clampZoom = (zoom) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));

/** Zoom après un cran de molette (échelle exponentielle : le même geste grossit de la même proportion). */
export function zoomAfterWheel(zoom, deltaY) {
  return clampZoom(zoom * Math.exp(-deltaY * 0.0025));
}

/**
 * Minimum et maximum (-1..1) des fenêtres qui couvrent la colonne `[startSec, endSec)`.
 * @param {{ windows: Int16Array, count: number, windowSeconds: number }} peaks
 */
export function columnExtent(peaks, startSec, endSec) {
  if (!peaks?.count) return { min: 0, max: 0 };
  // Colonne plus étroite qu'une fenêtre de pics (10 ms ; zoom fort ou son court) : toutes les colonnes d'une même
  // fenêtre avaient la même hauteur, d'où des marches. L'enveloppe est interpolée entre les
  // centres des deux fenêtres voisines : continue, sans détail inventé au-delà des pics.
  if (endSec - startSec < peaks.windowSeconds) return interpolatedExtent(peaks, (startSec + endSec) / 2);
  const first = Math.min(peaks.count - 1, Math.max(0, Math.floor(startSec / peaks.windowSeconds)));
  const last = Math.min(peaks.count - 1, Math.max(first, Math.ceil(endSec / peaks.windowSeconds) - 1));
  let min = 0;
  let max = 0;
  for (let index = first; index <= last; index += 1) {
    const low = peaks.windows[index * 2];
    const high = peaks.windows[index * 2 + 1];
    if (low < min) min = low;
    if (high > max) max = high;
  }
  return { min: min / SAMPLE_SCALE, max: max / SAMPLE_SCALE };
}

/** Enveloppe à l'instant `centerSec`, linéaire entre les centres des fenêtres voisines (bornée aux extrémités). */
function interpolatedExtent(peaks, centerSec) {
  const position = Math.max(0, centerSec / peaks.windowSeconds - 0.5);
  const left = Math.min(peaks.count - 1, Math.floor(position));
  const right = Math.min(peaks.count - 1, left + 1);
  const weight = right === left ? 0 : position - left;
  const mix = (offset) => peaks.windows[left * 2 + offset] * (1 - weight) + peaks.windows[right * 2 + offset] * weight;
  return { min: Math.min(0, mix(0)) / SAMPLE_SCALE, max: Math.max(0, mix(1)) / SAMPLE_SCALE };
}

/** Seconde sous la colonne `x` d'une fenêtre de visée défilée de `scrollLeft` pixels. */
export function timeAtPixel(x, scrollLeft, pixelsPerSecond, duration) {
  if (!(pixelsPerSecond > 0)) return 0;
  return Math.min(Math.max(0, (scrollLeft + x) / pixelsPerSecond), duration);
}

/** `scrollLeft` qui garde `time` sous la colonne `x` après un changement de zoom. */
export function scrollForAnchor(time, x, pixelsPerSecond, viewportWidth, totalWidth) {
  const wanted = time * pixelsPerSecond - x;
  return Math.min(Math.max(0, wanted), Math.max(0, totalWidth - viewportWidth));
}

/** Vitesse en px/s dans les 40 derniers pixels et au-delà, symétrique aux deux bords. */
export function edgeSpeed(x, width) {
  const margin = Math.min(40, width / 2);
  const depth = Math.max(0, margin - Math.min(x, width - x));
  if (!depth) return 0;
  return Math.sign(x - width / 2) * Math.min(1200, depth * 15);
}

/** Arrêt au bout du son, même si la ligne de temps comporte du vide après le montage. */
export function dragScroll(left, x, width, end, seconds) {
  const speed = edgeSpeed(x, width);
  if (speed < 0) return Math.max(0, left + speed * seconds);
  return Math.max(left, Math.min(end - width, left + speed * seconds));
}
