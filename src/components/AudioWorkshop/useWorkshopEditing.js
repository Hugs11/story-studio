// Gestes de la ligne de temps de l'atelier : sélection, déplacer, rogner, lasso, menus clic droit,
// couper / supprimer / copier / coller, repères, zoom et Ctrl+Z / Ctrl+Y. Les décisions sont dans
// `workshopGestures.js` (pur) ; ici : l'état de la séance (sélection, aperçu d'un geste en cours, menu) et le
// pointeur. Un geste à la souris n'appelle le moteur qu'au relâchement : un seul geste, une seule étape d'historique.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HISTORY_NOTICE_DURATION_MS } from '../../store/historyNotice.js';
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { dragScroll, timeAtPixel } from './waveformMath.js';
import { clock, decimalMark, span } from './workshopFormat.js';
import { blockMenu, fadeMenu, gapMenu, junctionMenu, rulerMenu } from './workshopMenus.js';
import {
  LASSO_THRESHOLD_PX, MOVE_THRESHOLD_PX, blockEnd, closeGapGesture, copyTargets, cutPosition, deleteGestures, findBlock, hitTest,
  junctionAt, lassoSelect, moveGestures, neighbourMarker, pasteGestures, planMove, planTrim, previewLanes, snapSettings, splitGestures, voidsOf,
  zoomView,
} from './workshopGestures.js';
import { CUTTER_CURSOR } from './workshopCutter.js';
import { isCompact, laneAt, laneGeometry } from './workshopTimeline.js';
import {
  crossfadeButtonTarget, crossfadeGestures, crossfadeMaxQuery, crossfadeSetGesture, fadeAddGestures, fadeAddState, fadeBlockedByCrossfade,
  fadeButtonGestures, fadeButtonSelection, fadeEdgeFrames, fadeFramesAt, fadeGesture, fadeMaxFrames, fadeRemoveGesture, fadeSetGesture,
  gainAtY, gainGestures, gainResetGestures, gainText, levelFrame, resolveFade, sameFade, snapGain,
} from './workshopLevels.js';

/** Libellé de l'historique d'un fondu (une clé littérale par côté). */
const fadeLabel = (t, side, name) => (side === 'in' ? t('workshop:hist.fadeIn', { name }) : t('workshop:hist.fadeOut', { name }));
/** Libellé d'une étape qui règle un fondu sélectionné (`kind` 'in' | 'out' | 'cross'). */
const fadeKindLabel = (t, kind, name) => (kind === 'cross' ? t('workshop:hist.crossfade') : fadeLabel(t, kind, name));
/** Libellé du retrait d'un fondu sélectionné (Suppr, menu). */
function fadeRemoveLabel(t, kind, name) {
  if (kind === 'cross') return t('workshop:hist.fadeRemove.cross');
  return kind === 'in' ? t('workshop:hist.fadeRemove.in', { name }) : t('workshop:hist.fadeRemove.out', { name });
}
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const NO_SELECTION = new Set();

/** Nom d'un bloc de la ligne de temps (son de la source), pour les libellés de l'historique. */
export function blockName(lanes, id) {
  for (const lane of lanes) {
    const found = lane.blocks.find((block) => block.id === id);
    if (found) return found.name || '';
  }
  return '';
}

/**
 * @param {object} options
 * @param {object} options.montage `useFieldMontage` (recette, query, undo, redo, undoLabel)
 * @param {object[]} options.lanes lignes de temps (`timelineLanes` + noms)
 * @param {Function} options.run `runGestures(gestures, after, locked, label, noticeMark)` de l'atelier (verrou, erreurs, historique)
 * @param {() => number} [options.markNotice] numéro de la carte d'avis au début d'un geste (voir `runGestures`)
 * @param {{ time: number, seek: (seconds: number) => void }} options.transport transport du montage
 * @param {number} options.targetIndex piste cible
 * @param {(index: number) => void} options.setTarget
 * @param {number|null} options.markIn point d'entrée de la ligne de temps (secondes)
 * @param {number|null} options.markOut
 * @param {number} options.extent étendue de la ligne de temps (secondes)
 * @param {(view: object) => void} options.setView
 * @param {(text: string) => void} options.notify message de l'en-tête
 * @param {boolean} options.busy un geste ou une validation est en cours
 * @param {() => boolean} [options.isLocked] verrou synchrone des gestes de l'atelier (plus à jour que 'busy')
 * @param {(kind: 'E'|'W'|'D') => void} options.pose
 * @param {(key: string, params?: object) => string} options.t
 * @param {Record<string, string>} options.keys libellés des raccourcis
 */
export function useWorkshopEditing({
  montage, lanes, run, transport, targetIndex, setTarget, markIn, markOut, extent, setView, notify, onFailure, busy, isLocked, pose, tellFrozen, t, keys,
  markNotice = () => 0,
}) {
  const recipe = montage.recipe;
  const rate = recipe?.timelineRate || TIMELINE_RATE;
  const ready = montage.status === 'ready' && !!recipe;
  const [rawSelection, setSelection] = useState(NO_SELECTION);
  const [rawGap, setGap] = useState(null);
  // Fondu sélectionné `{ kind, block }` (objet attaché) : exclusif de la sélection de blocs et du vide.
  const [rawFade, setFade] = useState(null);
  const [hoverFade, setHoverFade] = useState(null);
  const [live, setLive] = useState(null);
  const [menu, setMenu] = useState(null);
  const [cursor, setCursor] = useState(undefined);
  const [cutter, setCutter] = useState(false);
  const [cutHover, setCutHover] = useState(null);
  const hoverAt = useRef(null);
  const [hasClip, setHasClip] = useState(false);
  const clipRef = useRef(null);
  const gestureRef = useRef(null);
  const latest = useRef(null);
  // Jeton du menu de jonction en attente de la limite du moteur : un autre geste entre-temps l'emporte.
  const menuToken = useRef(null);

  // La sélection suit la recette : un bloc qui n'existe plus (annulation, coupe) en sort, un vide refermé aussi.
  const selection = useMemo(() => {
    const kept = [...rawSelection].filter((id) => findBlock(recipe, id));
    return kept.length === rawSelection.size ? rawSelection : new Set(kept);
  }, [rawSelection, recipe]);
  const selGap = useMemo(() => {
    if (!rawGap) return null;
    const track = recipe?.tracks?.[rawGap.laneIndex];
    const found = track && voidsOf(track).find((gap) => gap.start === rawGap.gap.start && gap.stop === rawGap.gap.stop);
    return found ? { laneIndex: rawGap.laneIndex, gap: found, start: found.start / rate, stop: found.stop / rate } : null;
  }, [rawGap, recipe, rate]);

  // Le fondu sélectionné suit la recette : retiré, ou bloc disparu (annulation, coupe), il sort de la sélection.
  const selFade = useMemo(() => resolveFade(recipe, rawFade), [recipe, rawFade]);
  // Un fondu disparu de la recette prête sort aussi de l'état : reposé ensuite (bouton, Ctrl+Z), il n'est pas resélectionné.
  useEffect(() => { if (ready && rawFade && !selFade) setFade(null); }, [ready, rawFade, selFade]);

  const frameOf = (seconds) => Math.round(seconds * rate);
  const select = useCallback((ids) => { setSelection(new Set(ids)); setGap(null); setFade(null); }, []);
  const clearSelection = useCallback(() => { setSelection(NO_SELECTION); setGap(null); setFade(null); }, []);
  const selectFade = useCallback((ref) => { setSelection(NO_SELECTION); setGap(null); setFade({ kind: ref.kind, block: ref.block }); }, []);

  // Ce que les gestionnaires de fenêtre lisent : toujours la dernière valeur, sans les rattacher à chaque rendu.
  latest.current = { cutter, montage, recipe, lanes, selection, selGap, selFade, markIn, markOut, ready, busy, run, transport, targetIndex, t, notify, onFailure, isLocked, tellFrozen, markNotice };

  const abort = useCallback(() => {
    const gesture = gestureRef.current;
    if (!gesture) return false;
    gesture.stop();
    gestureRef.current = null;
    setLive(null);
    return true;
  }, []);
  useEffect(() => () => { gestureRef.current?.stop(); }, []);

  /** Échap : d'abord un geste en cours, puis la sélection. `true` si quelque chose a été annulé. */
  const cancel = useCallback(() => {
    if (abort()) return true;
    if (latest.current.cutter) { setCutter(false); setCutHover(null); return true; }
    if (latest.current.selection.size || latest.current.selGap || latest.current.selFade) { clearSelection(); return true; }
    return false;
  }, [abort, clearSelection]);

  function labelOf(kind, ids, lanesNow) {
    const name = blockName(lanesNow, ids[0]);
    if (kind === 'move') return ids.length > 1 ? t('workshop:hist.moveMany', { count: ids.length }) : t('workshop:hist.move', { name });
    return t('workshop:hist.trim', { name });
  }

  function listen(handlers) {
    const move = (event) => handlers.move(event);
    const up = (event) => { stop(); handlers.up(event); };
    const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); abort(); } };
    function stop() {
      handlers.stop?.();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', abort);
      window.removeEventListener('keydown', key, true);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', abort);
    window.addEventListener('keydown', key, true);
    gestureRef.current = { stop };
  }

  function dragNeedle(event, at, transport, duration) {
    if (gestureRef.current) return true;
    const { scroller, pixelsPerSecond } = at;
    scroller?.setPointerCapture(event.pointerId);
    const width = scroller?.clientWidth;
    const end = duration * pixelsPerSecond;
    let x = event.clientX - at.left;
    let left = at.scrollLeft;
    let frame = null;
    let previous;
    const seek = () => transport.seek(timeAtPixel(width ? clamp(x, 0, width) : x, scroller?.scrollLeft ?? left, pixelsPerSecond, duration));
    const stop = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
    };
    // Le suivi de lecture ou la molette peuvent déplacer la vue pendant le glisser : repartir de la position réelle.
    const resync = () => { if (scroller && Math.abs(scroller.scrollLeft - left) > 1) left = scroller.scrollLeft; };
    function tick(now) {
      frame = null;
      resync();
      // Conserver les fractions de pixel que scrollLeft peut arrondir.
      const next = dragScroll(left, x, width, end, Math.max(1, Math.min(50, now - previous)) / 1000);
      previous = now;
      if (next === left) return;
      left = next;
      scroller.scrollLeft = left;
      seek();
      frame = window.requestAnimationFrame(tick);
    }
    function move({ clientX }) {
      resync();
      x = clientX - at.left;
      seek();
      if (!width || dragScroll(left, x, width, end, 1) === left) return stop();
      if (frame === null) {
        previous = performance.now();
        frame = window.requestAnimationFrame(tick);
      }
    }
    seek();
    listen({ move, stop, up: () => { gestureRef.current = null; } });
    return true;
  }

  /** Appui sur la ligne de temps : règle (aiguille), bord (rogner), corps (déplacer / sélectionner), vide ou fond (lasso). */
  const onPress = useCallback((event, at) => {
    const now = latest.current;
    if (!now.ready || now.busy || gestureRef.current) return true;
    const { recipe: base, lanes: lanesNow } = now;
    const ppf = at.pixelsPerSecond / rate;
    const geometry = { left: at.left, top: at.top, scrollLeft: at.scrollLeft };
    const scrollY = at.scrollY ?? 0;
    const hit = hitTest({ recipe: base, lanes: lanesNow, x: at.x, y: at.y, ppf, scrollLeft: at.scrollLeft, scrollY });
    // Un menu de jonction encore en attente de la limite du moteur ne s'ouvrira plus après cet appui.
    menuToken.current = null;
    setMenu(null);
    if (now.cutter && hit.kind !== 'ruler') {
      const cut = cutPosition({ recipe: base, lanes: lanesNow, at: { ...at, shiftKey: event.shiftKey }, cursor: frameOf(now.transport.time), markIn: now.markIn === null ? null : frameOf(now.markIn), markOut: now.markOut === null ? null : frameOf(now.markOut) });
      if (cut) {
        const gestures = splitGestures({ recipe: base, selection: new Set(), laneIndex: cut.laneIndex, cursor: cut.frame });
        if (gestures.length) {
          void now.run(gestures, () => { setCutter(false); setCutHover(null); }, false, now.t('workshop:hist.split'));
        }
      }
      return true;
    }
    // Montage : l'aiguille ne s'attrape que dans la règle, pour laisser bords, jonctions et fondus aux autres gestes.
    if (hit.kind === 'ruler') return dragNeedle(event, at, now.transport, base.length / rate);
    if (hit.laneIndex !== undefined && hit.laneIndex !== now.targetIndex) setTarget(hit.laneIndex);
    const shared = { x0: event.clientX, y0: event.clientY, ppf };
    const ctrl = event.ctrlKey || event.metaKey;
    const snapFor = (moveEvent, exclude) => snapSettings({
      shiftKey: moveEvent.shiftKey, recipe: base, exclude, cursor: frameOf(now.transport.time),
      markIn: now.markIn === null ? null : frameOf(now.markIn), markOut: now.markOut === null ? null : frameOf(now.markOut), ppf,
    });
    // L'aperçu reste affiché jusqu'à la réponse du moteur : le bloc ne revient pas à sa place d'avant un instant.
    const finish = async (gestures, label) => {
      gestureRef.current = null;
      if (!gestures.length) { setLive(null); return; }
      setLive((current) => (current?.preview ? { preview: current.preview } : null));
      try { await now.run(gestures, null, false, label); } finally { setLive(null); }
    };

    if (hit.kind === 'block' && (hit.zone === 'L' || hit.zone === 'R')) {
      const { block } = hit;
      select([block.id]);
      let plan = null;
      const update = (moveEvent) => {
        plan = planTrim({ recipe: base, id: block.id, side: hit.zone, dx: Math.round((moveEvent.clientX - shared.x0) / ppf), snap: snapFor(moveEvent, new Set([block.id])) });
        if (!plan) return;
        const { at: from, in: sourceIn, out } = plan.preview;
        setLive({
          preview: { id: block.id, trim: plan.preview },
          snapLine: plan.snapAt === null ? null : plan.snapAt / rate,
          limit: plan.limit ? { laneIndex: hit.laneIndex, side: plan.limit, start: from / rate, stop: (from + out - sourceIn) / rate } : null,
        });
      };
      listen({
        move: update,
        up: () => {
          const changed = plan && (plan.preview.at !== block.at || plan.preview.in !== block.in || plan.preview.out !== block.out);
          void finish(changed ? [plan.gesture] : [], labelOf('trim', [block.id], lanesNow));
        },
      });
      return true;
    }

    // Fondu posé (objet attaché) : un clic le sélectionne ; son bord libre se tire pour la durée (une étape par geste).
    if (hit.kind === 'fade') {
      const fade = resolveFade(base, hit.fade);
      if (!fade) return true;
      selectFade(fade.ref);
      if (hit.part !== 'edge') {
        listen({ move: () => {}, up: () => { gestureRef.current = null; } });
        return true;
      }
      const kind = fade.ref.kind;
      const field = kind === 'in' ? 'fadeIn' : kind === 'out' ? 'fadeOut' : 'crossfadeIn';
      // Enchaîné : la limite vient du moteur (marges des sources), demandée à l'appui ; rien n'est proposé avant elle.
      let cap = kind === 'cross' ? null : fadeMaxFrames(fade.block, kind);
      if (kind === 'cross') {
        // Limite inconnue (appel échoué, réponse invalide) : la durée posée sert de borne. On peut raccourcir, pas
        // allonger ; une borne à 0 retirerait l'enchaîné au moindre mouvement.
        const keep = () => { cap = fade.frames; };
        montage.query(crossfadeMaxQuery(fade.track, fade.ref.block)).then((outcome) => { if (Number.isFinite(outcome?.frames)) cap = outcome.frames; else keep(); }, keep);
      }
      let frames = null;
      listen({
        move: (moveEvent) => {
          if (cap === null) return;
          frames = fadeEdgeFrames({ kind, origin: fade.frames, dxPx: moveEvent.clientX - shared.x0, ppf, max: cap, side: hit.side ?? 1 });
          const text = kind === 'cross' ? `${span(frames / rate)} / ${span(cap / rate)}` : span(frames / rate);
          const level = { id: fade.ref.block };
          if (frames !== fade.frames) {
            level[field] = frames / rate;
            if (kind !== 'cross') level[field + 'Skip'] = undefined;
          }
          setLive({ preview: { levels: [level] }, label: { text, x: moveEvent.clientX - geometry.left + 10 } });
        },
        up: () => {
          const changed = frames !== null && frames !== fade.frames;
          const name = blockName(lanesNow, fade.ref.block);
          // Tiré jusqu'à 0, le fondu est retiré : l'étape porte le même nom que Suppr.
          void finish(changed ? [fadeSetGesture(fade, frames)] : [], frames === 0 ? fadeRemoveLabel(now.t, kind, name) : fadeKindLabel(now.t, kind, name));
        },
      });
      return true;
    }

    // Ligne de niveau : poignées = fondus, ligne = gain (sélection multiple : même écart pour tous les blocs).
    if (hit.kind === 'block' && hit.level && !ctrl) {
      const { block, track } = { block: hit.block, track: base.tracks[hit.laneIndex] };
      const ids = now.selection.has(block.id) ? [...now.selection] : [block.id];
      if (!now.selection.has(block.id)) select(ids);
      setGap(null);
      const { top, height: laneHeight } = laneGeometry(lanesNow, scrollY).rows[hit.laneIndex];
      const frame = levelFrame({ top, laneHeight, compact: isCompact(lanesNow) });
      const x0 = block.at * ppf - geometry.scrollLeft;
      const x1 = blockEnd(block) * ppf - geometry.scrollLeft;
      if (hit.level === 'gain') {
        if (event.detail >= 2) {
          void finish(gainResetGestures(base, ids, block.id), now.t('workshop:hist.gain', { name: blockName(lanesNow, block.id) }));
          return true;
        }
        let gestures = [];
        listen({
          move: (moveEvent) => {
            const fine = snapGain(gainAtY(frame, moveEvent.clientY - geometry.top), moveEvent.shiftKey);
            gestures = gainGestures(base, ids, block.id, fine);
            const shown = new Map(gestures.map((gesture) => [gesture.id, gesture.gainDb]));
            setLive({
              preview: { levels: ids.map((id) => ({ id, gainDb: shown.get(id) ?? findBlock(base, id)?.block.gainDb ?? 0 })) },
              label: { text: gainText(fine, decimalMark()) || '0 dB', x: moveEvent.clientX - geometry.left + 10 },
            });
          },
          up: () => { void finish(gestures, now.t('workshop:hist.gain', { name: blockName(lanesNow, block.id) })); },
        });
        return true;
      }
      const side = hit.level === 'fadeIn' ? 'in' : 'out';
      // Un bord qui porte un fondu enchaîné n'accepte pas de fondu simple : refus annoncé dès l'appui.
      if (fadeBlockedByCrossfade(track, block, side)) { now.notify(now.t('workshop:refusal.fadeOnCrossfade'), 'warning'); return true; }
      let frames = null;
      listen({
        move: (moveEvent) => {
          frames = fadeFramesAt({ side, x: moveEvent.clientX - geometry.left, x0, x1, ppf, block });
          setLive({ preview: { levels: [{ id: block.id, [side === 'in' ? 'fadeIn' : 'fadeOut']: frames / rate }] }, label: { text: span(frames / rate), x: moveEvent.clientX - geometry.left + 10 } });
        },
        up: () => {
          const current = side === 'in' ? block.fadeIn ?? 0 : block.fadeOut ?? 0;
          const changed = frames !== null && frames !== current;
          void finish(changed ? [fadeGesture(track.id, block.id, side, frames)] : [], fadeLabel(now.t, side, blockName(lanesNow, block.id)));
        },
      });
      return true;
    }

    if (hit.kind === 'block') {
      const { block } = hit;
      if (ctrl) {
        const next = new Set(now.selection);
        if (next.has(block.id)) next.delete(block.id); else next.add(block.id);
        setSelection(next); setGap(null); setFade(null);
        return true;
      }
      const ids = now.selection.has(block.id) ? [...now.selection] : [block.id];
      if (!now.selection.has(block.id)) select(ids);
      setGap(null);
      let moved = false;
      let plan = null;
      listen({
        move: (moveEvent) => {
          const dxPx = moveEvent.clientX - shared.x0;
          if (!moved && Math.abs(dxPx) <= MOVE_THRESHOLD_PX && Math.abs(moveEvent.clientY - shared.y0) <= MOVE_THRESHOLD_PX) return;
          moved = true;
          const y = moveEvent.clientY - geometry.top;
          plan = planMove({
            recipe: base, ids, grabbed: block.id, pointer: Math.round((geometry.scrollLeft + moveEvent.clientX - geometry.left) / ppf), overwrite: moveEvent.ctrlKey || moveEvent.metaKey, dx: Math.round(dxPx / ppf),
            laneIndex: clamp(laneAt(lanesNow, y, scrollY), 0, base.tracks.length - 1), snap: snapFor(moveEvent, new Set(ids)),
          });
          if (!plan) return;
          const start = plan.moves[0].at / rate;
          setLive({
            preview: { moves: [...plan.moves, ...(plan.pushed ?? [])] }, insertionLine: plan.insertion === undefined ? null : plan.insertion / rate, snapLine: plan.snapAt === null ? null : plan.snapAt / rate,
            label: ids.length > 1
              ? { text: `${plan.delta >= 0 ? '+' : '−'}${span(Math.abs(plan.delta) / rate)}`, x: moveEvent.clientX - geometry.left + 8 }
              : { text: clock(start), x: start * at.pixelsPerSecond - geometry.scrollLeft + 4 },
          });
        },
        up: () => {
          if (!moved) select([block.id]);
          void finish(moved ? moveGestures(base, plan) : [], labelOf('move', ids, lanesNow));
        },
      });
      return true;
    }

    // Vide ou fond : un clic sélectionne le vide (ou efface), glisser dessine un lasso.
    let dragged = false;
    const baseSelection = new Set(now.selection);
    listen({
      move: (moveEvent) => {
        const x1 = moveEvent.clientX - geometry.left;
        const y1 = moveEvent.clientY - geometry.top;
        if (!dragged && Math.abs(x1 - at.x) <= LASSO_THRESHOLD_PX && Math.abs(y1 - at.y) <= LASSO_THRESHOLD_PX) return;
        dragged = true;
        const rect = { x0: at.x, y0: at.y, x1, y1 };
        setSelection(lassoSelect({ recipe: base, lanes: lanesNow, rect, ppf, scrollLeft: geometry.scrollLeft, scrollY, base: baseSelection, add: ctrl }));
        setGap(null); setFade(null);
        setLive({ lasso: rect });
      },
      up: () => {
        gestureRef.current = null;
        setLive(null);
        if (dragged) return;
        setFade(null);
        if (hit.kind === 'void') { setGap({ laneIndex: hit.laneIndex, gap: hit.gap }); setSelection(NO_SELECTION); return; }
        setGap(null);
        if (!ctrl) setSelection(NO_SELECTION);
      },
    });
    return true;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tout le reste est lu dans `latest`
  }, [rate, select, selectFade, setTarget]);

  // ---------------------------------------------------------------------------- Commandes (clavier, menus, boutons)

  const labels = {
    split: () => t('workshop:hist.split'),
    delete: (count) => (count > 1 ? t('workshop:hist.delete.many', { count }) : t('workshop:hist.delete.one')),
  };

  const split = useCallback(() => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const gestures = splitGestures({ recipe: now.recipe, selection: now.selection, laneIndex: now.targetIndex, cursor: frameOf(now.transport.time) });
    if (!gestures.length) { now.notify(now.t('workshop:message.noSplit'), 'warning'); return; }
    void now.run(gestures, () => { setCutter(false); setCutHover(null); }, false, labels.split());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Retrait d'un fondu désigné (sélection, ou fondu visé par son menu).
  const removeFade = useCallback((ref) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const fade = resolveFade(now.recipe, ref);
    if (fade) void now.run([fadeRemoveGesture(fade)], clearSelection, false, fadeRemoveLabel(now.t, fade.ref.kind, blockName(now.lanes, fade.ref.block)));
  }, [clearSelection]);

  const remove = useCallback(() => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    if (now.selFade) {
      const { selFade: fade } = now;
      void now.run([fadeRemoveGesture(fade)], clearSelection, false, fadeRemoveLabel(now.t, fade.ref.kind, blockName(now.lanes, fade.ref.block)));
      return;
    }
    if (now.selGap) {
      const gesture = closeGapGesture(now.recipe, now.selGap.laneIndex, now.selGap.gap);
      if (gesture) void now.run([gesture], clearSelection, false, now.t('workshop:hist.closeGap', { track: now.selGap.laneIndex + 1 }));
      return;
    }
    const gestures = deleteGestures(now.recipe, now.selection);
    if (gestures.length) void now.run(gestures, clearSelection, false, labels.delete(gestures.length));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearSelection]);

  const copy = useCallback(async (cut = false) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const targets = copyTargets(now.recipe, now.selection);
    if (!targets.length) { now.notify(now.t('workshop:message.selectToCopy'), 'warning'); return; }
    try {
      const clips = await Promise.all(targets.map(async (target) => {
        const outcome = await montage.query({ kind: 'copyBlock', track: target.track, id: target.id });
        return { ...target, clip: outcome.clip };
      }));
      if (latest.current.recipe !== now.recipe || latest.current.busy || latest.current.isLocked?.()) return;
      clipRef.current = clips;
      setHasClip(true);
      if (cut) await now.run(deleteGestures(now.recipe, now.selection), clearSelection, false, now.t('workshop:hist.cutBlocks'));
      now.notify(now.t('workshop:message.copied', { shortcut: keys.audioPasteBlock }));
    } catch (error) {
      now.onFailure?.(error);
    }
  }, [keys, montage, clearSelection]);

  const paste = useCallback(() => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    if (!clipRef.current) { now.notify(now.t('workshop:message.nothingToPaste'), 'warning'); return; }
    // Pris avant l'avis « piste figée » de ce collage : la réussite ne le ferme pas.
    const noticeMark = now.markNotice();
    const gestures = pasteGestures({ recipe: now.recipe, laneIndex: now.targetIndex, clips: clipRef.current, at: frameOf(now.transport.time) });
    if (!gestures) { now.notify(now.t('workshop:refusal.pasteTracks'), 'warning'); return; }
    const name = clipRef.current[0].clip.source?.path?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? '';
    const pasted = gestures.flatMap((gesture) => gesture.kind === 'insertPasteGroup' ? gesture.entries : gesture.kind === 'pasteBlock' ? [gesture] : []);
    const inserts = gestures.some((gesture) => gesture.kind === 'insertPasteGroup' || gesture.placement?.kind === 'insert');
    if (inserts && pasted.some((entry) => now.recipe.tracks.some((track) => track.id === entry.track && !track.followTime))) now.tellFrozen?.();
    const label = pasted.length > 1 ? now.t('workshop:hist.pasteMany', { count: pasted.length }) : now.t('workshop:hist.paste', { name });
    void now.run(gestures, () => select(pasted.map((gesture) => gesture.id)), false, label, noticeMark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [select]);

  const addMarker = useCallback((frame) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    void now.run([{ kind: 'addMarker', at: frame ?? frameOf(now.transport.time) }], null, false, now.t('workshop:hist.marker'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const removeMarker = useCallback((frame) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    void now.run([{ kind: 'removeMarker', at: frame }], null, false, now.t('workshop:hist.markerRemove'));
  }, []);

  const gotoMarker = useCallback((direction) => {
    const now = latest.current;
    const target = neighbourMarker(now.recipe?.markers, frameOf(now.transport.time), direction);
    if (target !== null) now.transport.seek(target / rate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rate]);

  const zoomRange = useCallback(() => {
    const now = latest.current;
    setView(zoomView({ recipe: now.recipe, markIn: now.markIn, markOut: now.markOut, selection: now.selection, extent, rate }));
  }, [extent, rate, setView]);

  // Bouton « Tout voir (Z) » : la touche Z sans sélection ni plage, quel que soit l'état de la sélection.
  const fitAll = useCallback(() => {
    setView(zoomView({ recipe: latest.current.recipe, markIn: null, markOut: null, selection: NO_SELECTION, extent, rate }));
  }, [extent, rate, setView]);

  // Boutons ╱ ╲ ✕ : 1 s sur les blocs sélectionnés (grisés sans bloc ; ✕ seulement sur une jonction).
  const fade = useCallback((side) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    // Un fondu d'entrée ou de sortie sélectionné : les boutons agissent sur son bloc (celui de son côté le retire).
    const targets = fadeButtonSelection(now.selection, now.selFade);
    const gestures = fadeButtonGestures(now.recipe, targets, side);
    if (gestures.length) void now.run(gestures, null, false, fadeLabel(now.t, side, blockName(now.lanes, [...targets][0])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // `explicitTarget` : une jonction `{ track, block }` désignée par l'appelant ; sinon celle de la sélection (bouton ✕).
  const crossfade = useCallback((requested = null) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    // Le bouton passe l'événement du clic : seule une vraie jonction `{ track, block }` vaut cible.
    const explicitTarget = typeof requested?.block === 'string' && typeof requested?.track === 'string' ? requested : null;
    // Un enchaîné sélectionné est la jonction visée par ✕ (il le retire), sinon celle de la sélection de blocs.
    const buttonTarget = explicitTarget ?? (now.selFade?.ref.kind === 'cross' ? crossfadeButtonTarget(now.recipe, now.selection, now.selFade) : null);
    const gestures = crossfadeGestures(now.recipe, now.selection, undefined, buttonTarget);
    if (!gestures.length) return;
    const label = now.t('workshop:hist.crossfade');
    // Le moteur borne la durée par les marges des sources : sans marge, rien ne serait posé ni annulable. On le dit.
    const target = buttonTarget ?? crossfadeButtonTarget(now.recipe, now.selection, null);
    if (!(gestures[0].duration > 0) || !target) { void now.run(gestures, null, false, label); return; }
    now.montage.query(crossfadeMaxQuery(target.track, target.block)).then(
      (outcome) => {
        if (Number.isFinite(outcome?.frames) && outcome.frames <= 0) now.notify(now.t('workshop:refusal.noCrossfadeMargin'), 'warning');
        else void now.run(gestures, null, false, label);
      },
      () => { void now.run(gestures, null, false, label); },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Menu d'un bloc : « Fondu d'entrée / de sortie » pose 1 s là où il n'y en a pas (jamais de retrait ici).
  const addFade = useCallback((side, targets) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const gestures = fadeAddGestures(now.recipe, targets ?? now.selection, side);
    if (gestures.length) void now.run(gestures, null, false, fadeLabel(now.t, side, blockName(now.lanes, gestures[0].block)));
  }, []);
  // Menu d'un fondu : « Durée » 0,5 / 1 / 2 s (le moteur borne comme pour le geste).
  const setFadeDuration = useCallback((ref, seconds) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const fade = resolveFade(now.recipe, ref);
    if (!fade) return;
    const frames = Math.round(seconds * rate);
    if (frames === fade.frames) return;
    void now.run([fadeSetGesture(fade, frames)], null, false, fadeKindLabel(now.t, fade.ref.kind, blockName(now.lanes, fade.ref.block)));
  }, [rate]);
  // Menu d'une jonction : l'enchaîné de la durée choisie ; même refus que ✕ si les sons n'ont pas de marge.
  const setJunctionCrossfade = useCallback((target, seconds) => {
    const now = latest.current;
    if (!now.ready || now.busy) return;
    const gesture = crossfadeSetGesture(now.recipe, target, seconds);
    const label = now.t('workshop:hist.crossfade');
    now.montage.query(crossfadeMaxQuery(target.track, target.block)).then(
      (outcome) => {
        if (Number.isFinite(outcome?.frames) && outcome.frames <= 0) now.notify(now.t('workshop:refusal.noCrossfadeMargin'), 'warning');
        else void now.run([gesture], () => selectFade({ kind: 'cross', block: target.block }), false, label);
      },
      () => { void now.run([gesture], null, false, label); },
    );
  }, [selectFade]);
  const canFade = ready && !busy && fadeButtonSelection(selection, selFade).size > 0;
  const canCrossfade = ready && !busy && crossfadeButtonTarget(recipe, selection, selFade) !== null;

  // Jamais pendant un geste (souris en cours, ou envoi au moteur) : une étape poussée après coup ne serait plus annulable.
  const inGesture = () => !!gestureRef.current || !!latest.current.busy || !!latest.current.isLocked?.();
  const undo = useCallback(() => {
    if (inGesture()) return;
    const label = montage.undo();
    notify(label === null ? t('workshop:message.nothingToUndo') : t('workshop:message.undone', { label }), label === null ? 'warning' : 'info', label === null ? undefined : HISTORY_NOTICE_DURATION_MS);
  }, [montage, notify, t]);
  const redo = useCallback(() => {
    if (inGesture()) return;
    const label = montage.redo();
    notify(label === null ? t('workshop:message.nothingToRedo') : t('workshop:message.redone', { label }), label === null ? 'warning' : 'info', label === null ? undefined : HISTORY_NOTICE_DURATION_MS);
  }, [montage, notify, t]);

  // ---------------------------------------------------------------------------- Menus et survol

  // Un menu de jonction attend la limite du moteur : un autre geste entre-temps l'emporte (jeton, déclaré plus haut).
  const openMenu = useCallback((items, x, y, context = null, anchor = null) => setMenu({ items, x, y, context, anchor }), []);
  const closeMenu = useCallback(() => { menuToken.current = null; setMenu(null); }, []);

  const onContextMenu = useCallback((event, at) => {
    const now = latest.current;
    if (!now.ready || now.busy || gestureRef.current) return;
    const ppf = at.pixelsPerSecond / rate;
    const hit = hitTest({ recipe: now.recipe, lanes: now.lanes, x: at.x, y: at.y, ppf, scrollLeft: at.scrollLeft, scrollY: at.scrollY ?? 0 });
    const point = { x: event.clientX, y: event.clientY };
    menuToken.current = null;
    const junction = junctionAt({ recipe: now.recipe, lanes: now.lanes, x: at.x, y: at.y, ppf, scrollLeft: at.scrollLeft, scrollY: at.scrollY ?? 0 });
    // Un fondu (sa zone, ou une jonction qui porte un enchaîné) : son menu, et il est sélectionné.
    const fadeRef = hit.kind === 'fade' ? hit.fade : junction?.crossfade > 0 ? { kind: 'cross', block: junction.block } : null;
    const fade = fadeRef ? resolveFade(now.recipe, fadeRef) : null;
    if (fade) {
      selectFade(fade.ref);
      openMenu(fadeMenu({ t: now.t, keys, kind: fade.ref.kind, frames: fade.frames, rate, decimal: decimalMark() }), point.x, point.y, { fade: fade.ref });
      return;
    }
    // Une jonction sans enchaîné : « Fondu enchaîné » 0,5 / 1 / 2 s, grisé avec le refus quand les sons n'ont pas de marge.
    if (junction) {
      const target = { track: junction.track, block: junction.block };
      const token = {};
      menuToken.current = token;
      const show = (cap) => {
        if (menuToken.current !== token) return;
        openMenu(junctionMenu({ t: now.t, cap, decimal: decimalMark() }), point.x, point.y, { junction: target });
      };
      now.montage.query(crossfadeMaxQuery(target.track, target.block)).then(
        (outcome) => show(Number.isFinite(outcome?.frames) ? outcome.frames : null),
        () => show(null),
      );
      return;
    }
    if (hit.kind === 'block') {
      const selection = now.selection.has(hit.block.id) ? now.selection : new Set([hit.block.id]);
      if (!now.selection.has(hit.block.id)) select([hit.block.id]);
      openMenu(blockMenu({
        t: now.t, keys, hasClip: !!clipRef.current,
        fadeIn: fadeAddState(now.recipe, selection, 'in'), fadeOut: fadeAddState(now.recipe, selection, 'out'),
      }), point.x, point.y, { selection });
    } else if (hit.kind === 'void') {
      setFade(null);
      setGap({ laneIndex: hit.laneIndex, gap: hit.gap });
      setSelection(NO_SELECTION);
      openMenu(gapMenu({ t: now.t, keys }), point.x, point.y);
    } else if (hit.kind === 'ruler') {
      const near = (now.recipe.markers ?? []).find((marker) => Math.abs(marker * ppf - at.scrollLeft - at.x) < 7);
      const frame = Math.round((at.scrollLeft + at.x) / ppf);
      openMenu(rulerMenu({ t: now.t, nearMarker: near ?? null }), point.x, point.y, { marker: near ?? null, frame });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keys, openMenu, rate, select, selectFade]);

  /** Action choisie dans un menu (clic droit ou « Poser ▾ »). */
  const runMenuAction = useCallback((item) => {
    const context = menu?.context;
    setMenu(null);
    if (typeof item.run === 'function') { item.run(); return; }
    switch (item.action) {
      case 'split': split(); break;
      case 'copy': void copy(); break;
      case 'paste': paste(); break;
      case 'fadeIn': case 'fadeOut': addFade(item.action === 'fadeIn' ? 'in' : 'out', context?.selection); break;
      case 'fadeDuration': setFadeDuration(context?.fade, item.seconds); break;
      case 'fadeRemove': removeFade(context?.fade ?? latest.current.selFade?.ref); break;
      case 'junctionCrossfade': if (context?.junction) setJunctionCrossfade(context.junction, item.seconds); break;
      case 'delete': case 'closeGap': remove(); break;
      case 'markerRemove': if (context?.marker != null) removeMarker(context.marker); break;
      case 'markerAdd': addMarker(context?.frame); break;
      case 'E': case 'W': case 'D': pose(item.action); break;
      default: break;
    }
  }, [addFade, addMarker, copy, menu, paste, pose, remove, removeFade, removeMarker, setFadeDuration, setJunctionCrossfade, split]);

  const onHover = useCallback((at) => {
    hoverAt.current = at;
    const now = latest.current;
    if (now.cutter && now.ready) {
      setHoverFade(null);
      const cut = at ? cutPosition({ recipe: now.recipe, lanes: now.lanes, at, cursor: frameOf(now.transport.time), markIn: now.markIn === null ? null : frameOf(now.markIn), markOut: now.markOut === null ? null : frameOf(now.markOut) }) : null;
      setCutHover((current) => (current?.frame === cut?.frame && current?.laneIndex === cut?.laneIndex ? current : cut));
      return;
    }
    if (!at || !now.ready || gestureRef.current) {
      setCursor(undefined);
      if (!gestureRef.current) setHoverFade(null);
      return;
    }
    const hit = hitTest({ recipe: now.recipe, lanes: now.lanes, x: at.x, y: at.y, ppf: at.pixelsPerSecond / rate, scrollLeft: at.scrollLeft, scrollY: at.scrollY ?? 0 });
    const hovered = hit.kind === 'fade' ? hit.fade : null;
    setHoverFade((current) => (sameFade(current, hovered) ? current : hovered));
    if (hit.kind === 'ruler' || hit.kind === 'void') setCursor('pointer');
    else if (hit.kind === 'fade') setCursor(hit.part === 'edge' ? 'ew-resize' : 'pointer');
    else if (hit.kind === 'block' && hit.level) setCursor(hit.level === 'gain' ? 'ns-resize' : 'ew-resize');
    else if (hit.kind === 'block') setCursor(hit.zone === 'body' ? 'grab' : 'ew-resize');
    else setCursor(undefined);
  }, [rate]);

  // Les candidats d'aimantation évoluent aussi sans mouvement du pointeur (lecture, marques, recette).
  useEffect(() => {
    if (cutter) onHover(hoverAt.current);
  }, [cutter, ready, recipe, lanes, transport.time, markIn, markOut, onHover]);

  // Maj peut changer l'aimant sans déplacement de souris : le liseré suit avant le clic.
  useEffect(() => {
    if (!cutter) return undefined;
    const updateSnap = (event) => {
      if (event.key === 'Shift' && hoverAt.current) onHover({ ...hoverAt.current, shiftKey: event.shiftKey });
    };
    window.addEventListener('keydown', updateSnap);
    window.addEventListener('keyup', updateSnap);
    return () => {
      window.removeEventListener('keydown', updateSnap);
      window.removeEventListener('keyup', updateSnap);
    };
  }, [cutter, onHover]);

  const shown = useMemo(() => previewLanes(lanes, live?.preview, rate), [lanes, live, rate]);
  const fades = useMemo(() => ({ selected: selFade?.ref ?? null, hover: hoverFade }), [selFade, hoverFade]);
  const overlay = live ? { insertionLine: live.insertionLine ?? null, lasso: live.lasso ?? null, snapLine: live.snapLine ?? null, limit: live.limit ?? null, label: live.label ?? null } : cutter && cutHover ? { cutLine: cutHover.frame / rate, cutLane: cutHover.laneIndex } : null;

  return {
    selection, selGap: selGap && { laneIndex: selGap.laneIndex, start: selGap.start, stop: selGap.stop }, selFade, overlay, lanes: shown,
    gesturing: !!live, cursor, menu, hasClip, canFade, canCrossfade,
    cutter, dragNeedle,
    canvas: { onPress, onContextMenu, onHover, cursor: cutter ? CUTTER_CURSOR : cursor, zoomLocked: !!live, fades },
    select, selectFade, clearSelection, cancel, closeMenu, openMenu, runMenuAction,
    actions: { split, toggleCutter: () => { setCutter((value) => !value); setCutHover(null); }, remove, copy, cut: () => copy(true), paste, addFade, setFadeDuration, setJunctionCrossfade, marker: () => addMarker(), markerPrev: () => gotoMarker(-1), markerNext: () => gotoMarker(1), zoomRange, fitAll, undo, redo, fade, crossfade },
  };
}
