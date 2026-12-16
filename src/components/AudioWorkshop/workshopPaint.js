// Dessin des formes d'onde de l'atelier (maquette : `drawRuler`, `drawNeedle`, `drawSrc`, `drawTl`,
// `drawBlock`). Fonctions de dessin seules : la vue arrive en `{ width, height, scrollLeft, pixelsPerSecond }`,
// les positions en secondes.
import { columnExtent } from './waveformMath.js';
import { LANE_HEIGHT, RULER_HEIGHT, formatSpan, laneGeometry, isCompact } from './workshopTimeline.js';
import { coveredFade, fadeHandleY, fadeZones, gainText, handlePositions, hasFadeHandles, hasLevelLine, levelFrame, sameFade } from './workshopLevels.js';

const DARK_PALETTE = {
  dark: true,
  bg: '#1e1e27', rulerBg: '#18181f', lane: '#1a1a22', laneAlt: '#1d1d26', border: '#2a2a36',
  tick: '#4A4A60', rulerText: '#9593B0', waveRest: '#b9b7cc', needle: '#f2efff', needleIdle: '#8a88a0',
  fade: '#ddd9f2', accent: '#b3a8ee', select: '#f2efff', warn: '#e6c84a', snap: '#f2c94c',
  danger: '#e35a58', covered: 'rgba(227,90,88,.38)', text: '#ddd9f2', flagText: '#17111f', dim: '#0a0a0e',
  tracks: ['#A79BEA', '#E3AE7E', '#8CC3FF', '#5CC8BE'],
};

export function readCanvasPalette(element) {
  const style = getComputedStyle(element);
  const read = (name, fallback) => style.getPropertyValue('--aw-' + name).trim() || fallback;
  const cv = (name, fallback) => read('cv-' + name, fallback);
  const dark = DARK_PALETTE;
  const bg = cv('bg', dark.bg);
  return {
    dark: bg.toLowerCase() === dark.bg,
    bg, rulerBg: cv('ruler-bg', dark.rulerBg), lane: cv('lane', dark.lane), laneAlt: cv('lane-alt', dark.laneAlt),
    border: cv('border', dark.border), tick: cv('tick', dark.tick), rulerText: cv('ruler-text', dark.rulerText),
    waveRest: cv('wave-rest', dark.waveRest), needle: cv('needle', dark.needle), needleIdle: cv('needle-idle', dark.needleIdle),
    fade: cv('fade', dark.fade), accent: cv('accent', dark.accent), select: cv('select', dark.select),
    warn: cv('warn', dark.warn), snap: cv('snap', dark.snap), danger: cv('danger', dark.danger),
    text: cv('text', dark.text), flagText: cv('flag-text', dark.flagText), dim: cv('dim', dark.dim),
    tracks: dark.tracks.map((color, index) => read('track-' + (index + 1), color)),
  };
}

const FONT_MONO = 'JetBrains Mono, Consolas, monospace';
const FONT_SANS = 'Space Grotesk, Segoe UI, sans-serif';
const TICKS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];

const xOf = (view, seconds) => seconds * view.pixelsPerSecond - view.scrollLeft;

function drawRuler(context, view, decimal, palette) {
  const { width } = view;
  context.fillStyle = palette.rulerBg;
  context.fillRect(0, 0, width, RULER_HEIGHT);
  context.strokeStyle = palette.border;
  context.beginPath(); context.moveTo(0, RULER_HEIGHT - 0.5); context.lineTo(width, RULER_HEIGHT - 0.5); context.stroke();
  if (!(view.pixelsPerSecond > 0) || !(width > 0)) return;
  const step = TICKS.find((s) => s * view.pixelsPerSecond >= 74) ?? TICKS[TICKS.length - 1];
  context.font = `11px ${FONT_MONO}`;
  context.textBaseline = 'middle';
  const first = Math.floor(view.scrollLeft / view.pixelsPerSecond / step) * step;
  for (let t = first; xOf(view, t) < width + 40; t += step) {
    const x = Math.round(xOf(view, t)) + 0.5;
    context.strokeStyle = palette.tick;
    context.beginPath(); context.moveTo(x, RULER_HEIGHT - 9); context.lineTo(x, RULER_HEIGHT - 1); context.stroke();
    context.fillStyle = palette.rulerText;
    context.fillText(formatSpan(t, decimal), x + 4, 9);
    const half = Math.round(xOf(view, t + step / 2)) + 0.5;
    context.beginPath(); context.moveTo(half, RULER_HEIGHT - 5); context.lineTo(half, RULER_HEIGHT - 1); context.stroke();
  }
}

function drawNeedle(context, view, seconds, bottom, active, palette) {
  // `null` : l'aiguille est dessinée à part, sur le calque de `paintNeedle` (le fond n'est pas repeint à chaque image).
  if (seconds === null || seconds === undefined) return;
  const x = Math.round(xOf(view, seconds)) + 0.5;
  if (x < -6 || x > view.width + 6) return;
  const color = active ? palette.needle : palette.needleIdle;
  context.beginPath(); context.moveTo(x, 10); context.lineTo(x, bottom);
  context.strokeStyle = palette.lane; context.lineWidth = 3.3; context.globalAlpha = 0.6; context.stroke();
  context.strokeStyle = color; context.fillStyle = color; context.lineWidth = 1.3; context.globalAlpha = 1; context.stroke();
  context.lineWidth = 1;
  context.beginPath(); context.moveTo(x - 5, 3); context.lineTo(x + 5, 3); context.lineTo(x, 12); context.closePath(); context.fill();
}

/**
 * Calque de l'aiguille (sans lui, la tête saccade au zoom). Pendant la lecture, la position change à
 * chaque image : seul ce calque transparent est effacé et redessiné, jamais la forme d'onde du fond.
 * `bottom` : bas du trait (hauteur du canevas pour la source, bas des pistes pour la ligne de temps).
 */
export function paintNeedle(context, view, { time, active, bottom = view.height, palette = DARK_PALETTE }) {
  context.clearRect(0, 0, view.width, view.height);
  drawNeedle(context, view, time, bottom, active, palette);
}

function drawFlag(context, x, y, letter, color, palette) {
  context.fillStyle = color;
  context.fillRect(letter === 'I' ? x : x - 12, y, 12, letter === 'I' && y > RULER_HEIGHT ? 12 : 11);
  context.fillStyle = palette.flagText;
  context.font = `bold 9.5px ${FONT_SANS}`;
  context.textBaseline = 'middle';
  context.textAlign = 'center';
  context.fillText(letter, letter === 'I' ? x + 6 : x - 6, y + 6);
  context.textAlign = 'left';
}

/**
 * Source : règle, son en gris neutre, plage Entrée → Sortie à la couleur de la piste cible (« coloré = posé »),
 * drapeaux I / O en bas, aiguille.
 */
export function paintSource(context, view, { peaks, duration, markIn, markOut, time, active, targetIndex = 0, decimal, palette = DARK_PALETTE }) {
  const { width, height } = view;
  context.fillStyle = palette.rulerBg;
  context.fillRect(0, 0, width, height);
  drawRuler(context, view, decimal, palette);
  const color = palette.tracks[targetIndex % palette.tracks.length];
  const top = RULER_HEIGHT + 3;
  const span = height - top - 4;
  const middle = top + span / 2;
  const marked = markIn !== null || markOut !== null;
  const from = markIn ?? 0;
  const to = markOut ?? duration;
  if (marked && to > from) {
    context.fillStyle = color; context.globalAlpha = palette.dark ? 0.20 : 0.14;
    context.fillRect(xOf(view, from), top - 2, xOf(view, to) - xOf(view, from), span + 4);
    context.globalAlpha = 1;
  }
  if (peaks) {
    for (let x = 0; x < width; x += 1) {
      const t0 = (view.scrollLeft + x) / view.pixelsPerSecond;
      if (t0 > duration) break;
      const { min, max } = columnExtent(peaks, t0, (view.scrollLeft + x + 1) / view.pixelsPerSecond);
      const amp = Math.max(0.6, Math.min(1, Math.max(max, -min)) * (span / 2) * 0.95);
      const inside = marked && t0 >= from && t0 < to;
      context.fillStyle = inside ? color : palette.waveRest;
      context.globalAlpha = marked && !inside ? 0.55 : 1;
      context.fillRect(x, middle - amp, 1, amp * 2);
    }
    context.globalAlpha = 1;
  }
  for (const [letter, mark] of [['I', markIn], ['O', markOut]]) {
    if (mark === null) continue;
    const x = Math.round(xOf(view, mark)) + 0.5;
    context.strokeStyle = color; context.lineWidth = 1.5;
    context.beginPath(); context.moveTo(x, RULER_HEIGHT); context.lineTo(x, height); context.stroke();
    context.lineWidth = 1;
    drawFlag(context, x, height - 15, letter, color, palette);
  }
  drawNeedle(context, view, time, height, active, palette);
}

/** Facteur d'amplitude dessiné : gain du bloc + volume de la piste (dB), plafonné à ×4 (maquette `Math.min(4, lin(…))`). */
export const WAVE_GAIN_MAX = 4;
export function waveGain(blockGainDb = 0, trackGainDb = 0) {
  return Math.min(WAVE_GAIN_MAX, 10 ** (((Number(blockGainDb) || 0) + (Number(trackGainDb) || 0)) / 20));
}

/**
 * Enveloppe dessinée des fondus simples à `t` secondes du début du bloc (0..1, rampes linéaires comme la maquette).
 * `block` : `duration`, `fadeIn`, `fadeOut` en secondes.
 */
export function fadeEnvelope(t, { duration = 0, fadeIn = 0, fadeOut = 0, fadeInSkip = 0, fadeOutSkip = 0 }) {
  let envelope = 1;
  if (fadeIn > 0 && fadeInSkip + t < fadeIn) envelope = Math.max(0, (fadeInSkip + t) / fadeIn);
  if (fadeOut > 0 && duration - t < fadeOut) envelope = Math.min(envelope, Math.max(0, (fadeOutSkip + duration - t) / fadeOut));
  return envelope;
}

function drawBlock(context, view, block, palette, top, laneHeight, color, compact, peaksBySource, decimal, selected = false, blocked = null, trackGainDb = 0) {
  const y = top + 3;
  const h = laneHeight - 6;
  const x0 = xOf(view, block.start);
  const x1 = xOf(view, block.start + block.duration);
  const w = x1 - x0;
  if (x1 < -2 || x0 > view.width + 2) return;
  const dw = Math.max(w, 3);
  context.save();
  context.beginPath(); context.rect(x0, y, dw, h); context.clip();
  context.fillStyle = color; context.globalAlpha = palette.dark ? 0.14 : 0.10; context.fillRect(x0, y, dw, h); context.globalAlpha = 1;
  const strip = compact ? 0 : 15;
  if (w >= 6 && !compact) { context.fillStyle = color; context.globalAlpha = 0.18; context.fillRect(x0, y, dw, strip); context.globalAlpha = 1; }
  const peaks = peaksBySource?.[block.sourceId];
  const waveTop = y + strip + 2;
  const span = h - strip - 4;
  const middle = waveTop + span / 2;
  // La forme d'onde dessinée suit le gain du bloc et le volume de la piste, et l'enveloppe des fondus simples (maquette
  // v2.4 `drawBlock` : dessin seulement, ni la recette ni le son ne changent).
  const gainFactor = waveGain(block.gainDb, trackGainDb);
  if (peaks) {
    context.strokeStyle = color; context.globalAlpha = 0.9; context.beginPath();
    const s0 = Math.max(0, Math.floor(-x0));
    const s1 = Math.min(Math.ceil(w), Math.ceil(view.width - x0));
    for (let px = s0; px < s1; px += 1) {
      const t0 = block.sourceStart + px / view.pixelsPerSecond;
      const { min, max } = columnExtent(peaks, t0, t0 + 1 / view.pixelsPerSecond);
      const envelope = fadeEnvelope(px / view.pixelsPerSecond, block);
      const amp = Math.max(0.5, Math.min(1, Math.max(max, -min) * gainFactor * envelope) * (span / 2));
      context.moveTo(x0 + px + 0.5, middle - amp); context.lineTo(x0 + px + 0.5, middle + amp);
    }
    context.stroke(); context.globalAlpha = 1;
  }
  if (!compact && w > 46) {
    context.fillStyle = color;
    context.font = `11px ${FONT_SANS}`;
    context.textBaseline = 'middle';
    const gain = gainText(block.gainDb, decimal);
    const label = block.name + (w > 120 ? ` · ${formatSpan(block.duration, decimal)}${gain ? ` · ${gain}` : ''}` : '');
    let text = label;
    while (text.length > 2 && context.measureText(text).width > w - 26) text = text.slice(0, -2);
    if (text !== label) text += '…';
    context.fillText(text, x0 + (w >= 30 ? 16 : 6), y + strip / 2 + 0.5);
  }
  if (hasFadeHandles({ width: w, laneHeight, compact })) drawLevelLine(context, view, block, palette, {
    x0, x1, bottom: waveTop + span, frame: levelFrame({ top, laneHeight, compact }), blocked, laneHeight,
    line: hasLevelLine({ width: w, laneHeight, compact }),
  });
  context.restore();
  context.strokeStyle = selected ? palette.select : color; context.lineWidth = selected ? 2 : 1; context.globalAlpha = selected ? 1 : 0.55;
  context.strokeRect(x0 + 0.5, y + 0.5, dw - 1, h - 1);
  context.globalAlpha = 1; context.lineWidth = 1;
  if (selected && w >= 6) {
    context.fillStyle = palette.select;
    context.fillRect(x0 + 1, y + strip + 2, 2, h - strip - 4); context.fillRect(x1 - 3, y + strip + 2, 2, h - strip - 4);
  }
}

/**
 * Ligne de niveau : horizontale au gain du bloc, elle descend en pente vers chaque bord sur la durée du fondu (une
 * seule courbe). Une poignée ronde n'est dessinée que sur un bord **sans** fondu (elle sert à en créer un) et qui ne
 * porte pas d'enchaîné (`blocked`) ; un fondu posé se règle par sa zone (`drawFadeZones`). Dessinée dans le clip du bloc.
 */
function drawLevelLine(context, view, block, palette, { x0, x1, bottom, frame, blocked = null, laneHeight, line }) {
  const ly = fadeHandleY(frame, block.gainDb, laneHeight);
  const fadeInPx = coveredFade(block, 'fadeIn') * view.pixelsPerSecond;
  const fadeOutPx = coveredFade(block, 'fadeOut') * view.pixelsPerSecond;
  const { inX, outX } = handlePositions({ x0, x1, fadeInPx, fadeOutPx });
  const startX = Math.max(x0, inX - Math.max(fadeInPx, 0));
  const endX = Math.min(x1, outX + Math.max(fadeOutPx, 0));
  if (line) {
    context.strokeStyle = palette.fade; context.globalAlpha = palette.dark ? 0.85 : 0.8; context.lineWidth = 1.3;
    const levelAt = (t) => bottom + (ly - bottom) * fadeEnvelope(t, block);
    context.beginPath();
    if (block.fadeInSkip !== undefined || block.fadeOutSkip !== undefined) {
      context.moveTo(x0, levelAt(0));
      context.lineTo(x0 + fadeInPx, levelAt(coveredFade(block, 'fadeIn')));
      context.lineTo(x1 - fadeOutPx, levelAt(block.duration - coveredFade(block, 'fadeOut')));
      context.lineTo(x1, levelAt(block.duration));
    } else {
      context.moveTo(fadeInPx > 0 ? startX : x0, fadeInPx > 0 ? levelAt(0) : ly);
      context.lineTo(inX, ly); context.lineTo(outX, ly);
      context.lineTo(fadeOutPx > 0 ? endX : x1, fadeOutPx > 0 ? levelAt(block.duration) : ly);
    }
    context.stroke();
    context.globalAlpha = 1; context.lineWidth = 1;
  }
  const handles = [];
  if (!(fadeInPx > 0) && !blocked?.in) handles.push(inX);
  if (!(fadeOutPx > 0) && !blocked?.out) handles.push(outX);
  for (const hx of handles) {
    context.fillStyle = palette.lane; context.strokeStyle = palette.fade; context.lineWidth = 1.2;
    context.beginPath(); context.arc(hx, ly, 3.6, 0, 7); context.fill(); context.stroke();
  }
}

/** Zones Resolve : rectangle arrondi ou triangle, une seule diagonale, poignées conservées. */
function drawFadeZones(context, view, lanes, { selFade = null, hoverFade = null, scrollY = 0, texts = {}, palette } = {}) {
  for (const zone of fadeZones(lanes, { pixelsPerSecond: view.pixelsPerSecond, scrollLeft: view.scrollLeft, scrollY })) {
    if (zone.x1 < -2 || zone.x0 > view.width + 2) continue;
    const selected = sameFade(zone.ref, selFade);
    const hover = sameFade(zone.ref, hoverFade);
    const { x0, x1, y0, y1 } = zone;
    const cross = zone.ref.kind === 'cross';
    const entry = zone.ref.kind === 'in';
    context.save();
    context.fillStyle = palette.fade;
    context.globalAlpha = selected ? .32 : hover ? .24 : .14;
    context.beginPath();
    if (cross) context.roundRect(x0, y0, x1 - x0, y1 - y0, Math.min(5, (y1 - y0) / 2));
    else {
      context.moveTo(x0, y0); context.lineTo(x1, y0);
      context.lineTo(entry ? x0 : x1, y1); context.closePath();
    }
    context.fill();
    context.globalAlpha = 1;
    context.strokeStyle = selected ? palette.accent : palette.fade;
    context.lineWidth = selected ? 3 : hover ? 2.5 : 1.5;
    context.beginPath();
    context.moveTo(x0, entry ? y1 : y0); context.lineTo(x1, entry ? y0 : y1); context.stroke();
    context.fillStyle = palette.lane;
    for (const edge of zone.edges) {
      context.fillRect(edge.x - 1.75, y0, 3.5, y1 - y0);
      context.fillRect(edge.x - 3, (y0 + y1) / 2 - 5, 6, 10);
    }
    context.fillStyle = selected ? palette.accent : palette.fade;
    for (const edge of zone.edges) {
      context.fillRect(edge.x - .75, y0, 1.5, y1 - y0);
      context.fillRect(edge.x - 2, (y0 + y1) / 2 - 4, 4, 8);
    }
    const label = cross ? texts.crossfade : texts.fade;
    context.font = '11px ' + FONT_SANS; context.textBaseline = 'top';
    // Le triangle laisse la moitié de sa largeur au texte, le rectangle sa largeur entière.
    const room = (x1 - x0) * (cross ? 1 : .5);
    if (label && y1 - y0 >= 20 && context.measureText(label).width + 12 <= room) {
      context.fillText(label, entry || cross ? x0 + 6 : x1 - context.measureText(label).width - 6, y0 + 4);
    }
    context.restore();
  }
}

const hatchCache = new Map();
/** Hachures jaunes (limite du fichier source, piste figée) : motif de 8 px à 45 degrés. */
function hatchPattern(context, color) {
  if (hatchCache.has(color)) return hatchCache.get(color);
  const tile = document.createElement('canvas');
  tile.width = 8; tile.height = 8;
  const pen = tile.getContext('2d');
  // Tracé de la maquette (hatchPat) : mêmes trois segments, même épaisseur.
  pen.strokeStyle = color; pen.globalAlpha = 0.55; pen.lineWidth = 1.2;
  pen.beginPath(); pen.moveTo(-2, 10); pen.lineTo(10, -2); pen.moveTo(-2, 6); pen.lineTo(6, -2); pen.moveTo(2, 10); pen.lineTo(10, 2); pen.stroke();
  const pattern = context.createPattern(tile, 'repeat');
  hatchCache.set(color, pattern);
  return pattern;
}

/** Vides de piste en pointillés, accentués si sélectionnés. */
function drawVoids(context, view, lane, index, top, laneHeight, gaps, selGap, palette) {
  let cursor = 0;
  const voids = [];
  for (const block of lane.blocks) {
    if (block.start > cursor + 1e-6) voids.push({ a: cursor, b: block.start });
    cursor = Math.max(cursor, block.start + block.duration);
  }
  for (const gap of voids) {
    const x0 = xOf(view, gap.a);
    const w = xOf(view, gap.b) - x0;
    if (x0 + w < -10 || x0 > view.width + 10) continue;
    const selected = selGap && selGap.laneIndex === index && Math.abs(selGap.start - gap.a) < 1e-6 && Math.abs(selGap.stop - gap.b) < 1e-6;
    const silent = gaps.some((g) => g.start < gap.b && g.stop > gap.a && Math.min(g.stop, gap.b) - Math.max(g.start, gap.a) >= 0.3);
    let dx0 = x0;
    let dw = w;
    if (dw < 7 && silent) { dx0 -= (7 - dw) / 2; dw = 7; }
    const color = selected ? palette.accent : (silent ? palette.warn : palette.needleIdle);
    if (selected || silent) {
      context.fillStyle = color; context.globalAlpha = selected ? 0.28 : 0.08;
      context.fillRect(dx0, top + 4, dw, laneHeight - 8);
    }
    context.strokeStyle = color; context.globalAlpha = selected || silent ? 0.6 : 0.28;
    context.setLineDash([4, 3]); context.lineWidth = selected ? 1.6 : 1;
    context.strokeRect(dx0 + 0.5, top + 4.5, Math.max(dw - 1, 1), laneHeight - 9);
    context.setLineDash([]); context.lineWidth = 1; context.globalAlpha = 1;
    if (dw <= 7 && silent) {
      context.fillStyle = color; context.globalAlpha = 0.8; context.fillRect(dx0 + dw / 2 - 1.5, top + 4, 3, laneHeight - 8); context.globalAlpha = 1;
    } else if (w > 60 && (silent || selected)) {
      context.fillStyle = color; context.globalAlpha = 0.85; context.font = `10.5px ${FONT_SANS}`;
      context.textBaseline = 'middle'; context.textAlign = 'center';
      context.fillText(formatSpan(gap.b - gap.a), x0 + w / 2, top + laneHeight / 2);
      context.textAlign = 'left'; context.globalAlpha = 1;
    }
  }
}

/** Le texte de la limite se place sous le bandeau des blocs (bandeau : de 3 à 18 px sous le haut de la piste). */
const LIMIT_TEXT_OFFSET = 32;

/** Limite du fichier source pendant un rognage : zone hachurée contre le bord libre et son libellé. */
function drawLimit(context, view, limit, rows, texts, palette) {
  const row = rows[limit.laneIndex];
  if (!row) return;
  const laneHeight = row.height;
  const x = xOf(view, limit.side === 'L' ? limit.start : limit.stop);
  const w = 36;
  context.fillStyle = hatchPattern(context, palette.warn); context.globalAlpha = 0.9;
  context.fillRect(limit.side === 'L' ? x - w : x, row.top + 3, w, laneHeight - 6); context.globalAlpha = 1;
  context.strokeStyle = palette.warn; context.beginPath(); context.moveTo(x + 0.5, row.top + 2); context.lineTo(x + 0.5, row.top + laneHeight - 2); context.stroke();
  context.fillStyle = palette.warn; context.font = `10px ${FONT_SANS}`; context.textBaseline = 'middle';
  context.textAlign = limit.side === 'L' ? 'right' : 'left';
  context.fillText(texts.limit, limit.side === 'L' ? x - 4 : x + 4, row.top + LIMIT_TEXT_OFFSET);
  context.textAlign = 'left';
}

/**
 * Ligne de temps : règle (silences en jaune dessous), pistes alternées, vides de piste, blocs (bandeau, onde de la
 * source, contour), invite d'une piste seule et vide, zone « nouvelle piste » pendant un glisser, plage I → O,
 * repères, fantôme du dépôt, aiguille.
 */
export function paintTimeline(context, view, {
  lanes, peaksBySource, gaps = [], markIn, markOut, markers = [], time, active, drop = null, dragging = false, decimal, texts,
  selection = null, selGap = null, overlay = null, targetIndex = -1, scrollY = 0, selFade = null, hoverFade = null, palette = DARK_PALETTE, fadeColors,
}) {
  if (fadeColors) palette = { ...palette, fade: fadeColors.text, accent: fadeColors.acc };
  const { width, height } = view;
  context.fillStyle = palette.bg;
  context.fillRect(0, 0, width, height);
  drawRuler(context, view, decimal, palette);
  for (const gap of gaps) {
    let x0 = xOf(view, gap.start);
    let w = xOf(view, gap.stop) - x0;
    if (w < 7) { x0 -= (7 - w) / 2; w = 7; }
    context.fillStyle = palette.warn; context.globalAlpha = 0.9; context.fillRect(x0, RULER_HEIGHT - 5, w, 4); context.globalAlpha = 1;
  }
  const { rows, bottom } = laneGeometry(lanes, scrollY);
  const compact = isCompact(lanes);
  context.save();
  context.beginPath(); context.rect(0, RULER_HEIGHT, width, height - RULER_HEIGHT); context.clip();
  lanes.forEach((lane, index) => {
    const { top, height: laneHeight } = rows[index];
    context.fillStyle = index % 2 ? palette.laneAlt : palette.lane;
    context.fillRect(0, top, width, laneHeight);
    context.strokeStyle = palette.border;
    context.beginPath(); context.moveTo(0, top + 0.5); context.lineTo(width, top + 0.5); context.stroke();
    if (targetIndex === index && lanes.length > 1) {
      context.fillStyle = palette.accent; context.globalAlpha = 0.06;
      context.fillRect(0, top, width, laneHeight); context.globalAlpha = 1;
    }
    const color = palette.tracks[index % palette.tracks.length];
    drawVoids(context, view, lane, index, top, laneHeight, gaps, selGap, palette);
    for (const block of lane.blocks) {
      const end = block.start + block.duration;
      const blocked = {
        in: block.crossfadeIn > 0,
        out: lane.blocks.some((other) => other.id !== block.id && other.crossfadeIn > 0 && Math.abs(other.start - end) < 1e-9),
      };
      drawBlock(context, view, block, palette, top, laneHeight, color, compact, peaksBySource, decimal, !!selection?.has(block.id), blocked, lane.gainDb ?? 0);
    }
    if (lane.followTime === false) {
      context.fillStyle = hatchPattern(context, palette.warn); context.fillRect(0, top + 1, width, laneHeight - 1);
      context.fillStyle = palette.dim; context.globalAlpha = palette.dark ? 0.18 : 0.06; context.fillRect(0, top + 1, width, laneHeight - 1);
      context.globalAlpha = 1;
    }
  });
  if (compact && rows[0]) {
    context.strokeStyle = palette.tick; context.lineWidth = 1; context.setLineDash([4, 3]);
    context.beginPath(); context.roundRect(4, rows[0].top + 4, width - 8, rows[0].height - 8, 6);
    context.stroke(); context.setLineDash([]);
    context.fillStyle = palette.rulerText; context.font = `12px ${FONT_SANS}`; context.textBaseline = 'middle'; context.textAlign = 'center';
    context.fillText(texts.dropHere, width / 2, rows[0].top + rows[0].height / 2);
    context.textAlign = 'left';
  }
  drawFadeZones(context, view, lanes, { selFade, hoverFade, scrollY, texts, palette });
  context.strokeStyle = palette.border;
  context.beginPath(); context.moveTo(0, bottom + 0.5); context.lineTo(width, bottom + 0.5); context.stroke();
  if (dragging && lanes.length < 4 && height - bottom > 10) {
    const h = height - bottom - 4;
    context.strokeStyle = drop?.laneIndex === lanes.length ? palette.accent : palette.tick;
    context.setLineDash([5, 4]); context.strokeRect(6.5, bottom + 2.5, width - 13, h - 1); context.setLineDash([]);
    context.fillStyle = palette.rulerText; context.font = `11.5px ${FONT_SANS}`; context.textBaseline = 'middle'; context.textAlign = 'center';
    context.fillText(texts.newTrack, width / 2, bottom + 2 + h / 2);
    context.textAlign = 'left';
  }
  context.restore();
  if (markIn !== null || markOut !== null) {
    if (markIn !== null && markOut !== null) {
      context.fillStyle = palette.accent; context.globalAlpha = 0.16;
      context.fillRect(xOf(view, markIn), RULER_HEIGHT, xOf(view, markOut) - xOf(view, markIn), bottom - RULER_HEIGHT);
      context.globalAlpha = 1;
    }
    const a = xOf(view, markIn ?? markOut);
    const b = xOf(view, markOut ?? markIn);
    context.fillStyle = palette.accent; context.globalAlpha = 0.55;
    context.fillRect(Math.min(a, b), RULER_HEIGHT - 9, Math.max(2, Math.abs(b - a)), 3); context.globalAlpha = 1;
    for (const [letter, mark] of [['I', markIn], ['O', markOut]]) {
      if (mark === null) continue;
      const x = Math.round(xOf(view, mark)) + 0.5;
      context.strokeStyle = palette.accent; context.lineWidth = 1.5;
      context.beginPath(); context.moveTo(x, RULER_HEIGHT); context.lineTo(x, bottom); context.stroke();
      context.lineWidth = 1;
      drawFlag(context, x, RULER_HEIGHT - 17, letter, palette.accent, palette);
    }
  }
  for (const marker of markers) {
    const x = Math.round(xOf(view, marker)) + 0.5;
    if (x < -4 || x > width + 4) continue;
    context.strokeStyle = palette.warn; context.globalAlpha = 0.7; context.setLineDash([3, 3]);
    context.beginPath(); context.moveTo(x, RULER_HEIGHT); context.lineTo(x, bottom); context.stroke(); context.setLineDash([]); context.globalAlpha = 1;
    context.fillStyle = palette.warn;
    context.beginPath(); context.moveTo(x, RULER_HEIGHT - 17); context.lineTo(x + 9, RULER_HEIGHT - 13); context.lineTo(x, RULER_HEIGHT - 9); context.closePath(); context.fill();
    context.fillRect(x - 0.5, RULER_HEIGHT - 17, 1.5, 16);
  }
  if (drop && drop.laneIndex >= 0) {
    const y = drop.laneIndex < lanes.length ? rows[drop.laneIndex].top : bottom + 4;
    const h = drop.laneIndex < lanes.length ? rows[drop.laneIndex].height : Math.min(LANE_HEIGHT, height - y - 6);
    for (const covered of drop.covered ?? []) {
      context.fillStyle = palette.covered ?? palette.danger;
      context.globalAlpha = palette.covered ? 1 : (palette.dark ? 0.38 : 0.30);
      context.fillRect(xOf(view, covered.start), y + 3, (covered.stop - covered.start) * view.pixelsPerSecond, h - 6);
    }
    const x0 = xOf(view, drop.at);
    const w = Math.max(xOf(view, drop.at + drop.duration) - x0, 8);
    context.fillStyle = palette.accent; context.globalAlpha = 0.28; context.fillRect(x0, y + 3, w, h - 6);
    context.globalAlpha = 1; context.strokeStyle = drop.overwrite ? palette.danger : palette.accent; context.setLineDash([5, 3]); context.lineWidth = 1.6;
    context.strokeRect(x0 + 0.5, y + 3.5, w, h - 7); context.setLineDash([]); context.lineWidth = 1;
    context.fillStyle = palette.text; context.font = `11px ${FONT_MONO}`; context.textBaseline = 'middle';
    context.fillText(drop.label, Math.max(4, Math.min(width - context.measureText(drop.label).width - 6, x0 + 4)), y + 12);
  }
  // Ligne d'aimant : geste sur un bloc posé (`overlay`) ou dépôt d'un son glissé (`drop`).
  const guide = overlay?.cutLine ?? overlay?.insertionLine ?? null;
  if (guide !== null) {
    const x = Math.round(xOf(view, guide)) + .5;
    const row = rows[overlay.cutLane];
    context.strokeStyle = palette.accent; context.lineWidth = 2;
    context.beginPath(); context.moveTo(x, row?.top ?? RULER_HEIGHT); context.lineTo(x, row ? row.top + row.height : bottom); context.stroke();
  }
  const snapLine = overlay?.snapLine ?? drop?.snapAt ?? null;
  if (snapLine !== null) {
    const x = Math.round(xOf(view, snapLine)) + 0.5;
    context.strokeStyle = palette.snap; context.lineWidth = 1.5;
    context.beginPath(); context.moveTo(x, RULER_HEIGHT); context.lineTo(x, bottom); context.stroke(); context.lineWidth = 1;
  }
  drawNeedle(context, view, time, bottom, active, palette);
  if (overlay?.lasso) {
    const { x0, y0, x1, y1 } = overlay.lasso;
    context.fillStyle = palette.accent; context.globalAlpha = 0.16; context.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    context.globalAlpha = 1; context.strokeStyle = palette.accent; context.strokeRect(Math.min(x0, x1) + 0.5, Math.min(y0, y1) + 0.5, Math.abs(x1 - x0), Math.abs(y1 - y0));
  }
  if (overlay?.limit) drawLimit(context, view, overlay.limit, rows, texts, palette);
  if (overlay?.label) {
    context.fillStyle = palette.text; context.font = `11px ${FONT_MONO}`; context.textBaseline = 'middle';
    context.fillText(overlay.label.text, Math.min(width - 90, Math.max(4, overlay.label.x)), RULER_HEIGHT + LIMIT_TEXT_OFFSET);
  }
}
