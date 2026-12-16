// Transport du panneau source : un lecteur natif par séance (`USAGE_WORKSHOP`), détruit à la fermeture
// (jeton relâché). Le lecteur joue d'abord le fichier en direct (`listen: 'direct'`), puis la recette à un bloc
// sur la copie de travail (`useExactSource`, `listen: 'exact'`) : position et statut gardés par le moteur.
// « Écouter la plage » = `playRange` du moteur (arrêt exact à la sortie) ; sans `playRange` (lecteur sans
// moteur de recette), saut à l'entrée, lecture, pause à la sortie sur `timeupdate` (comme `auditionEndRef`
// en 0.9.13). Navette J/K/L et pré-écoute des flèches : `workshopShuttle.js` ; toute navette, plage ou
// pré-écoute est arrêtée avant un saut (le moteur reprendrait sinon la lecture).
import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoutedAudioPlayer, USAGE_WORKSHOP } from '../../audio/transportRouting.js';
import { getNativeTransport } from '../../audio/nativeTransport.js';
import { nextShuttleGesture, nudgePlan } from './workshopShuttle.js';

// Marge sous la sortie : un `timeupdate` par image, la pause doit partir avant la fin de la plage.
const RANGE_END_MARGIN = 0.01;

/**
 * @param {{ path: string, durationSeconds?: number|null,
 *   createPlayer?: (path: string, options: object) => EventTarget & object,
 *   warmOutput?: () => void, onChange?: (state: object) => void }} options
 */
export function createSourceTransport({
  path,
  durationSeconds = null,
  createPlayer = (source, options) => createRoutedAudioPlayer(USAGE_WORKSHOP, { path: source }, options),
  warmOutput = () => getNativeTransport().warm(),
  onChange = () => {},
}) {
  const player = createPlayer(path, { durationSeconds: durationSeconds > 0 ? durationSeconds : null });
  let rangeEnd = null;
  let engineRange = false;
  let destroyed = false;
  // Dernière navette demandée (posée au geste, avant la réponse du moteur) : deux L rapprochés = ×1 puis ×2.
  let requestedShuttle = null;
  // Point de la pré-écoute en cours : la flèche suivante part de là, pas de la position qui avance (comme
  // `stopShuttle({ sync: !scrub })` en 0.9.13).
  let nudgeOrigin = null;
  // Bascule vers la recette en cours ; analyse échouée : l'écoute reste directe. Un refus du lecteur porte sur
  // une recette (`refusedRecipe`, jamais renvoyée) : la recette suivante est retentée.
  let switching = false;
  let exactFailed = false;
  let sentRecipe = null;
  let refusedRecipe = null;
  let state = {
    playing: false, time: 0, duration: durationSeconds > 0 ? durationSeconds : 0, error: null, listening: false,
    listen: 'direct', shuttle: null, reversePreparing: false,
  };

  const emit = (patch) => {
    if (destroyed) return;
    state = { ...state, ...patch };
    onChange(state);
  };
  const endRange = () => {
    nudgeOrigin = null;
    if (rangeEnd === null && !engineRange) return;
    rangeEnd = null;
    engineRange = false;
    emit({ listening: false });
  };
  // Navette, plage du moteur ou pré-écoute en cours : un saut les arrêterait mal (le moteur reprendrait la lecture).
  const motionActive = () => engineRange || state.shuttle !== null;
  const fallBackToDirect = () => {
    switching = false;
    refusedRecipe = sentRecipe;
    emit({ listen: 'direct', reversePreparing: false });
  };
  const syncShuttle = () => emit({ shuttle: player.shuttleState ?? null });
  const syncDuration = () => {
    if (Number.isFinite(player.duration) && player.duration > 0) emit({ duration: player.duration });
  };

  player.addEventListener('loadedmetadata', syncDuration);
  player.addEventListener('durationchange', syncDuration);
  player.addEventListener('play', () => emit({ playing: true }));
  player.addEventListener('shuttlechange', syncShuttle);
  player.addEventListener('pause', () => { requestedShuttle = null; endRange(); emit({ playing: false, shuttle: null }); });
  player.addEventListener('ended', () => {
    requestedShuttle = null;
    endRange();
    emit({ playing: false, shuttle: null, time: player.currentTime || 0 });
  });
  player.addEventListener('error', (event) => {
    const error = event.error ?? player.error ?? null;
    // Une recette refusée n'arrête pas la lecture (l'ancienne continue) : l'interface suit le lecteur.
    if (switching) fallBackToDirect();
    if (player.paused === false) { emit({ playing: true, shuttle: player.shuttleState ?? null, error }); return; }
    requestedShuttle = null;
    endRange();
    emit({ playing: false, shuttle: null, error });
  });
  player.addEventListener('timeupdate', () => {
    // La pré-écoute avance pour le son, mais la tête et les marques restent au point de la flèche.
    const time = nudgeOrigin ?? (player.currentTime || 0);
    if (rangeEnd !== null && time >= rangeEnd - RANGE_END_MARGIN) {
      const stopAt = rangeEnd;
      endRange();
      player.pause();
      player.currentTime = stopAt;
      emit({ time: stopAt });
      return;
    }
    emit({ time });
  });

  return {
    getState: () => state,
    warm() { if (!state.playing) { try { warmOutput(); } catch { /* préouverture facultative */ } } },
    seek(seconds) {
      const limit = state.duration > 0 ? state.duration : Infinity;
      const next = Math.min(Math.max(0, Number(seconds) || 0), limit);
      if (motionActive()) player.pause();
      requestedShuttle = null;
      endRange();
      emit({ reversePreparing: false });
      player.currentTime = next;
      emit({ time: next });
    },
    playPause() {
      emit({ reversePreparing: false });
      if (state.playing) { requestedShuttle = null; endRange(); player.pause(); return; }
      endRange();
      emit({ error: null });
      void player.play();
    },
    /** Joue de `start` à `end` (secondes) puis s'arrête à `end`. */
    listenRange(start, end) {
      if (!(end > start)) return;
      emit({ error: null, reversePreparing: false });
      if (typeof player.playRange === 'function') {
        // Une lecture en cours est arrêtée d'abord : une plage refusée par le moteur le laisserait jouer.
        if (state.playing) player.pause();
        endRange();
        const range = {};
        engineRange = range;
        emit({ listening: true });
        // Plage refusée ou non jouée (aucun `pause` à attendre) : le bouton ne reste pas enfoncé.
        void Promise.resolve(player.playRange(start, end, { returnTo: 'end' })).then(() => {
          if (engineRange === range && player.paused === true) endRange();
        }, () => {});
        return;
      }
      rangeEnd = end;
      emit({ listening: true });
      player.currentTime = start;
      void player.play();
    },
    /** L, K, J : cycle de vitesses de la navette (`nextShuttleGesture`). */
    shuttleKey(key) {
      const shuttle = requestedShuttle ?? state.shuttle;
      const gesture = nextShuttleGesture({ playing: state.playing || requestedShuttle !== null, shuttle }, key);
      if (gesture.action === 'pause') { requestedShuttle = null; endRange(); emit({ reversePreparing: false }); player.pause(); return; }
      if (typeof player.shuttle !== 'function') return;
      // Arrière avant la copie exacte : sans effet, l'interface l'annonce (l'arrière sert la recette seulement) ;
      // si la copie exacte n'arrivera pas (analyse ou bascule échouée), sans effet et sans annonce.
      if (gesture.direction === 'reverse' && state.listen !== 'exact') {
        if (!exactFailed && refusedRecipe === null) emit({ reversePreparing: true });
        return;
      }
      endRange();
      requestedShuttle = { direction: gesture.direction, rate: gesture.rate };
      emit({ error: null, reversePreparing: false, shuttle: requestedShuttle });
      void player.shuttle(gesture.direction, gesture.rate);
    },
    /** Flèche : arrêt de toute lecture, aiguille déplacée de `delta` s, pré-écoute de 60 ms qui revient au point. */
    nudge(delta) {
      const plan = nudgePlan(nudgeOrigin ?? (player.currentTime || 0), delta, state.duration);
      requestedShuttle = null;
      endRange();
      emit({ error: null, reversePreparing: false });
      player.pause();
      player.currentTime = plan.point;
      emit({ time: plan.point });
      if (plan.from === null || typeof player.playRange !== 'function') return;
      const range = {};
      engineRange = range;
      nudgeOrigin = plan.point;
      void Promise.resolve(player.playRange(plan.from, plan.to, { returnTo: 'start' })).then(() => {
        if (engineRange === range && player.paused === true) endRange();
      }, () => {});
    },
    /** L'analyse de la source a échoué : pas de copie exacte, l'arrière reste sans effet et sans annonce. */
    exactUnavailable() { exactFailed = true; emit({ reversePreparing: false }); },
    /** Passe à la recette à un bloc sur la source exacte (une fois) ; sans effet sans moteur de recette. */
    useExactSource({ recipe, sources }) {
      if (destroyed || exactFailed || recipe === refusedRecipe || state.listen === 'exact'
        || typeof player.updateRecipe !== 'function') return;
      emit({ listen: 'exact', reversePreparing: false });
      // Recette refusée : l'ancienne continue côté moteur, l'écoute repasse en direct (cette recette n'est pas
      // renvoyée ; la suivante l'est).
      switching = true;
      sentRecipe = recipe;
      Promise.resolve(player.updateRecipe(recipe, sources)).then(() => { switching = false; }, () => {
        if (!destroyed) fallBackToDirect();
      });
    },
    /**
     * Montage modifié : la recette écoutée est remplacée (position gardée par le moteur). Tant que la copie exacte
     * n'est pas en service, c'est la bascule (`useExactSource`) ; un refus fait revenir à l'écoute directe.
     */
    updateRecipe(exact) {
      if (destroyed || exactFailed || exact.recipe === refusedRecipe || typeof player.updateRecipe !== 'function') return;
      if (state.listen !== 'exact') { this.useExactSource(exact); return; }
      switching = true;
      sentRecipe = exact.recipe;
      Promise.resolve(player.updateRecipe(exact.recipe, exact.sources)).then(() => { switching = false; }, () => {
        if (!destroyed) fallBackToDirect();
      });
    },
    pause() { requestedShuttle = null; endRange(); emit({ reversePreparing: false }); player.pause(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      player.destroy();
    },
  };
}

/**
 * Un transport par fichier ; relâché au démontage ou au changement de fichier. Sans `path` (zone sans son),
 * aucun lecteur n'est créé et les gestes sont sans effet.
 * `recipeOwner` : le transport écoute un montage (`useMontageTransport`), toute recette reçue le concerne ;
 * sinon seule la recette dont une source est le fichier écouté est prise en compte.
 */
export function useSourceTransport({ path, durationSeconds, exactSource = null, exactFailed = false, recipeOwner = false }) {
  const [state, setState] = useState({
    playing: false, time: 0, duration: durationSeconds > 0 ? durationSeconds : 0, error: null, listening: false,
    listen: 'direct', shuttle: null, reversePreparing: false,
  });
  const transportRef = useRef(null);
  const durationRef = useRef(durationSeconds);
  durationRef.current = durationSeconds;
  useEffect(() => {
    if (!path) { transportRef.current = null; return undefined; }
    const transport = createSourceTransport({ path, durationSeconds: durationRef.current, onChange: setState });
    transportRef.current = transport;
    setState(transport.getState());
    return () => {
      transportRef.current = null;
      transport.destroy();
    };
  }, [path]);
  // La source exacte arrive après l'ouverture : le lecteur passe de l'écoute directe à la recette (une fois).
  useEffect(() => {
    // Seulement la source de CE fichier (celle du fichier précédent peut rester un instant au changement).
    const forThisFile = recipeOwner || Object.values(exactSource?.sources ?? {}).includes(path);
    if (exactSource && forThisFile) transportRef.current?.updateRecipe(exactSource);
  }, [exactSource, path, recipeOwner]);
  useEffect(() => {
    if (exactFailed) transportRef.current?.exactUnavailable();
  }, [exactFailed, path]);
  // Gestes stables : lisent le transport courant au moment de l'appel.
  const actions = useMemo(() => ({
    seek: (seconds) => transportRef.current?.seek(seconds),
    playPause: () => transportRef.current?.playPause(),
    listenRange: (start, end) => transportRef.current?.listenRange(start, end),
    pause: () => transportRef.current?.pause(),
    shuttleKey: (key) => transportRef.current?.shuttleKey(key),
    nudge: (delta) => transportRef.current?.nudge(delta),
    warm: () => transportRef.current?.warm(),
  }), []);
  return { ...state, ...actions };
}
