// Ligne de temps de l'atelier (portage de la maquette) : fonctions pures, sans IPC ni DOM.
// Géométrie des pistes, formats de temps, silences du fichier produit, gestes de pose (glisser un son de la
// source ou du panneau Médias) et liste du panneau Médias. Le moteur Rust reste l'autorité sur la recette.
import { normalizeSearchText } from '../../utils/frenchText.js';
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { pathKey } from '../../utils/fileUtils.js';

/** Hauteurs de la maquette (px) : règle, piste, piste seule et vide, rangée « nouvelle piste ». */
export const RULER_HEIGHT = 26;
export const LANE_HEIGHT = 56;
export const LANE_HEIGHT_COMPACT = 34;
/** Hauteur réglable d'une piste (maquette `LHMIN`/`LHMAX`) ; sous `HEADER_COMPACT_BELOW`, l'en-tête tient sur une ligne. */
export const TRACK_HEIGHT_MIN = 32;
export const TRACK_HEIGHT_MAX = 160;
export const HEADER_COMPACT_BELOW = 44;
export const HEADER_TIGHT_BELOW = 54;
/** Demi-épaisseur (px) de la bande d'attrape du bord bas d'une piste. */
export const EDGE_GRAB_PX = 3;
export const MAX_TRACKS = 4;
/** Déplacement minimal (px) avant qu'un appui sur la forme d'onde devienne un glisser. */
export const DRAG_THRESHOLD = 5;

/** m:ss,d (dixième tronqué), comme l'aiguille de la maquette. */
export function formatClock(seconds, decimal = ',') {
  const tenths = Math.floor(Math.max(0, Math.round((Number(seconds) || 0) * 1000)) / 100);
  const minutes = Math.floor(tenths / 600);
  const secs = Math.floor(tenths / 10) % 60;
  return `${minutes}:${String(secs).padStart(2, '0')}${decimal}${tenths % 10}`;
}

/** Durée m:ss, avec un dixième quand ce n'est pas une seconde ronde (maquette `fmtD`). */
export function formatSpan(seconds, decimal = ',') {
  const tenths = Math.round(Math.max(0, Number(seconds) || 0) * 10);
  const whole = Math.floor(tenths / 10);
  const base = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  return tenths % 10 ? `${base}${decimal}${tenths % 10}` : base;
}

/** Une seule piste sans bloc : piste basse avec l'invite « Glissez un son ici ». */
export function isCompact(lanes) {
  return lanes.length === 1 && lanes[0].blocks.length === 0;
}

export function newRowHeight(lanes) {
  return lanes.length < MAX_TRACKS ? 24 : 6;
}

/** Hauteur tirée au geste, bornée à 32..160 px : tirer au-delà d'un bout s'arrête à ce bout. */
export function boundTrackHeight(height) {
  const value = Number(height);
  if (!Number.isFinite(value)) return LANE_HEIGHT;
  return Math.min(TRACK_HEIGHT_MAX, Math.max(TRACK_HEIGHT_MIN, Math.round(value)));
}

/** Hauteur relue (mémoire, piste) : une valeur absente ou illisible rend le défaut (56), sinon bornée à 32..160 px. */
export function clampTrackHeight(height) {
  const value = Number(height);
  if (!Number.isFinite(value) || value <= 0) return LANE_HEIGHT;
  return boundTrackHeight(value);
}

/**
 * Haut et hauteur de chaque piste (px, règle comprise), et bas de la dernière. Chaque piste a sa hauteur
 * (`lane.height`, préférence d'affichage) ; la piste seule et vide reste basse. `scrollY` décale les pistes sous la
 * règle, qui reste fixe.
 */
export function laneGeometry(lanes, scrollY = 0) {
  const compact = isCompact(lanes);
  let top = RULER_HEIGHT - (Number(scrollY) || 0);
  const rows = lanes.map((lane) => {
    const height = compact ? LANE_HEIGHT_COMPACT : clampTrackHeight(lane.height);
    const row = { id: lane.id, top, height };
    top += height;
    return row;
  });
  return { rows, bottom: top };
}

/** Hauteur naturelle de la zone des pistes : règle, pistes, rangée « nouvelle piste ». */
export function contentHeight(lanes) {
  return laneGeometry(lanes).bottom + newRowHeight(lanes);
}

/** Défilement vertical maximal des pistes pour une zone visible de `viewHeight` px. */
export function maxTrackScroll(lanes, viewHeight) {
  const { rows, bottom } = laneGeometry(lanes);
  const overflow = Math.max(0, bottom + newRowHeight(lanes) - (Number(viewHeight) || 0));
  // Si la dernière piste dépasse la fenêtre, garder son bord bas accessible à la molette.
  const first = rows.find(row => row.top - RULER_HEIGHT >= overflow);
  return first ? first.top - RULER_HEIGHT : overflow;
}

/** Après un ciblage, conserver le maximum de pistes visibles au-dessus de la cible. */
export function targetTrackScroll(lanes, viewHeight, scroll, index) {
  const { rows } = laneGeometry(lanes);
  const target = rows[index];
  // Cible déjà entière à l'écran : ne rien déplacer sous le pointeur après la molette.
  if (target.top >= scroll + RULER_HEIGHT && target.top + target.height <= scroll + viewHeight) return scroll;
  const minimum = target.top + target.height - viewHeight;
  const first = rows.findLast(row => row.top <= scroll + RULER_HEIGHT && row.top <= target.top);
  if (first.top - RULER_HEIGHT >= minimum) return first.top - RULER_HEIGHT;
  const fit = rows.find(row => row.top - RULER_HEIGHT >= minimum && row.top <= target.top);
  return (fit ?? target).top - RULER_HEIGHT;
}

/** Défilement demandé pour aller au bas des pistes (une piste vient d'être ajoutée), borné ensuite par la zone. */
export const TRACK_SCROLL_END = 1e6;

/** Défilement effectif : borné à `0..maxTrackScroll` ; aucun tant que la zone n'est pas mesurée (`viewHeight` nul). */
export function boundTrackScroll(lanes, viewHeight, scroll) {
  const max = viewHeight ? maxTrackScroll(lanes, viewHeight) : 0;
  return Math.min(Math.max(0, Number(scroll) || 0), max);
}

/** Hauteur minimale de la zone : la règle, la rangée « nouvelle piste » et 44 px de pistes (maquette `setTlHeight`). */
export function minBodyHeight(lanes) {
  return RULER_HEIGHT + newRowHeight(lanes) + Math.min(laneGeometry(lanes).bottom - RULER_HEIGHT, HEADER_COMPACT_BELOW);
}

/** Mise en page de l'en-tête d'une piste : `sm` sur une ligne (sous 44 px), `tight` resserré (sous 54 px). */
export function headerLayout(height, compact = false) {
  return { sm: compact || height < HEADER_COMPACT_BELOW, tight: !compact && height < HEADER_TIGHT_BELOW };
}

/**
 * Bords bas tirables (px du canevas) : un par piste, sauf la piste seule et vide, et pas sous la règle. La bande
 * d'attrape s'étend de `EDGE_GRAB_PX` de part et d'autre (maquette `edgeAt`).
 */
export function trackEdges(lanes, scrollY = 0) {
  if (isCompact(lanes)) return [];
  return laneGeometry(lanes, scrollY).rows
    .map((row, index) => ({ index, y: row.top + row.height }))
    .filter((edge) => edge.y >= RULER_HEIGHT);
}

/** Piste dont le bord bas est sous l'ordonnée `y` (à `EDGE_GRAB_PX` près), sinon `-1`. */
export function edgeAt(lanes, y, scrollY = 0) {
  if (y < RULER_HEIGHT) return -1;
  return trackEdges(lanes, scrollY).find((edge) => Math.abs(y - edge.y) <= EDGE_GRAB_PX)?.index ?? -1;
}

/** Étendue de la ligne de temps (s) : le montage et 5 % de marge, une minute au moins. */
export function timelineExtent(durationSeconds) {
  return Math.max((Number(durationSeconds) || 0) * 1.05, 60);
}

/**
 * Piste visée sous l'ordonnée `y` : rang de piste, `lanes.length` pour la zone « nouvelle piste » (si moins de
 * quatre pistes), `-1` sur la règle ou hors zone.
 */
export function laneAt(lanes, y, scrollY = 0) {
  const { rows, bottom } = laneGeometry(lanes, scrollY);
  if (y < RULER_HEIGHT) return -1;
  const hit = rows.findIndex((row) => y >= row.top && y < row.top + row.height);
  if (hit >= 0) return hit;
  return y >= bottom && lanes.length < MAX_TRACKS ? lanes.length : -1;
}

/**
 * Silences du fichier produit : intervalles de `[0, length]` (trames) où aucune piste ne joue, début compris.
 * La fin du montage n'en est pas un (le fichier s'arrête au dernier bloc).
 */
export function silentGaps(recipe) {
  const length = recipe?.length ?? 0;
  const spans = (recipe?.tracks ?? []).flatMap((track) => track.blocks ?? [])
    .map((block) => [block.at, block.at + block.out - block.in])
    .sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let cursor = 0;
  for (const [from, to] of spans) {
    if (from > cursor) gaps.push({ start: cursor, stop: Math.min(from, length) });
    cursor = Math.max(cursor, to);
  }
  return gaps.filter((gap) => gap.stop > gap.start);
}

function freeId(prefix, used) {
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n += 1;
  return `${prefix}-${n}`;
}

export function nextBlockId(recipe) {
  return freeId('block', new Set((recipe?.tracks ?? []).flatMap((track) => (track.blocks ?? []).map((block) => block.id))));
}

export function nextTrackId(recipe) {
  return freeId('track', new Set((recipe?.tracks ?? []).map((track) => track.id)));
}

/**
 * Source de la recette pour `path` : celle déjà employée (même fichier : aucune double entrée, le moteur refuse
 * deux formes d'un même son), sinon un identifiant libre à inspecter.
 * @returns {{ existing: object|null, id: string }}
 */
export function recipeSourceFor(recipe, path) {
  const existing = (recipe?.sources ?? []).find((source) => pathKey(source.path) === pathKey(path)) ?? null;
  if (existing) return { existing, id: existing.id };
  return { existing: null, id: freeId('source', new Set((recipe?.sources ?? []).map((source) => source.id))) };
}

/** Durée du son entier posé depuis Médias : la source du moteur prime sur les métadonnées. */
export function mediaDropDuration(recipe, item, inspected) {
  const source = recipeSourceFor(recipe, item.path).existing ?? inspected;
  return source ? source.length / (recipe?.timelineRate || TIMELINE_RATE) : (item.durationSecs ?? 1);
}

/**
 * Morceau qui partira de la source : la plage Entrée → Sortie, sinon le son entier (trames de la ligne de temps).
 * `null` si rien n'est à prendre (sortie avant l'entrée, son vide).
 */
export function sourcePiece(range) {
  if (!range?.ok) return null;
  return { sourceIn: range.inFrame, sourceOut: range.outFrame, frames: range.frames, whole: range.whole };
}

/**
 * Geste de pose d'un glisser lâché sur la ligne de temps. `at` en trames ; `overwrite` (Ctrl tenu) écrase la zone
 * recouverte, sinon le moteur cale le bloc au bord libre le plus proche (`drop`).
 */
export function dropGesture({ track, blockId, source, sourceIn, sourceOut, at, overwrite = false }) {
  const frame = Math.max(0, Math.round(at));
  return {
    kind: 'place',
    track,
    id: blockId,
    source,
    sourceIn,
    sourceOut,
    placement: overwrite ? { kind: 'overwrite', at: frame } : { kind: 'drop', at: frame },
  };
}

/**
 * Aperçu du dépôt, en secondes. Calage vérifié contre `gestures/blocks.rs::free_drop` par la fixture
 * commune `scripts/fixtures/audio-workshop/free-drop.json` : bord gauche à égalité,
 * sinon premier espace suffisant après l'obstacle. Le moteur reste l'autorité au lâcher.
 */
export function dropPreview({ recipe, laneIndex, at, duration, overwrite = false }) {
  const rate = recipe?.timelineRate || TIMELINE_RATE;
  const start = Math.max(0, Math.round(at * rate));
  const length = Math.round(duration * rate);
  const blocks = [...(recipe?.tracks[laneIndex]?.blocks ?? [])].sort((a, b) => a.at - b.at);
  const end = (block) => block.at + block.out - block.in;
  if (overwrite) {
    return {
      at: start / rate,
      covered: blocks.filter((block) => block.at < start + length && end(block) > start)
        .map((block) => ({ start: Math.max(start, block.at) / rate, stop: Math.min(start + length, end(block)) / rate })),
    };
  }
  const index = blocks.findIndex((block) => end(block) > start);
  if (index < 0) return { at: start / rate, covered: [] };
  const obstacle = blocks[index];
  const gapStart = index > 0 ? end(blocks[index - 1]) : 0;
  const left = obstacle.at - length;
  if (left >= gapStart && (start < obstacle.at || start - obstacle.at <= end(obstacle) - start)) {
    return { at: Math.min(start, left) / rate, covered: [] };
  }
  for (let i = index; i < blocks.length; i += 1) {
    const from = end(blocks[i]);
    if (!blocks[i + 1] || blocks[i + 1].at - from >= length) return { at: from / rate, covered: [] };
  }
}

/**
 * Gestes d'un dépôt dans l'ordre : `addTrack` d'abord si le dépôt vise la zone « nouvelle piste », puis la pose.
 * @param {{ recipe: object, laneIndex: number, source: object, piece: { sourceIn: number, sourceOut: number },
 *   atSeconds: number, overwrite?: boolean }} drop
 */
export function dropGestures({ recipe, laneIndex, source, piece, atSeconds, overwrite = false }) {
  const tracks = recipe?.tracks ?? [];
  if (!piece || laneIndex < 0 || laneIndex > tracks.length || laneIndex >= MAX_TRACKS) return [];
  const gestures = [];
  let track = tracks[laneIndex]?.id;
  if (!track) {
    track = nextTrackId(recipe);
    gestures.push({ kind: 'addTrack', id: track });
  }
  gestures.push(dropGesture({
    track, blockId: nextBlockId(recipe), source, sourceIn: piece.sourceIn, sourceOut: piece.sourceOut,
    at: (Number(atSeconds) || 0) * (recipe?.timelineRate || TIMELINE_RATE), overwrite,
  }));
  return gestures;
}

/** Filtres du panneau Médias (Images et ZIP grisés : l'atelier est audio). */
export const MEDIA_FILTERS = ['all', 'images', 'audio', 'zip', 'unused', 'recipe'];

/**
 * Sons du panneau Médias de l'atelier : audio seulement, filtre, étiquette et recherche par nom.
 * @param {object[]} items `collectMediaLibrary`
 * @param {{ filter?: string, tag?: string|null, query?: string, mediaTags?: Record<string, string[]>,
 *   recipes?: Record<string, object> }} options
 */
export function workshopMediaItems(items, { filter = 'all', tag = null, query = '', mediaTags = {}, recipes = {} } = {}) {
  const wanted = normalizeSearchText(query.trim());
  const recipeKeys = new Set(Object.keys(recipes ?? {}).map(pathKey));
  return (items ?? []).filter((item) => {
    if (item.kind !== 'audio') return false;
    if (filter === 'images' || filter === 'zip') return false;
    if (filter === 'unused' && (item.projectUsedCount > 0 || item.recipeSource)) return false;
    if (filter === 'recipe' && !recipeKeys.has(pathKey(item.path))) return false;
    if (tag && !(mediaTagsOf(mediaTags, item.path)).includes(tag)) return false;
    return !wanted || normalizeSearchText(item.name).includes(wanted);
  });
}

/**
 * Sélection du panneau Médias après la création d'un extrait : la ligne du son créé, quel que soit le filtre en
 * cours (le filtre, l'étiquette et la recherche reviennent à « Tout » pour que la ligne soit visible).
 * `null` tant que le son n'est pas dans la médiathèque.
 */
export function revealMediaItem(items, path) {
  const found = (items ?? []).find((item) => item.kind === 'audio' && pathKey(item.path) === pathKey(path));
  return found ? { id: found.id, filter: 'all', tag: null, query: '' } : null;
}

export function mediaTagsOf(mediaTags, path) {
  const key = pathKey(path);
  for (const [tagPath, tags] of Object.entries(mediaTags ?? {})) if (pathKey(tagPath) === key) return tags ?? [];
  return [];
}

/** Son ouvert dans la source depuis une ligne du panneau Médias. */
export function sourceFromMedia(item, meta = null) {
  if (!item?.path) return null;
  const durationSecs = meta?.duration_secs;
  return { path: item.path, name: item.name, ...(durationSecs > 0 ? { durationSecs } : {}) };
}

/** Piste cible après le retrait de la piste `removed` : elle ne saute que si la piste retirée la précède ou l'est. */
export function targetAfterRemoval(current, removed) {
  return removed >= 0 && removed <= current ? Math.max(0, current - 1) : current;
}

/** Morceau borné à la source inspectée (décodage exact) : jamais au-delà de ses trames. */
export function clampPieceToSource(piece, source) {
  return { ...piece, sourceOut: Math.min(piece.sourceOut, source.length) };
}

/** Pendant l'écriture d'un extrait, ni changement de source ni validation : l'extrait y perdrait sa suite. */
export function workshopBusyForbids({ extractBusy }) {
  return extractBusy === true;
}
