// Écoute rapide de la médiathèque, à la manière du Coup d'œil de macOS : Espace sur le son
// sélectionné ouvre un petit aperçu qui lit le son sur le transport natif (`createRoutedAudioPlayer('library')`,
// jamais d'URL blob) ; la barre se clique et se glisse (saut) ; les flèches passent au son voisin et l'aperçu
// suit ; Espace ou Échap ferme. Le double clic sur un son ouvre l'atelier (#15), sur une image l'aperçu.
// Ce module ne contient que des règles pures et le contrôleur du lecteur, testables sans React.
import { createRoutedAudioPlayer, USAGE_LIBRARY } from '../../audio/transportRouting.js';

/** Ce que fait le double clic sur une tuile : l'atelier pour un son présent sur le disque, l'aperçu sinon. */
export function tileDoubleClickAction(item) {
  return item?.kind === 'audio' && item.exists ? 'workshop' : 'preview';
}

/**
 * Touche reçue pendant que l'aperçu est ouvert : `close` (Espace, Échap), `next` / `prev` (flèches), ou `null`
 * (la touche suit son chemin ordinaire). Dans un champ de saisie (étiquettes), seule Échap ferme.
 */
export function quickLookKeyAction(key, { typing = false } = {}) {
  if (key === 'Escape') return 'close';
  if (typing) return null;
  if (key === ' ' || key === 'Spacebar') return 'close';
  if (key === 'ArrowDown' || key === 'ArrowRight') return 'next';
  if (key === 'ArrowUp' || key === 'ArrowLeft') return 'prev';
  return null;
}

/**
 * Index de l'élément montré après une flèche. Depuis un son, on passe au son voisin (les images et archives
 * intercalées sont sautées) ; depuis un autre média, à l'élément voisin. Aux bords, l'aperçu reste où il est.
 */
export function quickLookNeighbour(items, index, delta) {
  const current = items[index];
  if (!current || !delta) return index;
  const step = delta > 0 ? 1 : -1;
  for (let next = index + step; next >= 0 && next < items.length; next += step) {
    if (current.kind !== 'audio' || items[next]?.kind === 'audio') return next;
  }
  return index;
}

/** Position relative (0 à 1) d'un pointeur dans la barre ; hors de la barre, bornée à ses bords. */
export function seekRatio(clientX, rect) {
  if (!rect || !(rect.width > 0)) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

/**
 * Lecteur d'un aperçu : ouvre le son sur le transport de la médiathèque, le lit tout de suite (lecture
 * automatique gardée), publie son état à chaque événement et le libère à la fermeture.
 * @param {string} path
 * @param {object} options
 * @param {(state: { playing: boolean, current: number, duration: number|null, error: any }) => void} options.onState
 * @param {number|null} [options.durationSeconds] durée déjà sondée (saut borné avant la réponse du moteur)
 * @param {boolean} [options.autoplay]
 * @param {(source: { path: string }, options: object) => object} [options.createPlayer]
 */
export function createQuickListen(path, {
  onState,
  durationSeconds = null,
  autoplay = true,
  createPlayer = (source, playerOptions) => createRoutedAudioPlayer(USAGE_LIBRARY, source, playerOptions),
}) {
  const known = durationSeconds > 0 ? durationSeconds : null;
  const player = createPlayer({ path }, known ? { durationSeconds: known } : {});
  let destroyed = false;
  let state = { playing: false, current: 0, duration: known, error: null };

  const publish = (patch) => {
    if (destroyed) return;
    state = { ...state, ...patch };
    onState?.(state);
  };
  const durationOf = () => (Number.isFinite(player.duration) && player.duration > 0 ? player.duration : state.duration);
  const listeners = {
    play: () => publish({ playing: true, error: null }),
    pause: () => publish({ playing: false }),
    ended: () => publish({ playing: false, current: 0 }),
    timeupdate: () => publish({ current: player.currentTime, duration: durationOf() }),
    durationchange: () => publish({ duration: durationOf() }),
    loadedmetadata: () => publish({ duration: durationOf() }),
    // Erreur montrée une fois, sans toucher à l'état de lecture (contrat du lecteur natif).
    error: (event) => publish({ playing: !player.paused, error: event?.error ?? player.error ?? null }),
  };
  for (const [name, fn] of Object.entries(listeners)) player.addEventListener(name, fn);
  publish({});
  if (autoplay) void player.play();

  return {
    get state() { return state; },
    toggle() {
      if (destroyed) return;
      if (player.paused) void player.play();
      else void player.pause();
    },
    /** Saut à une position relative de la barre (clic ou glisser). */
    seekToRatio(ratio) {
      const duration = durationOf();
      if (destroyed || !(duration > 0)) return;
      player.currentTime = Math.min(1, Math.max(0, ratio)) * duration;
      publish({ current: player.currentTime });
    },
    destroy() {
      if (destroyed) return;
      for (const [name, fn] of Object.entries(listeners)) player.removeEventListener(name, fn);
      destroyed = true;
      void player.pause();
      player.destroy?.();
    },
  };
}
