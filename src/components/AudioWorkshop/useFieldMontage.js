// Montage d'un champ son : la recette courante (moteur Rust = autorité), les sons qu'elle emploie et leurs pics.
// À l'ouverture : la recette enregistrée du son produit si elle est encore utilisable (« Éditer » rouvre la
// recette), sinon le son du champ posé seul sur la piste 1. Chaque geste passe par `audio_workshop_apply_gesture`.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { loadAudioPeaks } from '../../store/audioPeaks.js';
import { rustMessageEnvelope } from '../../i18n/userMessage.js';
import { basename } from '../../utils/fileUtils.js';
import { checkAudioRecipeSource, inspectAudioRecipeSource } from '../../store/audioRecipes.js';
import { WORKSHOP_SOURCE_ID } from './workshopExtract.js';
import { fieldPlaceGesture, findFieldRecipe, recipeSourceMap, timelinePeaks } from './fieldMontage.js';
import { assembleWorkshopSelection } from './workshopAssembly.js';
import { emptyWorkshopRecipe } from './workshopRecipe.js';
import { EMPTY_HISTORY, pushHistory, redoHistory, undoHistory } from './workshopGestures.js';

const USABLE = new Set(['ready', 'compatibleDecoder']);

/** Recette enregistrée rouvrable : chaque source est encore celle de l'enregistrement. */
async function reopenSavedRecipe(recipe, options) {
  const missing = new Set();
  let failed = false;
  for (const source of recipe.sources ?? []) {
    try {
      const check = await checkAudioRecipeSource(source, options);
      if (!USABLE.has(check?.status)) failed = true;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      failed = true;
      const message = rustMessageEnvelope(error);
      if (message?.code === 'AUDIO_WORKSHOP_CHECK_FAILED'
        && rustMessageEnvelope(message.detail)?.code === 'AUDIO_WORKSHOP_FILE_NOT_FOUND') {
        missing.add(source.path);
      }
    }
  }
  return failed ? { ok: false, reason: { missingNames: [...missing].map(basename) } } : { ok: true };
}

/**
 * @param {{ file: string, readAudioRecipes?: () => object }} options
 * @returns {{ status: 'idle'|'loading'|'ready'|'failed', error: any, recipe: object|null, sources: Record<string,string>,
 *   peaks: object|null, peaksFailed: boolean, reopened: boolean, fallbackReason: any, edits: number, modified: boolean,
 *   apply: (gesture: object, options?: { label?: string }) => Promise<object>,
 *   applyAll: (gestures: object[], options?: { label?: string }) => Promise<object>, query: Function, undo: () => string|null,
 *   redo: () => string|null, undoLabel: string|null, canRedo: boolean }} `edits` : étapes annulables de la séance (montage non validé si > 0)
 */
export function useFieldMontage({ file, readAudioRecipes, blank = false, initialItems = null }) {
  const initial = () => (file || initialItems?.length ? { status: 'loading', recipe: null } : blank ? { status: 'ready', recipe: emptyWorkshopRecipe() } : { status: 'idle', recipe: null });
  const [state, setState] = useState(() => {
    const start = initial();
    return { ...start, error: null, sources: {}, reopened: false, fallbackReason: null, base: start.recipe };
  });
  const [peaksBySource, setPeaksBySource] = useState({});
  const [peaksFailed, setPeaksFailed] = useState(false);
  const recipeRef = useRef(null);
  // Historique de la séance (Ctrl+Z / Ctrl+Y de l'atelier) : états de recette et libellé du geste qui les a quittés.
  const historyRef = useRef(EMPTY_HISTORY);
  const [history, setHistoryState] = useState(EMPTY_HISTORY);
  const setHistory = useCallback((next) => { historyRef.current = next; setHistoryState(next); }, []);
  const readRef = useRef(readAudioRecipes);
  readRef.current = readAudioRecipes;

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const start = initial();
    recipeRef.current = start.recipe;
    setHistory(EMPTY_HISTORY);
    setState({ ...start, error: null, sources: {}, reopened: false, fallbackReason: null, base: start.recipe });
    setPeaksFailed(false);
    // Atelier sans champ (depuis la médiathèque) : montage vide (`blank`), ou aucun montage.
    if (!file && !initialItems?.length) return undefined;
    (async () => {
      let recipe = initialItems?.length
        ? await assembleWorkshopSelection(initialItems, { signal: controller.signal })
        : findFieldRecipe(readRef.current?.(), file);
      let reopened = false;
      let fallbackReason = null;
      if (recipe && !initialItems?.length) {
        try {
          const verdict = await reopenSavedRecipe(recipe, { signal: controller.signal });
          if (verdict.ok) reopened = true; else { fallbackReason = verdict.reason ?? null; recipe = null; }
        } catch (error) { fallbackReason = error; recipe = null; }
      }
      if (!recipe) {
        const source = await inspectAudioRecipeSource(WORKSHOP_SOURCE_ID, file, 0, { signal: controller.signal });
        ({ recipe } = await invoke('audio_workshop_apply_gesture', { recipe: emptyWorkshopRecipe(), gesture: fieldPlaceGesture(source) }));
      }
      if (cancelled) return;
      recipeRef.current = recipe;
      setState({ status: 'ready', error: null, recipe, sources: recipeSourceMap(recipe), reopened, fallbackReason, base: initialItems?.length ? emptyWorkshopRecipe() : recipe });
    })().catch((error) => {
      if (cancelled || error?.name === 'AbortError') return;
      // Le montage existe peut-être déjà : seules les pics manquent.
      if (recipeRef.current) setPeaksFailed(true); else setState((current) => ({ ...current, status: 'failed', error }));
    });
    return () => { cancelled = true; controller.abort(); recipeRef.current = null; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `initial` ne dépend que de `file` et `blank`
  }, [file, blank, initialItems, setHistory]);

  // Pics de chaque son de la recette, chargés une fois par chemin (un son posé par glisser arrive ensuite).
  const peaksPathsRef = useRef(new Map());
  const sourceList = state.recipe?.sources ?? [];
  const sourceKey = sourceList.map((source) => `${source.id}=${source.path}`).join('|');
  useEffect(() => {
    const controller = new AbortController();
    const loading = new Set();
    for (const source of state.recipe?.sources ?? []) {
      if (peaksPathsRef.current.get(source.id) === source.path) continue;
      peaksPathsRef.current.set(source.id, source.path);
      loading.add(source.id);
      loadAudioPeaks(source.path, { signal: controller.signal })
        .then((peaks) => {
          loading.delete(source.id);
          setPeaksBySource((current) => ({ ...current, [source.id]: peaks }));
        })
        .catch((error) => {
          if (error?.name === 'AbortError') return;
          loading.delete(source.id);
          setPeaksFailed(true);
        });
    }
    return () => {
      // Le prochain effet doit relancer ces pics avant que leurs rejets d'annulation arrivent.
      for (const id of loading) peaksPathsRef.current.delete(id);
      controller.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `sourceKey` résume la liste des sons
  }, [sourceKey]);

  /**
   * Un geste de l'utilisateur, fait d'un ou plusieurs gestes du moteur, chacun appliqué à la recette rendue par le
   * précédent. Tout ou rien : la recette n'est remplacée, en une seule étape d'historique (`label`, Ctrl+Z), qu'après
   * le dernier ; un refus en cours de route laisse la piste intacte et rejette avec l'erreur typée du moteur.
   */
  const applyAll = useCallback(async (gestures, { label = null } = {}) => {
    const current = recipeRef.current;
    if (!current) throw new Error('workshop: no recipe');
    let recipe = current;
    for (const gesture of gestures) ({ recipe } = await invoke('audio_workshop_apply_gesture', { recipe, gesture }));
    if (recipeRef.current !== current) return recipe;
    recipeRef.current = recipe;
    setHistory(pushHistory(historyRef.current, { label, state: current }));
    setState((previous) => ({ ...previous, recipe, sources: recipeSourceMap(recipe) }));
    return recipe;
  }, [setHistory]);

  /** Un seul geste du moteur (voir `applyAll`). */
  const apply = useCallback((gesture, options) => applyAll([gesture], options), [applyAll]);

  /** Geste de lecture (copie d'un bloc, durée maximale d'un fondu) : réponse du moteur, recette intacte. */
  const query = useCallback(async (gesture) => {
    const current = recipeRef.current;
    if (!current) throw new Error('workshop: no recipe');
    return invoke('audio_workshop_apply_gesture', { recipe: current, gesture });
  }, []);

  const restore = useCallback((recipe) => {
    recipeRef.current = recipe;
    setState((previous) => ({ ...previous, recipe, sources: recipeSourceMap(recipe) }));
  }, []);

  /** Annule le dernier geste de la séance : son libellé, ou `null` s'il n'y a rien à annuler. */
  const undo = useCallback(() => {
    const current = recipeRef.current;
    const step = current ? undoHistory(historyRef.current, current) : null;
    if (!step) return null;
    setHistory(step.history);
    restore(step.restore);
    return step.label ?? '';
  }, [restore, setHistory]);

  const redo = useCallback(() => {
    const current = recipeRef.current;
    const step = current ? redoHistory(historyRef.current, current) : null;
    if (!step) return null;
    setHistory(step.history);
    restore(step.restore);
    return step.label ?? '';
  }, [restore, setHistory]);

  /**
   * Rouvre la recette d'un son de la médiathèque sur la ligne de temps (atelier sans champ). Une étape de la séance :
   * Ctrl+Z rend le montage d'avant. Refuse (lève) si une source de la recette n'est plus celle de l'enregistrement.
   */
  const reopen = useCallback(async (recipe, label = null) => {
    const verdict = await reopenSavedRecipe(recipe);
    if (!verdict.ok) throw Object.assign(new Error('workshop: recipe not reopenable'), { reason: verdict.reason });
    const current = recipeRef.current;
    if (!current) throw new Error('workshop: no recipe');
    recipeRef.current = recipe;
    setHistory(pushHistory(historyRef.current, { label, state: current }));
    setState((previous) => ({ ...previous, recipe, sources: recipeSourceMap(recipe) }));
    return recipe;
  }, [setHistory]);

  const peaks = useMemo(
    () => (state.recipe ? timelinePeaks(state.recipe, peaksBySource) : null),
    [state.recipe, peaksBySource],
  );
  const lastStep = history.past[history.past.length - 1] ?? null;
  return {
    ...state, edits: history.past.length, modified: !!state.recipe && state.recipe !== state.base, peaks, peaksBySource, peaksFailed, apply, applyAll, query, reopen, undo, redo,
    undoLabel: lastStep ? lastStep.label ?? '' : null, canRedo: history.future.length > 0,
  };
}
