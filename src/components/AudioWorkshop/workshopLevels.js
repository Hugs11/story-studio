// Niveaux et fondus d'un bloc : fonctions pures, sans IPC ni DOM. La « ligne de niveau »
// est la fine ligne horizontale du bloc : on la tire pour le gain, ses extrémités portent les poignées des fondus.
// Le moteur Rust reste l'autorité (`setBlockGain`, `setFade`, `setCrossfade`, `setTrackGain`) ; ici : la géométrie,
// l'arrondi au pas, la sélection multiple et les gestes. Unités : trames de la ligne de temps, pixels, dB.
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { blockEnd, findBlock } from './workshopGestures.js';
import { isCompact, laneGeometry } from './workshopTimeline.js';

export const GAIN_MIN_DB = -24;
export const GAIN_MAX_DB = 12;
export const GAIN_STEP_DB = 0.5;
export const GAIN_STEP_FINE_DB = 0.1;
export const TRACK_GAIN_MIN_DB = -24;
export const TRACK_GAIN_MAX_DB = 6;
/** Durée des fondus posés par les boutons (s). */
export const DEFAULT_FADE_SECONDS = 1;
/** Un bloc plus étroit n'a pas de ligne attrapable ; une piste plus basse remonte les poignées dans le bandeau. */
export const MIN_LEVEL_WIDTH_PX = 24;
export const MIN_LEVEL_LANE_PX = 43;
/** Distance (px) d'attrape d'une poignée et de la ligne. */
export const HANDLE_RADIUS_PX = 7;
export const LINE_GRAB_PX = 5;
/** Écart minimal (px) d'une poignée au bord : la poignée d'un fondu nul reste visible et attrapable. */
export const HANDLE_REST_PX = 10;
/** Part de la hauteur d'onde (depuis le haut) où la ligne se trouve à 0 dB. */
const LINE_ZERO = 0.25;
// Échelle graphique de la maquette (`gainY`) ; les bornes du geste restent −24 / +12 dB.
const GAIN_RANGE_DB = 48;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const round1 = (value) => Math.round(value * 10) / 10;

/** Gain arrondi au pas (0,5 dB, ou 0,1 dB avec Maj) et borné à [−24, +12]. */
export function snapGain(db, fine = false) {
  const step = fine ? GAIN_STEP_FINE_DB : GAIN_STEP_DB;
  return round1(clamp(Math.round(db / step) * step, GAIN_MIN_DB, GAIN_MAX_DB));
}

/** « +2 dB », « −1,5 dB » ; `''` pour 0 dB (le bandeau ne dit rien d'un gain nul). */
export function gainText(db, decimal = ',') {
  const value = Number(db) || 0;
  if (Math.abs(value) < 0.05) return '';
  const body = Math.abs(value).toFixed(Number.isInteger(round1(value)) ? 0 : 1).replace('.', decimal);
  return `${value > 0 ? '+' : '−'}${body} dB`;
}

/**
 * Zone d'onde d'un bloc dans la piste : le bandeau est de 15 px (aucun en piste compacte), `y` et `h` sont ceux du
 * bloc dessiné (`top + 3`, `laneHeight − 6`).
 */
export function levelFrame({ top, laneHeight, compact }) {
  const y = top + 3;
  const h = laneHeight - 6;
  const strip = compact ? 0 : 15;
  const waveTop = y + strip + 2;
  const span = h - strip - 4;
  return { y, h, strip, waveTop, span };
}

/** Ordonnée (px) de la ligne de niveau pour un gain. */
export const lineY = (frame, db) => frame.waveTop + frame.span * (LINE_ZERO - (Number(db) || 0) / GAIN_RANGE_DB);

/** Gain (dB, non arrondi) pour une ordonnée de la ligne. */
export const gainAtY = (frame, y) => (LINE_ZERO - (y - frame.waveTop) / frame.span) * GAIN_RANGE_DB;

/** La ligne (et ses poignées) n'existe ni sous 24 px de large ni quand la piste est trop basse. */
export const hasLevelLine = ({ width, laneHeight, compact }) => !compact && width >= MIN_LEVEL_WIDTH_PX && laneHeight >= MIN_LEVEL_LANE_PX;

/** Sans place pour la ligne, les poignées de création remontent dans le bandeau (maquette `drawBlock`). */
export const hasFadeHandles = ({ width, laneHeight, compact }) => !compact && width >= (laneHeight < MIN_LEVEL_LANE_PX ? 30 : MIN_LEVEL_WIDTH_PX);
export const fadeHandleY = (frame, db, laneHeight) => laneHeight < MIN_LEVEL_LANE_PX
  ? frame.y + frame.strip / 2 + 0.5
  : lineY(frame, db);

/**
 * Poignées d'un bloc (px, abscisses de la fenêtre) : un fondu nul garde sa poignée à `HANDLE_REST_PX` du bord.
 * @param {{ x0: number, x1: number, fadeInPx: number, fadeOutPx: number }} block
 */
export function handlePositions({ x0, x1, fadeInPx, fadeOutPx }) {
  const half = (x1 - x0) / 2;
  return {
    inX: x0 + Math.min(Math.max(fadeInPx, HANDLE_REST_PX), half),
    outX: x1 - Math.min(Math.max(fadeOutPx, HANDLE_REST_PX), half),
  };
}

/**
 * Zone de niveau sous le pointeur d'un bloc : `'fadeIn'`, `'fadeOut'`, `'gain'` ou `null` (corps du bloc).
 * Les bords (rognage) et les zones des fondus posés (`fadeZones`) sont décidés avant : l'appelant ne l'interroge que
 * pour le corps. Une poignée ne sert plus qu'à **créer** un fondu depuis un bord qui n'en a pas (`blocked` : le bord
 * porte un fondu enchaîné) ; la ligne de gain n'est attrapable que sur sa partie plate, entre les fondus posés.
 */
export function levelZone({ x, y, x0, x1, block, frame, laneHeight, compact, ppf, blocked = null }) {
  const width = x1 - x0;
  const geometry = { width, laneHeight, compact };
  if (!hasFadeHandles(geometry)) return null;
  const fadeInPx = coveredFade(block, 'fadeIn') * ppf;
  const fadeOutPx = coveredFade(block, 'fadeOut') * ppf;
  const { inX, outX } = handlePositions({ x0, x1, fadeInPx, fadeOutPx });
  const ly = fadeHandleY(frame, block.gainDb, laneHeight);
  if (!(block.fadeIn > 0) && !blocked?.in && Math.hypot(x - inX, y - ly) <= HANDLE_RADIUS_PX) return 'fadeIn';
  if (!(block.fadeOut > 0) && !blocked?.out && Math.hypot(x - outX, y - ly) <= HANDLE_RADIUS_PX) return 'fadeOut';
  if (hasLevelLine(geometry) && x >= x0 + fadeInPx && x <= x1 - fadeOutPx && Math.abs(y - ly) <= LINE_GRAB_PX) return 'gain';
  return null;
}

/**
 * Durée d'un fondu (trames) tirée par la souris : de 0 à la longueur du bloc moins l'autre fondu ; le moteur borne
 * ensuite (fondu enchaîné voisin, autre fondu).
 */
export function fadeFramesAt({ side, x, x0, x1, ppf, block }) {
  const frames = Math.round((side === 'in' ? x - x0 : x1 - x) / ppf);
  return clamp(frames, 0, fadeMaxFrames(block, side));
}

/** Geste d'un fondu simple (trames). */
export const fadeGesture = (track, block, side, duration) => ({ kind: 'setFade', track, block, side, duration: Math.max(0, Math.round(duration)) });

/** Blocs sélectionnés avec leur piste, dans l'ordre de la recette. */
function selectedBlocks(recipe, selection) {
  const found = [];
  for (const track of recipe?.tracks ?? []) {
    for (const block of track.blocks ?? []) if (selection?.has(block.id)) found.push({ track, block });
  }
  return found;
}

/**
 * Fondu d'entrée ou de sortie sur tous les blocs sélectionnés (boutons ╱ ╲ : 1 s par défaut). Comme la maquette,
 * le bouton bascule : si tous les blocs sélectionnés ont déjà ce fondu, il le retire.
 */
export function fadeButtonGestures(recipe, selection, side, seconds = DEFAULT_FADE_SECONDS) {
  const frames = Math.round(seconds * (recipe?.timelineRate || TIMELINE_RATE));
  const blocks = selectedBlocks(recipe, selection);
  const has = ({ block }) => (side === 'in' ? block.fadeIn : block.fadeOut) > 0;
  const remove = blocks.length > 0 && blocks.every(has);
  return blocks.map(({ track, block }) => fadeGesture(track.id, block.id, side, remove ? 0 : frames));
}

/** Bloc de gauche d'une jonction : celui qui finit exactement où le bloc commence (même piste). */
export function leftNeighbour(track, block) {
  return (track.blocks ?? []).find((other) => other.id !== block.id && blockEnd(other) === block.at) ?? null;
}

/** Requête moteur de la durée maximale (trames) tirable : seul le moteur connaît la règle des marges des sources. */
export const crossfadeMaxQuery = (trackId, blockId) => ({ kind: 'crossfadeMax', track: trackId, rightBlock: blockId });

/** Longueur totale (trames) du fondu enchaîné tiré : centré sur la jonction `cx` (px), donc deux fois l'écart. */
export const crossfadeFramesAt = ({ x, cx, ppf, cap }) => clamp(Math.round((2 * Math.abs(x - cx)) / ppf), 0, Math.max(0, cap));

/**
 * ✕ n'est actif que si un bloc sélectionné touche son voisin de gauche. Deux blocs jointifs sélectionnés : la jonction
 * **entre eux** prime (sélection 2 + 3 avec un enchaîné déjà posé en 1-2 : on vise 2-3, on ne retire pas 1-2).
 */
export function crossfadeTarget(recipe, selection) {
  const candidates = selectedBlocks(recipe, selection)
    .map(({ track, block }) => ({ track, block, left: leftNeighbour(track, block) }))
    .filter(({ left }) => left);
  const chosen = candidates.find(({ left }) => selection?.has(left.id)) ?? candidates[0];
  return chosen ? { track: chosen.track.id, block: chosen.block.id } : null;
}

/**
 * Un fondu simple est refusé sur un bord qui porte un fondu enchaîné : l'entrée d'un bloc dont le propre `crossfadeIn`
 * est posé, la sortie d'un bloc dont le voisin de droite en porte un. Le moteur garde l'autorité ; ce test évite
 * seulement de laisser tirer une poignée que le moteur refusera au relâchement.
 */
export function fadeBlockedByCrossfade(track, block, side) {
  if (side === 'in') return block.crossfadeIn > 0;
  return (track.blocks ?? []).some((other) => other.crossfadeIn > 0 && other.id !== block.id && other.at === blockEnd(block));
}

/**
 * Fondu enchaîné posé sur la jonction (1 s par défaut ; le moteur borne par les marges des deux sources) ; sur une
 * jonction qui en porte déjà un, le bouton le retire.
 */
export function crossfadeGestures(recipe, selection, seconds = DEFAULT_FADE_SECONDS, explicitTarget = null) {
  const target = explicitTarget ?? crossfadeTarget(recipe, selection);
  if (!target) return [];
  const already = findBlock(recipe, target.block)?.block.crossfadeIn > 0;
  const frames = already ? 0 : Math.round(seconds * (recipe?.timelineRate || TIMELINE_RATE));
  return [{ kind: 'setCrossfade', track: target.track, rightBlock: target.block, duration: frames }];
}

/**
 * Gain tiré sur la ligne d'un bloc : `grabbed` reçoit `db` ; les autres blocs sélectionnés reçoivent le même écart
 * (chacun reste dans les bornes). Un bloc qui ne change pas n'envoie rien.
 */
export function gainGestures(recipe, ids, grabbed, db) {
  const found = findBlock(recipe, grabbed);
  if (!found) return [];
  const target = snapGain(db, true);
  const delta = target - (found.block.gainDb ?? 0);
  const all = new Set(ids?.length ? ids : [grabbed]);
  all.add(grabbed);
  return selectedBlocks(recipe, all)
    .map(({ track, block }) => ({ track: track.id, id: block.id, from: block.gainDb ?? 0, gain: round1(clamp((block.gainDb ?? 0) + delta, GAIN_MIN_DB, GAIN_MAX_DB)) }))
    .filter((entry) => Math.abs(entry.gain - entry.from) > 1e-9)
    .map((entry) => ({ kind: 'setBlockGain', track: entry.track, id: entry.id, gainDb: entry.gain }));
}

/** Double clic sur la ligne : retour à 0 dB, avec le même écart pour la sélection (le bloc visé revient à 0). */
export const gainResetGestures = (recipe, ids, grabbed) => gainGestures(recipe, ids, grabbed, 0);

/** Volume d'une piste (curseur de la gouttière), borné à [−24, +6] dB par pas de 1 dB. */
export function trackGainGesture(trackId, db) {
  return { kind: 'setTrackGain', id: trackId, gainDb: clamp(Math.round(Number(db) || 0), TRACK_GAIN_MIN_DB, TRACK_GAIN_MAX_DB) };
}

// ---------------------------------------------------------------------------------------------- Fondus = objets attachés

// Un fondu posé est un objet attaché à son bloc (entrée, sortie) ou à une jonction (enchaîné),
// dessiné par-dessus la piste, sélectionnable, retiré par Suppr, sa durée tirée par son bord libre. Le modèle ne change
// pas : la durée reste une propriété du bloc (`fadeIn`, `fadeOut`, `crossfadeIn` du bloc de droite d'une jonction), et
// la référence d'un fondu est `{ kind: 'in' | 'out' | 'cross', block }` : elle suit son bloc quand il change de piste.

/** Largeur minimale (px) d'une zone de fondu simple, et demi-largeur minimale d'un enchaîné : toujours attrapables. */
export const FADE_ZONE_MIN_PX = 20;
export const CROSS_ZONE_HALF_MIN_PX = 16;
/** Demi-épaisseur (px) de la bande d'attrape du bord libre d'une zone. */
export const FADE_EDGE_GRAB_PX = 4;
/** Distance (px) à une jonction pour son clic droit. */
export const JUNCTION_GRAB_PX = 5;
/** Durées proposées par les menus de fondu (s). */
export const FADE_MENU_SECONDS = [0.5, 1, 2];

export function coveredFade(block, field) {
  const duration = block.duration ?? (block.out - block.in);
  return Math.min(duration, (block[field] ?? 0) - (block[field + 'Skip'] ?? 0));
}

const FADE_FIELD = { in: 'fadeIn', out: 'fadeOut', cross: 'crossfadeIn' };

export const sameFade = (a, b) => (!a && !b) || (!!a && !!b && a.kind === b.kind && a.block === b.block);

/**
 * Fondu désigné par `ref` dans la recette, s'il est posé : `{ ref, track, block, frames }` (`track` : identifiant de la
 * piste où se trouve le bloc maintenant), sinon `null` (retiré, bloc disparu : la sélection s'efface d'elle-même).
 */
export function resolveFade(recipe, ref) {
  if (!ref || !FADE_FIELD[ref.kind]) return null;
  const found = findBlock(recipe, ref.block);
  if (!found) return null;
  const frames = ref.kind === 'cross' ? found.block.crossfadeIn : coveredFade(found.block, FADE_FIELD[ref.kind]);
  return frames > 0 ? { ref: { kind: ref.kind, block: ref.block }, track: found.track.id, block: found.block, frames } : null;
}

/** Geste moteur qui donne `frames` au fondu (0 = le retirer). */
export function fadeSetGesture(fade, frames) {
  const duration = Math.max(0, Math.round(frames));
  if (fade.ref.kind === 'cross') return { kind: 'setCrossfade', track: fade.track, rightBlock: fade.ref.block, duration };
  return fadeGesture(fade.track, fade.ref.block, fade.ref.kind, duration);
}

/** Suppr sur un fondu sélectionné : le même geste que l'ancien « Retirer le fondu » (durée 0). */
export const fadeRemoveGesture = (fade) => fadeSetGesture(fade, 0);

/** Borne haute (trames) d'un fondu simple tiré : la longueur du bloc moins l'autre fondu (règle de la poignée). */
export function fadeMaxFrames(block, kind) {
  const other = coveredFade(block, kind === 'in' ? 'fadeOut' : 'fadeIn');
  return Math.max(0, block.out - block.in - other);
}

/**
 * Durée (trames) d'un fondu dont on tire le bord libre de `dxPx` depuis l'appui : relative à la durée de départ (pas de
 * saut quand la zone est dessinée plus large que sa durée). Entrée : vers la droite = plus long ; sortie : vers la
 * gauche ; enchaîné : il reste centré, chaque bord (`side` −1 gauche, +1 droite) compte double.
 */
export function fadeEdgeFrames({ kind, origin, dxPx, ppf, max, side = 1 }) {
  const dx = dxPx / ppf;
  const raw = kind === 'in' ? origin + dx : kind === 'out' ? origin - dx : origin + 2 * side * dx;
  return clamp(Math.round(raw), 0, Math.max(0, max));
}

/** Ligne de temps (secondes) : un bloc touche-t-il le suivant ? Tolérance des divisions par la cadence. */
const touches = (left, right) => Math.abs(left.start + left.duration - right.start) < 1e-9;

/**
 * Zones des fondus posés, en px du canevas (`view` : `pixelsPerSecond`, `scrollLeft`, `scrollY`). Une zone occupe la
 * hauteur d'onde de la piste (sous le bandeau : le bandeau reste au bloc). Entrée / sortie : au bord du bloc, sur la
 * durée du fondu, `FADE_ZONE_MIN_PX` au moins (au plus la moitié du bloc pour ce minimum) ; enchaîné : centrée sur la
 * jonction, minimum borné par les demi-largeurs voisines (un tiers entre deux enchaînés pour garder le corps).
 * `edges` : bords libres (`side` −1 gauche, +1 droite) ; `hitX0/1` bornent aussi leur tolérance de prise.
 * Calculées sur les `lanes` (secondes) : le dessin suit l'aperçu d'un geste en cours.
 */
export function fadeZones(lanes, { pixelsPerSecond, scrollLeft = 0, scrollY = 0 }) {
  const { rows } = laneGeometry(lanes, scrollY);
  const compact = isCompact(lanes);
  const zones = [];
  lanes.forEach((lane, laneIndex) => {
    const row = rows[laneIndex];
    if (!row) return;
    const frame = levelFrame({ top: row.top, laneHeight: row.height, compact });
    const y0 = frame.waveTop;
    const y1 = frame.waveTop + Math.max(frame.span, 4);
    const sorted = [...lane.blocks].sort((a, b) => a.start - b.start);
    sorted.forEach((block, index) => {
      const x0 = block.start * pixelsPerSecond - scrollLeft;
      const x1 = (block.start + block.duration) * pixelsPerSecond - scrollLeft;
      const pad = Math.min(FADE_ZONE_MIN_PX, (x1 - x0) / 2);
      const base = { laneIndex, track: lane.id, y0, y1 };
      if (block.fadeIn > 0) {
        const width = Math.max(coveredFade(block, 'fadeIn') * pixelsPerSecond, pad);
        zones.push({ ...base, ref: { kind: 'in', block: block.id }, x0, x1: x0 + width, edges: [{ x: x0 + width, side: 1 }] });
      }
      if (block.fadeOut > 0) {
        const width = Math.max(coveredFade(block, 'fadeOut') * pixelsPerSecond, pad);
        zones.push({ ...base, ref: { kind: 'out', block: block.id }, x0: x1 - width, x1, edges: [{ x: x1 - width, side: -1 }] });
      }
      const left = sorted[index - 1];
      if (block.crossfadeIn > 0 && left && touches(left, block)) {
        // Entre deux jonctions, garder aussi une bande centrale saisissable dans l'onde.
        const previous = sorted[index - 2];
        const next = sorted[index + 1];
        const leftLimit = left.duration * pixelsPerSecond / (left.crossfadeIn > 0 && previous && touches(previous, left) ? 3 : 2);
        const rightLimit = block.duration * pixelsPerSecond / (next?.crossfadeIn > 0 && touches(block, next) ? 3 : 2);
        const actualHalf = block.crossfadeIn * pixelsPerSecond / 2;
        const pad = Math.min(CROSS_ZONE_HALF_MIN_PX, leftLimit, rightLimit);
        const half = Math.max(actualHalf, pad);
        zones.push({
          ...base, ref: { kind: 'cross', block: block.id }, cx: x0, x0: x0 - half, x1: x0 + half,
          hitX0: x0 - Math.max(actualHalf, leftLimit), hitX1: x0 + Math.max(actualHalf, rightLimit),
          edges: [{ x: x0 - half, side: -1 }, { x: x0 + half, side: 1 }],
        });
      }
    });
  });
  return zones;
}

/**
 * Partie d'une zone sous le pointeur : `{ zone, part: 'edge', side }` sur un bord libre (± `FADE_EDGE_GRAB_PX`),
 * `{ zone, part: 'body' }` dedans, sinon `null`. Hors de la hauteur d'onde : rien.
 */
export function fadeZonePart(zone, x, y) {
  if (y < zone.y0 || y > zone.y1) return null;
  // La tolérance des bords ne doit pas déborder sur la moitié extérieure d'un bloc court.
  if (x < zone.hitX0 || x > zone.hitX1) return null;
  for (const edge of zone.edges) if (Math.abs(x - edge.x) <= FADE_EDGE_GRAB_PX) return { zone, part: 'edge', side: edge.side };
  return x >= zone.x0 && x <= zone.x1 ? { zone, part: 'body' } : null;
}

/**
 * Sélection sur laquelle agissent les boutons ╱ ╲ : les blocs sélectionnés, sinon le bloc d'un fondu d'entrée ou de
 * sortie sélectionné (le bouton de son côté le retire, l'autre pose le sien).
 */
export function fadeButtonSelection(selection, selFade) {
  if (selection?.size) return selection;
  if (selFade && selFade.ref.kind !== 'cross') return new Set([selFade.ref.block]);
  return selection ?? new Set();
}

/** Jonction visée par le bouton ✕ : un enchaîné sélectionné, sinon celle de la sélection de blocs (`crossfadeTarget`). */
export function crossfadeButtonTarget(recipe, selection, selFade) {
  if (selFade?.ref.kind === 'cross') return { track: selFade.track, block: selFade.ref.block };
  return crossfadeTarget(recipe, selection);
}

/** Geste d'un enchaîné de `seconds` sur la jonction `target` (menu de jonction : jamais de bascule). */
export function crossfadeSetGesture(recipe, target, seconds) {
  return { kind: 'setCrossfade', track: target.track, rightBlock: target.block, duration: Math.round(seconds * (recipe?.timelineRate || TIMELINE_RATE)) };
}

/**
 * Menu d'un bloc : « Fondu d'entrée / de sortie » ne fait que **poser** 1 s sur les blocs visés qui n'en ont pas (le
 * retrait passe par le fondu lui-même). État : `'ok'`, `'present'` (tous l'ont déjà), `'crossfade'` (bords enchaînés).
 */
export function fadeAddState(recipe, selection, side) {
  const blocks = selectedBlocks(recipe, selection);
  if (!blocks.length) return 'present';
  const field = side === 'in' ? 'fadeIn' : 'fadeOut';
  const open = blocks.filter(({ block }) => !(block[field] > 0));
  if (!open.length) return 'present';
  return open.some(({ track, block }) => !fadeBlockedByCrossfade(track, block, side)) ? 'ok' : 'crossfade';
}

/** Gestes de « Fondu d'entrée / de sortie » au clic droit d'un bloc : 1 s sur les blocs visés qui n'en ont pas. */
export function fadeAddGestures(recipe, selection, side, seconds = DEFAULT_FADE_SECONDS) {
  const field = side === 'in' ? 'fadeIn' : 'fadeOut';
  const frames = Math.round(seconds * (recipe?.timelineRate || TIMELINE_RATE));
  return selectedBlocks(recipe, selection)
    .filter(({ track, block }) => !(block[field] > 0) && !fadeBlockedByCrossfade(track, block, side))
    .map(({ track, block }) => fadeGesture(track.id, block.id, side, frames));
}
