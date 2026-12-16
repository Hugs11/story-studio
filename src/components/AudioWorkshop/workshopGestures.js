// Gestes du montage de l'atelier : fonctions pures, sans IPC ni DOM. Elles décident
// (sélection, calage au voisin, aimant, rognage borné par le fichier) et fabriquent les gestes du moteur Rust, qui
// reste l'autorité sur la recette. Unités : trames de la ligne de temps pour les positions, pixels pour la souris
// (`ppf` = pixels par trame, `scrollLeft` = défilement du canevas).
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { clampZoom, ZOOM_MIN } from './waveformMath.js';
import { EDGE_GRAB_PX, RULER_HEIGHT, isCompact, laneAt, laneGeometry } from './workshopTimeline.js';
import { JUNCTION_GRAB_PX, fadeBlockedByCrossfade, fadeZonePart, fadeZones, levelFrame, levelZone } from './workshopLevels.js';

export function sourceNeedleHit(at, time) {
  return at.y < RULER_HEIGHT || Math.abs(at.x + at.scrollLeft - time * at.pixelsPerSecond) <= EDGE_GRAB_PX;
}

/** Durée minimale d'un bloc à la souris (maquette `MINB`), en millisecondes. */
export const MIN_BLOCK_MS = 10;
/** Rayon d'attraction de l'aimant (maquette : 9 px). */
export const SNAP_PX = 9;
/** Déplacement (px) avant qu'un appui sur un bloc devienne un déplacement ou un lasso. */
export const MOVE_THRESHOLD_PX = 3;
export const LASSO_THRESHOLD_PX = 4;

export const blockEnd = (block) => block.at + block.out - block.in;
export const blockLength = (block) => block.out - block.in;
/** Position commune au liseré et à la coupe réelle, en trames entières. */
export function cutPosition({ recipe, lanes, at, cursor = null, markIn = null, markOut = null }) {
  const ppf = at.pixelsPerSecond / (recipe.timelineRate || TIMELINE_RATE);
  const laneIndex = laneAt(lanes, at.y, at.scrollY ?? 0);
  if (at.y < RULER_HEIGHT || !recipe.tracks[laneIndex]) return null;
  const frame = Math.max(0, Math.round((at.x + at.scrollLeft) / ppf));
  const snap = snapSettings({ shiftKey: at.shiftKey, recipe, cursor, markIn, markOut, ppf });
  const hit = snap ? snapOffset([frame], snap.candidates, snap.threshold) : null;
  return { laneIndex, frame: Math.max(0, frame + (hit?.delta ?? 0)) };
}
const rateOf = (recipe) => recipe?.timelineRate || TIMELINE_RATE;
const minFrames = (recipe) => Math.max(1, Math.round((MIN_BLOCK_MS * rateOf(recipe)) / 1000));
const byStart = (a, b) => a.at - b.at;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function findBlock(recipe, id) {
  for (const [laneIndex, track] of (recipe?.tracks ?? []).entries()) {
    const block = (track.blocks ?? []).find((candidate) => candidate.id === id);
    if (block) return { block, laneIndex, track };
  }
  return null;
}

/** Vides d'une piste : l'espace libre entre le début (0) et chaque bloc qui ne touche pas le précédent. */
export function voidsOf(track) {
  const gaps = [];
  let cursor = 0;
  for (const block of [...(track?.blocks ?? [])].sort(byStart)) {
    if (block.at > cursor) gaps.push({ start: cursor, stop: block.at });
    cursor = Math.max(cursor, blockEnd(block));
  }
  return gaps;
}

// ---------------------------------------------------------------------------------------------- Pointeur

/**
 * Ce qui se trouve sous le pointeur (maquette `hitTest`). Priorités (fondus = objets attachés) :
 * vide étroit, zone d'un fondu enchaîné (elle couvre la jonction, sous le bandeau), bord du bloc = rognage, bord libre
 * d'un fondu simple = durée, poignée de création d'un fondu, ligne de gain (partie plate), zone d'un fondu simple =
 * sélection, reste = déplacer. Le bord bas d'une piste (hauteur, D7) est une bande DOM posée sur le canevas : il passe
 * avant tout ce qui suit, sur ±3 px autour du bas de la piste, sous le bas des blocs.
 * `{ kind: 'ruler' | 'free' }`, `{ kind: 'void', laneIndex, gap }`, `{ kind: 'tail', laneIndex }`,
 * `{ kind: 'fade', laneIndex, block, fade: { kind: 'in' | 'out' | 'cross', block }, part: 'edge' | 'body', side? }`
 * (`block` : le bloc qui porte le fondu, celui de droite pour un enchaîné),
 * `{ kind: 'block', laneIndex, block, zone: 'L' | 'R' | 'body', level: 'fadeIn' | 'fadeOut' | 'gain' | null }`
 * (`level` n'est renseigné que dans le corps du bloc ; `fadeIn`/`fadeOut` = poignée qui crée un fondu absent).
 */
export function hitTest({ recipe, lanes, x, y, ppf, scrollLeft = 0, scrollY = 0 }) {
  if (y < RULER_HEIGHT) return { kind: 'ruler' };
  const laneIndex = laneAt(lanes, y, scrollY);
  const tracks = recipe?.tracks ?? [];
  if (laneIndex < 0 || laneIndex >= tracks.length) return { kind: 'free' };
  const track = tracks[laneIndex];
  const px = (frame) => frame * ppf - scrollLeft;
  for (const gap of voidsOf(track)) {
    const x0 = px(gap.start);
    const x1 = px(gap.stop);
    if (x1 - x0 < 7 && Math.abs(x - (x0 + x1) / 2) <= 3.5) return { kind: 'void', laneIndex, gap };
  }
  const rate = recipe?.timelineRate || TIMELINE_RATE;
  const zones = fadeZones(lanes, { pixelsPerSecond: ppf * rate, scrollLeft, scrollY }).filter((zone) => zone.laneIndex === laneIndex);
  const fadeHit = (part) => {
    const owner = (track.blocks ?? []).find((candidate) => candidate.id === part.zone.ref.block);
    return owner ? { kind: 'fade', laneIndex, block: owner, fade: { ...part.zone.ref }, part: part.part, ...(part.side ? { side: part.side } : {}) } : null;
  };
  // Zone d'un fondu enchaîné : elle prime sur le rognage des deux bords de la jonction (qui reste possible dans le bandeau).
  for (const zone of zones) {
    if (zone.ref.kind !== 'cross') continue;
    const part = fadeZonePart(zone, x, y);
    const found = part && fadeHit(part);
    if (found) return found;
  }
  let best = null;
  for (const block of track.blocks ?? []) {
    const x0 = px(block.at);
    const x1 = px(blockEnd(block));
    const w = x1 - x0;
    const ew = Math.max(w, w < 14 ? 14 : 8);
    const gx0 = x0 - (ew - w) / 2;
    const gx1 = x1 + (ew - w) / 2;
    if (x < gx0 || x > gx1) continue;
    const d = Math.min(Math.abs(x - x0), Math.abs(x - x1));
    if (best && d >= best.d) continue;
    const edge = Math.min(6, Math.max(3, ew / 3));
    let zone = 'body';
    if (w < 14) { if (x < x0) zone = 'L'; else if (x > x1) zone = 'R'; } else if (x <= gx0 + edge) zone = 'L'; else if (x >= gx1 - edge) zone = 'R';
    best = { kind: 'block', laneIndex, block, zone, d };
  }
  if (best) {
    let level = null;
    if (best.zone === 'body') {
      const own = zones.filter((zone) => zone.ref.kind !== 'cross' && zone.ref.block === best.block.id);
      const parts = own.map((zone) => fadeZonePart(zone, x, y)).filter(Boolean);
      const edgeHit = parts.find((part) => part.part === 'edge');
      if (edgeHit) return fadeHit(edgeHit);
      const { top, height: laneHeight } = laneGeometry(lanes, scrollY).rows[laneIndex];
      const compact = isCompact(lanes);
      level = levelZone({
        x, y, x0: px(best.block.at), x1: px(blockEnd(best.block)), block: best.block, laneHeight, compact, ppf,
        frame: levelFrame({ top, laneHeight, compact }),
        blocked: { in: fadeBlockedByCrossfade(track, best.block, 'in'), out: fadeBlockedByCrossfade(track, best.block, 'out') },
      });
      if (!level && parts.length) return fadeHit(parts[0]);
    }
    return { kind: 'block', laneIndex: best.laneIndex, block: best.block, zone: best.zone, level };
  }
  const frame = (x + scrollLeft) / ppf;
  for (const gap of voidsOf(track)) {
    let a = px(gap.start);
    let b = px(gap.stop);
    if (b - a < 7) { a -= (7 - (b - a)) / 2; b = a + 7; }
    if ((x >= a && x <= b) || (frame >= gap.start && frame < gap.stop)) return { kind: 'void', laneIndex, gap };
  }
  return { kind: 'tail', laneIndex };
}

/**
 * Jonction sous le pointeur (clic droit) : deux blocs de la piste qui se touchent, à `JUNCTION_GRAB_PX` près de la
 * coupe, avec ou sans fondu enchaîné. `{ track, block, laneIndex, crossfade }` (`block` : celui de droite, comme
 * `crossfadeTarget` ; `crossfade` : durée posée en trames), sinon `null`.
 */
export function junctionAt({ recipe, lanes, x, y, ppf, scrollLeft = 0, scrollY = 0 }) {
  if (y < RULER_HEIGHT) return null;
  const laneIndex = laneAt(lanes, y, scrollY);
  const track = recipe?.tracks?.[laneIndex];
  if (!track) return null;
  const sorted = [...(track.blocks ?? [])].sort(byStart);
  let best = null;
  for (let index = 1; index < sorted.length; index += 1) {
    const left = sorted[index - 1];
    const right = sorted[index];
    if (blockEnd(left) !== right.at) continue;
    const distance = Math.abs(x - (right.at * ppf - scrollLeft));
    if (distance <= JUNCTION_GRAB_PX && (!best || distance < best.distance)) best = { distance, track: track.id, block: right.id, laneIndex, crossfade: right.crossfadeIn ?? 0 };
  }
  return best && { track: best.track, block: best.block, laneIndex: best.laneIndex, crossfade: best.crossfade };
}

/** Blocs touchés par le lasso `{ x0, y0, x1, y1 }` (px du canevas) ; `base` est gardée si `add` (Ctrl). */
export function lassoSelect({ recipe, lanes, rect, ppf, scrollLeft = 0, scrollY = 0, base = new Set(), add = false }) {
  const selected = add ? new Set(base) : new Set();
  const left = Math.min(rect.x0, rect.x1);
  const right = Math.max(rect.x0, rect.x1);
  const top = Math.min(rect.y0, rect.y1);
  const bottom = Math.max(rect.y0, rect.y1);
  const { rows } = laneGeometry(lanes, scrollY);
  (recipe?.tracks ?? []).forEach((track, index) => {
    const row = rows[index];
    if (!row || row.top + row.height < top || row.top > bottom) return;
    for (const block of track.blocks ?? []) {
      const x0 = block.at * ppf - scrollLeft;
      const x1 = blockEnd(block) * ppf - scrollLeft;
      if (x1 >= left && x0 <= right) selected.add(block.id);
    }
  });
  return selected;
}

// ---------------------------------------------------------------------------------------------- Aimant (Maj)

/** Repères d'aimantation : début, repères, plage I/O, aiguille et bords des blocs non écartés. */
export function snapCandidates({ recipe, exclude = new Set(), cursor = null, markIn = null, markOut = null }) {
  const candidates = [0, ...(recipe?.markers ?? [])];
  for (const value of [markIn, markOut, cursor]) if (value !== null && value !== undefined) candidates.push(value);
  for (const track of recipe?.tracks ?? []) {
    for (const block of track.blocks ?? []) {
      if (!exclude.has(block.id)) candidates.push(block.at, blockEnd(block));
    }
  }
  return candidates;
}

/** Plus petit écart (trames) qui amène l'un des `targets` sur un repère à moins de `threshold`, sinon `null`. */
export function snapOffset(targets, candidates, threshold) {
  let best = null;
  for (const target of targets) {
    for (const candidate of candidates) {
      const delta = candidate - target;
      if (Math.abs(delta) <= threshold && (!best || Math.abs(delta) < Math.abs(best.delta))) best = { delta, at: candidate };
    }
  }
  return best;
}

/**
 * Réglage de l'aimant pour un geste : `null` sans Maj, sinon les repères et le rayon (`SNAP_PX`) en trames.
 * Partagé par le déplacement, le rognage et le dépôt d'un son glissé (source ou panneau Médias).
 */
export function snapSettings({ shiftKey, recipe, exclude = new Set(), cursor = null, markIn = null, markOut = null, ppf }) {
  if (!shiftKey) return null;
  return { candidates: snapCandidates({ recipe, exclude, cursor, markIn, markOut }), threshold: Math.max(1, Math.round(SNAP_PX / ppf)) };
}

/** Aimant d'un bloc de `length` trames qui commence à `start` : son début ou sa fin se cale sur le repère le plus proche. */
export function snapSpan(start, length, snap) {
  const hit = snap ? snapOffset([start, start + length], snap.candidates ?? [], snap.threshold ?? 0) : null;
  return hit ? { start: start + hit.delta, snapAt: hit.at } : { start, snapAt: null };
}

/**
 * Dépôt d'un son glissé sur la ligne de temps (secondes) : même aimant que le déplacement d'un bloc posé.
 * @returns {{ at: number, snapAt: number|null }} position du début et repère atteint, en secondes.
 */
export function snapDrop({ atSeconds, durationSeconds, rate = TIMELINE_RATE, snap = null }) {
  const { start, snapAt } = snapSpan(atSeconds * rate, (Number(durationSeconds) || 0) * rate, snap);
  // Trame entière, comme la pose (`dropGesture`) : le libellé et l'aperçu montrent la position posée.
  return { at: Math.max(0, Math.round(start)) / rate, snapAt: snapAt === null ? null : snapAt / rate };
}

// ---------------------------------------------------------------------------------------------- Déplacer

function freeIntervals(track, exclude) {
  const blocks = (track.blocks ?? []).filter((block) => !exclude.has(block.id)).sort(byStart);
  const intervals = [];
  let cursor = 0;
  for (const block of blocks) { intervals.push([cursor, block.at]); cursor = blockEnd(block); }
  intervals.push([cursor, Infinity]);
  return intervals;
}

/** Intersection des décalages libres de chaque bloc : un groupe garde ses espacements. */
function moveIntervals(recipe, origins, exclude, laneDelta) {
  let common = [[-Infinity, Infinity]];
  for (const { block, laneIndex } of origins) {
    const free = freeIntervals(recipe.tracks[laneIndex + laneDelta], exclude)
      .filter(([a, b]) => b - a >= blockLength(block))
      .map(([a, b]) => [a - block.at, b - blockEnd(block)]);
    common = common.flatMap(([a, b]) => free.map(([c, d]) => [Math.max(a, c), Math.min(b, d)]).filter(([c, d]) => c <= d));
  }
  return common;
}

/** Dépôt libre visé, sinon calage dans le vide d'origine ; sur une autre piste, vide le plus proche. */
function moveDrop(intervals, wanted, keepHome) {
  const fits = intervals.find(([a, b]) => a <= wanted && wanted <= b);
  const home = keepHome ? intervals.find(([a, b]) => a <= 0 && b >= 0) : null;
  let best = null;
  for (const [a, b] of fits ? [fits] : home ? [home] : intervals) {
    const delta = clamp(wanted, a, b);
    const gap = Math.abs(delta - wanted);
    if (!best || gap < best.gap) best = { delta, gap };
  }
  return best;
}

/**
 * Déplacement à la souris. Un seul bloc : peut franchir un voisin vers un vide, changer de piste (`laneIndex` sous le
 * pointeur) et se caler au voisin si la place visée est occupée. Une sélection suit les mêmes règles, par translation
 * commune, avec ses pistes relatives conservées.
 * @returns {{ moves: { id: string, laneIndex: number, at: number }[], delta: number, snapAt: number|null } | null}
 *   `null` : aucun espace libre sur la piste visée (le bloc reste où il est).
 */
export function planMove({ recipe, ids, grabbed, dx, laneIndex, snap = null, pointer = null, overwrite = false }) {
  const set = new Set(ids);
  const origins = [...set].map((id) => ({ id, ...findBlock(recipe, id) })).filter((entry) => entry.block);
  if (!origins.length) return null;
  const from = origins.find((entry) => entry.id === grabbed)?.laneIndex ?? origins[0].laneIndex;
  const laneDelta = clamp((laneIndex ?? from) - from, -Math.min(...origins.map((entry) => entry.laneIndex)),
    recipe.tracks.length - 1 - Math.max(...origins.map((entry) => entry.laneIndex)));
  const hit = snap ? snapOffset(origins.flatMap(({ block }) => [block.at + dx, blockEnd(block) + dx]), snap.candidates ?? [], snap.threshold ?? 0) : null;
  const sameLane = laneDelta === 0 && origins.every((entry) => entry.laneIndex === from);
  const hovered = pointer === null ? null : recipe.tracks[from].blocks.find((block) => !set.has(block.id) && block.at <= pointer && pointer <= blockEnd(block));
  if (sameLane && hovered && !overwrite) {
    const boundary = pointer < (hovered.at + blockEnd(hovered)) / 2 ? hovered.at : blockEnd(hovered);
    const start = Math.min(...origins.map(({ block }) => block.at));
    const span = Math.max(...origins.map(({ block }) => blockEnd(block))) - start;
    const moves = origins.map(({ id, block }) => ({ id, laneIndex: from, at: boundary + block.at - start }));
    const pushed = recipe.tracks[from].blocks.filter((block) => !set.has(block.id) && block.at >= boundary)
      .map((block) => ({ id: block.id, laneIndex: from, at: block.at + span }));
    return { moves, pushed, delta: boundary - start, snapAt: null, grabbed, insertion: boundary };
  }
  const best = moveDrop(moveIntervals(recipe, origins, set, laneDelta), dx + (hit?.delta ?? 0), laneDelta === 0);
  if (!best) return null;
  const delta = Math.round(best.delta);
  return { moves: origins.map(({ id, block, laneIndex: lane }) => ({ id, laneIndex: lane + laneDelta, at: block.at + delta })), delta, snapAt: hit ? hit.at : null, grabbed };
}

/** Enchaînés internes au groupe d'origine, restaurés sur les blocs de destination de gauche à droite. */
function internalCrossfadeGestures(entries) {
  return [...entries].sort((a, b) => byStart(a.block, b.block)).flatMap((right) => {
    if (!(right.block.crossfadeIn > 0)) return [];
    const left = entries.find((entry) => entry.laneIndex === right.laneIndex && blockEnd(entry.block) === right.block.at);
    return left ? [{ kind: 'setCrossfade', track: right.track, rightBlock: right.id, duration: right.block.crossfadeIn }] : [];
  });
}

/** Gestes du moteur d'un déplacement décidé par `planMove` ; vide si rien ne bouge. */
export function moveGestures(recipe, plan) {
  if (!plan) return [];
  if (plan.insertion !== undefined) {
    const entries = plan.moves.map((move) => ({ ...move, ...findBlock(recipe, move.id) }));
    return [
      ...deleteGestures(recipe, plan.moves.map((move) => move.id)),
      // Déplacer la suite ensemble conserve les fondus de ses jonctions internes.
      ...(plan.pushed.length ? [{ kind: 'moveBlocks', ids: plan.pushed.map((move) => move.id),
        delta: plan.pushed[0].at - findBlock(recipe, plan.pushed[0].id).block.at }] : []),
      ...entries.map((entry, index) => ({ kind: 'pasteBlock', track: entry.track.id, id: entry.id,
        clip: { source: recipe.sources.find((source) => source.id === entry.block.sourceId), block: { ...entry.block, at: 0, crossfadeIn: 0 } },
        placement: { kind: 'drop', at: plan.moves[index].at } })),
      ...internalCrossfadeGestures(entries.map((entry) => ({ ...entry, track: entry.track.id }))),
    ];
  }
  if (plan.delta === 0 && plan.moves.every((move) => findBlock(recipe, move.id)?.laneIndex === move.laneIndex)) return [];
  const laneDelta = plan.moves[0].laneIndex - findBlock(recipe, plan.moves[0].id).laneIndex;
  if (plan.moves.length === 1 || laneDelta !== 0) {
    // Translation verticale : libérer d'abord les pistes de destination. Deux blocs d'une même piste vont sur
    // la même autre piste ; leurs destinations finales sont disjointes. Aucun recouvrement intermédiaire.
    const moves = [...plan.moves].sort((a, b) => laneDelta > 0 ? b.laneIndex - a.laneIndex : a.laneIndex - b.laneIndex)
      .map((move) => ({ kind: 'moveBlock', track: findBlock(recipe, move.id).track.id, id: move.id, destination: recipe.tracks[move.laneIndex].id, at: move.at }));
    // Chaque déplacement peut rompre une jonction : la rétablir après le dernier bloc, dans le même lot.
    const fades = internalCrossfadeGestures(moves.map((move) => ({
      ...findBlock(recipe, move.id), track: move.destination, id: move.id,
    })));
    return [...moves, ...fades];
  }
  return [{ kind: 'moveBlocks', ids: plan.moves.map((move) => move.id), delta: plan.delta }];
}

// ---------------------------------------------------------------------------------------------- Rogner / allonger

/**
 * Rognage d'un bord (`side` 'L' début, 'R' fin) décidé par la souris : borné par le fichier source, le voisin et la
 * durée minimale. Un bloc posé à zéro garde la règle B : son bord gauche suit la souris, un vide apparaît au début.
 * @returns {{ gesture: object, preview: { at: number, in: number, out: number }, limit: 'L'|'R'|null, snapAt: number|null }}
 */
export function planTrim({ recipe, id, side, dx, snap = null }) {
  const found = findBlock(recipe, id);
  if (!found) return null;
  const { block, track } = found;
  const source = recipe.sources.find((candidate) => candidate.id === block.sourceId);
  const sourceLength = source?.length ?? block.out;
  const original = { at: block.at, in: block.in, out: block.out };
  const minimum = minFrames(recipe);
  const others = track.blocks.filter((other) => other.id !== id);
  const threshold = snap?.threshold ?? 0;
  const candidates = snap?.candidates ?? [];
  let limit = null;
  let snapAt = null;
  if (side === 'R') {
    let out = original.out + dx;
    const hit = snap ? snapOffset([original.at + (out - original.in)], candidates, threshold) : null;
    if (hit) { out += hit.delta; snapAt = hit.at; }
    const next = others.filter((other) => other.at >= blockEnd(block) - 1).sort(byStart)[0];
    let max = sourceLength;
    if (next) max = Math.min(max, original.in + (next.at - original.at));
    out = clamp(out, original.in + minimum, max);
    if (out === sourceLength && dx > 0) limit = 'R';
    const preview = { at: original.at, in: original.in, out };
    return { gesture: { kind: 'trimEnd', track: track.id, id, at: preview.at + (out - preview.in) }, preview, limit, snapAt };
  }
  let delta = dx;
  const hit = snap ? snapOffset([original.at + delta], candidates, threshold) : null;
  if (hit) { delta += hit.delta; snapAt = hit.at; }
  const previous = others.filter((other) => blockEnd(other) <= original.at + 1).sort((a, b) => blockEnd(b) - blockEnd(a))[0];
  const lowest = Math.max(-original.in, (previous ? blockEnd(previous) : 0) - original.at);
  if (delta <= -original.in && dx < 0) limit = 'L';
  delta = clamp(delta, lowest, original.out - original.in - minimum);
  if (original.in + delta === 0 && dx < 0) limit = 'L';
  const preview = { at: original.at + delta, in: original.in + delta, out: original.out };
  return { gesture: { kind: 'trimStart', track: track.id, id, at: preview.at }, preview, limit, snapAt };
}

// ---------------------------------------------------------------------------------------------- Aperçu

/**
 * Lignes de temps (`timelineLanes`) avec l'aperçu d'un geste en cours : blocs déplacés (`moves`) ou rognés
 * (`trim`). Aucun appel au moteur : le geste n'est envoyé qu'au relâchement.
 */
export function previewLanes(lanes, preview, rate = TIMELINE_RATE) {
  if (!preview) return lanes;
  const moves = new Map((preview.moves ?? []).map((move) => [move.id, move]));
  const trim = preview.trim ? { id: preview.id, ...preview.trim } : null;
  // Niveaux en cours de réglage (gain en dB, fondus en secondes) : le dessin suit la souris.
  const levels = new Map((preview.levels ?? []).map((level) => [level.id, level]));
  if (!moves.size && !trim && !levels.size) {
    return lanes;
  }
  if (levels.size && !moves.size && !trim) {
    return lanes.map((lane) => ({ ...lane, blocks: lane.blocks.map((block) => (levels.has(block.id) ? { ...block, ...levels.get(block.id) } : block)) }));
  }
  const moved = [];
  const stripped = lanes.map((lane) => ({
    ...lane,
    blocks: lane.blocks.filter((block) => {
      if (!moves.has(block.id)) return true;
      moved.push(block);
      return false;
    }).map((block) => (trim && block.id === trim.id
      ? { ...block, start: trim.at / rate, sourceStart: trim.in / rate, duration: (trim.out - trim.in) / rate }
      : block)),
  }));
  for (const block of moved) {
    const move = moves.get(block.id);
    const lane = stripped[move.laneIndex];
    if (lane) lane.blocks = [...lane.blocks, { ...block, start: move.at / rate }].sort((a, b) => a.start - b.start);
  }
  return stripped;
}

// ---------------------------------------------------------------------------------------------- Gestes de la barre

function freeId(prefix, used) {
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

/**
 * Poser E / W / D : `kind` 'E' à la fin de la piste cible, 'W' insère à `at` (les pistes qui suivent le temps
 * suivent), 'D' écrase à `at`. `at` : point d'entrée de la ligne de temps, sinon l'aiguille (trames).
 */
export function poseGesture({ kind, recipe, laneIndex, source, piece, at, blockId }) {
  const track = recipe?.tracks?.[laneIndex];
  if (!track || !piece) return null;
  const frame = Math.max(0, Math.round(at ?? 0));
  const placement = kind === 'E' ? { kind: 'append' } : kind === 'W' ? { kind: 'insert', at: frame } : { kind: 'overwrite', at: frame };
  return { kind: 'place', track: track.id, id: blockId, source, sourceIn: piece.sourceIn, sourceOut: piece.sourceOut, placement };
}

/** W sur une piste qui ne suit pas le temps : le moteur l'applique comme D (rien ne bouge) ; l'interface le dit. */
export const poseOnFrozenTrack = (recipe, laneIndex, kind) => kind === 'W' && recipe?.tracks?.[laneIndex]?.followTime === false;

/** Un geste par bloc sélectionné : « Suppr » laisse un vide. */
export function deleteGestures(recipe, ids) {
  return [...ids].map((id) => ({ id, found: findBlock(recipe, id) })).filter((entry) => entry.found)
    .map(({ id, found }) => ({ kind: 'deleteBlock', track: found.track.id, id }));
}

/** Refermer le vide `gap` de la piste `laneIndex` : la suite de cette piste recule. */
export function closeGapGesture(recipe, laneIndex, gap) {
  const track = recipe?.tracks?.[laneIndex];
  return track && gap ? { kind: 'closeGap', track: track.id, at: gap.start } : null;
}

/**
 * Couper au curseur : les blocs sélectionnés qui contiennent l'aiguille ; sans sélection, ceux de la piste cible.
 * Un geste par piste concernée (le moteur coupe le bloc de la piste sous l'aiguille).
 */
export function splitGestures({ recipe, selection, laneIndex, cursor }) {
  const tracks = recipe?.tracks ?? [];
  const under = (track) => (track.blocks ?? []).some((block) => block.at < cursor && cursor < blockEnd(block) && (!selection.size || selection.has(block.id)));
  const wanted = selection.size ? tracks.filter(under) : [tracks[laneIndex]].filter((track) => track && under(track));
  return wanted.map((track) => ({ kind: 'splitAt', track: track.id, at: cursor }));
}

/** Coller à l'aiguille ; une place occupée déclenche W (D sur une piste figée). */
export function pasteGesture({ recipe, laneIndex, clip, at }) {
  const track = recipe?.tracks?.[laneIndex];
  if (!track || !clip) return null;
  const used = new Set(recipe.tracks.flatMap((entry) => entry.blocks.map((block) => block.id)));
  const anchor = Math.max(0, Math.round(at));
  const occupied = track.blocks.some((block) => block.at < anchor + blockLength(clip.block) && blockEnd(block) > anchor);
  return { kind: 'pasteBlock', track: track.id, id: freeId('block', used), clip, placement: { kind: occupied ? 'insert' : 'drop', at: anchor } };
}

/** Bloc sélectionné à copier : le premier de la sélection dans l'ordre du temps (un seul bloc, comme la maquette). */
export function copyTarget(recipe, selection) {
  const blocks = [...selection].map((id) => findBlock(recipe, id)).filter(Boolean).sort((a, b) => a.block.at - b.block.at);
  return blocks.length ? { track: blocks[0].track.id, id: blocks[0].block.id } : null;
}

/** Tous les blocs copiés, avec leurs positions d'origine (le Clip moteur est recalé à zéro). */
export function copyTargets(recipe, selection) {
  return [...selection].map((id) => findBlock(recipe, id)).filter(Boolean)
    .sort((a, b) => a.block.at - b.block.at || a.laneIndex - b.laneIndex)
    .map(({ track, block, laneIndex }) => ({ track: track.id, id: block.id, at: block.at, laneIndex, crossfadeIn: block.crossfadeIn ?? 0 }));
}

/** Collage groupé : pistes relatives et espacements gardés ; place occupée = une seule ouverture comme W. */
export function pasteGestures({ recipe, laneIndex, clips, at }) {
  if (!clips?.length) return [];
  const first = clips[0];
  const minLane = Math.min(...clips.map((entry) => entry.laneIndex));
  const maxLane = Math.max(...clips.map((entry) => entry.laneIndex));
  if (maxLane - minLane >= recipe.tracks.length) return null;
  const shift = clamp(laneIndex - first.laneIndex, -minLane, recipe.tracks.length - 1 - maxLane);
  const entries = clips.map((entry) => ({ ...entry, lane: entry.laneIndex + shift, offset: entry.at - first.at }));
  if (entries.length === 1) return [pasteGesture({ recipe, laneIndex, clip: first.clip, at })];
  const anchor = Math.max(0, Math.round(at));
  const occupied = entries.some(({ lane, offset, clip }) => recipe.tracks[lane].blocks.some((block) =>
    block.at < anchor + offset + blockLength(clip.block) && blockEnd(block) > anchor + offset));
  const used = new Set(recipe.tracks.flatMap((track) => track.blocks.map((block) => block.id)));
  const pastes = entries.map(({ lane, offset, clip }) => {
    const id = freeId('block', used); used.add(id);
    return { kind: 'pasteBlock', track: recipe.tracks[lane].id, id, clip, placement: { kind: 'drop', at: anchor + offset } };
  });
  if (occupied) return [{ kind: 'insertPasteGroup', at: anchor, entries: entries.map((entry, index) => ({
    track: pastes[index].track, id: pastes[index].id, clip: entry.clip, offset: entry.offset, crossfadeIn: entry.crossfadeIn ?? 0,
  })) }];
  const fades = internalCrossfadeGestures(entries.map((entry, index) => ({
    laneIndex: entry.laneIndex, block: { ...entry.clip.block, at: entry.at, crossfadeIn: entry.crossfadeIn },
    track: pastes[index].track, id: pastes[index].id,
  })));
  return [...pastes, ...fades];
}

/** Repère suivant (`direction` 1) ou précédent (-1) l'aiguille, ou `null`. */
export function neighbourMarker(markers, cursor, direction) {
  const wanted = (markers ?? []).filter((marker) => (direction > 0 ? marker > cursor : marker < cursor));
  if (!wanted.length) return null;
  return direction > 0 ? Math.min(...wanted) : Math.max(...wanted);
}

/** Plage à montrer par Z : la plage I → O, sinon les blocs sélectionnés, sinon tout (`null`). En secondes. */
export function zoomTarget({ recipe, markIn, markOut, selection, rate = TIMELINE_RATE }) {
  if (markIn !== null && markOut !== null) return { from: markIn, to: markOut };
  const blocks = [...selection].map((id) => findBlock(recipe, id)).filter(Boolean).map((entry) => entry.block);
  if (!blocks.length) return null;
  return { from: Math.min(...blocks.map((block) => block.at)) / rate, to: Math.max(...blocks.map(blockEnd)) / rate };
}

/**
 * Vue de « Tout voir (Z) » : la plage ou la sélection, sinon tout le montage (un montage court est cadré lui aussi,
 * pas laissé sur l'étendue d'une minute) ; un montage vide revient au zoom le plus large.
 * @returns {{ zoom: number, anchor: { time: number, x: number }|null }}
 */
export function zoomView({ recipe, markIn, markOut, selection, extent, rate = TIMELINE_RATE }) {
  const target = zoomTarget({ recipe, markIn, markOut, selection, rate })
    ?? (recipe?.length > 0 ? { from: 0, to: recipe.length / rate } : null);
  if (!target) return { zoom: ZOOM_MIN, anchor: null };
  const wanted = Math.max(0.3, target.to - target.from) * 1.2;
  const pad = (wanted - (target.to - target.from)) / 2;
  return { zoom: clampZoom(extent / wanted), anchor: { time: Math.max(0, target.from - pad), x: 0 } };
}

// ---------------------------------------------------------------------------------------------- Historique

/** Historique propre à la séance : états antérieurs (`past`) et rétablissables (`future`), chacun avec son libellé. */
export const EMPTY_HISTORY = Object.freeze({ past: Object.freeze([]), future: Object.freeze([]) });
export const HISTORY_LIMIT = 100;

/** Nouveau geste : l'état d'avant est gardé, ce qui était à rétablir est perdu. */
export function pushHistory(history, entry) {
  return { past: [...history.past, entry].slice(-HISTORY_LIMIT), future: [] };
}

/** Annuler : rend `{ history, restore }` où `restore` est l'état à reprendre ; `current` est gardé pour rétablir. */
export function undoHistory(history, current) {
  const entry = history.past[history.past.length - 1];
  if (!entry) return null;
  return {
    history: { past: history.past.slice(0, -1), future: [...history.future, { label: entry.label, state: current }] },
    restore: entry.state, label: entry.label,
  };
}

export function redoHistory(history, current) {
  const entry = history.future[history.future.length - 1];
  if (!entry) return null;
  return {
    history: { past: [...history.past, { label: entry.label, state: current }], future: history.future.slice(0, -1) },
    restore: entry.state, label: entry.label,
  };
}
