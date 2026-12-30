import { invokeAudioSource } from '../../store/audioSourceRequest.js';
// Atelier audio : une seule fenêtre, quelle que soit l'origine. En-tête (titre, origine, attente
// d'une voix, fermer ; les messages passent par les notifications), colonne SOURCE + MONTAGE, panneau Médias (en bas ou à droite), pied Fermer / Valider.
//  - origine « médiathèque » (`item`, depuis l'arbre, le graphe ou la médiathèque) : le son ouvert dans la source,
//    un montage vide, que « Enregistrer comme nouveau son » range dans la médiathèque. Les extraits n'écrivent que la médiathèque.
//  - origine « champ » (`field`) : la source est vide (bande d'invite), le son du champ est sur la ligne de temps
//    (recette rouverte ou son posé seul), « Valider » publie le montage dans le champ.
// Un son de la médiathèque s'ouvre dans la source par double clic ; la forme d'onde de la source ou une ligne du
// panneau se glisse sur une piste (pose par le moteur). Un transport par zone et une zone active (dernier clic) :
// Espace, J/K/L, les flèches, Entrée/Sortie et le zoom vont à la zone active.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { useMessageLanguage } from '../../i18n/useMessageLanguage.js';
import { TIMELINE_RATE } from '../../audio/positionClock.js';
import { loadAudioPeaks } from '../../store/audioPeaks.js';
import { inspectAudioRecipeSource } from '../../store/audioRecipes.js';
import { getCurrentShortcuts, getShortcutLabelMap } from '../../store/keyboardShortcuts.js';
import { useProjectContext } from '../../store/ProjectContext';
import { withProjectMediaOutput } from '../../store/projectMediaOutput.js';
import { basename, pathKey } from '../../utils/fileUtils';
import { logger } from '../../utils/logger';
import { Tooltip } from '../common/Tooltip';
import { ContentDialog } from '../common/ContentDialog.jsx';
import { Button } from '../common/Button';
import { Loader2 } from '../icons/LucideLocal';
import { useWorkshopCloseGuard } from '../../hooks/useWindowCloseGuard.js';
import { DiscardDialog } from './DiscardDialog.jsx';
import { ExtractNameDialog } from './ExtractNameDialog.jsx';
import { SourcePanel } from './SourcePanel.jsx';
import { TimelinePanel } from './TimelinePanel.jsx';
import { IconClose } from './workshopIcons.jsx';
import { WorkshopMediaPanel } from './WorkshopMediaPanel.jsx';
import { useWorkshopAudioInputs } from './useWorkshopAudioInputs.jsx';
import { useWorkshopNotices } from './useWorkshopNotices.jsx';
import { WorkshopMenu } from './WorkshopMenu.jsx';
import { AssociatePopover } from '../common/AssociatePopover.jsx';
import { useFieldMontage } from './useFieldMontage.js';
import { useMontageTransport } from './useMontageTransport.js';
import { useSourceTransport } from './useSourceTransport.js';
import { useWorkshopExtract } from './useWorkshopExtract.js';
import { useWorkshopEditing } from './useWorkshopEditing.js';
import { useWorkshopShortcuts } from './useWorkshopShortcuts.js';
import { createInspectionCache } from './workshopInspect.js';
import { poseGesture, poseOnFrozenTrack, snapDrop, snapSettings } from './workshopGestures.js';
import { associateNotice, mediaRowMenu, poseMenu, reopenState, sharedFoot } from './workshopMenus.js';
import { presentWorkshopError, reopenFallbackMessage, workshopErrorNotice } from './workshopErrors.js';
import { assignEverywhere, attemptAssociation, ensureFieldAssigned, FIELD_ASSIGN_REFUSED_CODE, publishFieldRecipe } from './fieldPublish.js';
import { findFieldRecipe, rangeGesture, timelineLanes } from './fieldMontage.js';
import { useHeightDrag, useWorkshopSizes } from './useWorkshopSizes.js';
import { MEDIA_MIN, trackHeightAt } from './workshopSizes.js';
import { holdPublication } from './pendingPublications.js';
import { workshopProjectKey } from './workshopProject.js';
import { framesToSeconds, newMontageName, projectRecipeTable, resolveSourceRange } from './workshopRecipe.js';
import { extractDisplayName, sourceStem } from './workshopExtract.js';
import { publishMontageSound, recipeToPublish } from './montagePublish.js';
import { trackGainGesture } from './workshopLevels.js';
import { NUDGE_SECONDS } from './workshopShuttle.js';
import { clock, span } from './workshopFormat.js';
import {
  DRAG_THRESHOLD, dropGestures, dropPreview, laneAt, mediaDropDuration, mediaTagsOf, nextBlockId, nextTrackId, recipeSourceFor, silentGaps, targetAfterRemoval, clampPieceToSource, workshopBusyForbids, sourcePiece, timelineExtent,
  TRACK_SCROLL_END,
} from './workshopTimeline.js';
import { ZOOM_MIN, clampZoom } from './waveformMath.js';
import './AudioWorkshop.css';

const ZOOM_STEP = 1.5;
const INITIAL_VIEW = { zoom: ZOOM_MIN, anchor: null };
const NO_LIBRARY = { items: [], mediaTags: {} };
const SEEK_FAR_SECONDS = 10;
// Libellé de pose dans l'historique : une clé littérale par geste (aucune clé construite à l'exécution).
function poseLabel(kind, params) {
  if (kind === 'E') return translateMedia('workshop:hist.pose.E', params);
  if (kind === 'W') return translateMedia('workshop:hist.pose.W', params);
  return translateMedia('workshop:hist.pose.D', params);
}

function originTitle(origin) {
  const name = origin?.name ?? '';
  if (origin?.kind === 'recit') return translateMedia('workshop:field.origin', { name });
  if (origin?.kind === 'selection') return translateMedia('workshop:field.origin.selection', { name });
  return translateMedia('workshop:field.origin.other', { name });
}

/** Sous-titre de l'en-tête, le nom en gras (la phrase entière reste une seule clé). */
function HeadSub({ text, name }) {
  const at = name ? text.indexOf(name) : -1;
  if (at < 0) return <span className="sub">{text}</span>;
  return <span className="sub">{text.slice(0, at)}<b>{name}</b>{text.slice(at + name.length)}</span>;
}

/**
 * @param {object} props
 * @param {{ path: string, name?: string, durationSecs?: number }|null} [props.item] son ouvert dans la source
 * @param {{ file: string, onPick: (path: string) => any, origin: { kind: 'recit'|'selection'|'other', name: string } }|null} [props.field]
 *   champ son édité (origine champ) : `onPick` affecte le champ et rend l'issue du geste (`{ status }` du graphe)
 * @param {{ storyNames?: string[] }|null} [props.contextRequest] demande d'outil de l'arbre ou du graphe
 * @param {string[]} [props.sourceTags] étiquettes de la source, reportées sur les extraits
 * @param {(path: string, tag: string) => void} [props.onAddMediaTag]
 * @param {number} [props.projectEpoch] époque du projet à l'ouverture (garde de la médiathèque)
 * @param {(createdPaths: string[], result?: { savedPath: string }) => void} props.onClose appelé une fois, avec les sons créés et le nouveau montage éventuel
 */
export function AudioWorkshop({
  item = null, field = null, initialItems = null, initialName = '', contextRequest = null, sourceTags = [], onAddMediaTag, projectEpoch, onClose,
}) {
  useMessageLanguage();
  const t = translateMedia;
  const {
    workspaceDir, savePath, mediaStorage, onMediaCreated, addAudioRecipe, readAudioRecipes, isAudioShared, readMediaLibrary,
    replaceAudioEverywhere, assignAudioToField, readAudioFieldTargets, readAudioPlaces, audioRecipes,
  } = useProjectContext();
  const fieldFile = field?.file ?? null;

  // Son ouvert dans la source : celui de l'ouverture, puis celui choisi dans le panneau Médias.
  const [sourceItem, setSourceItem] = useState(item);
  // Dernier extrait créé : sa ligne est sélectionnée dans le panneau Médias.
  const [revealPath, setRevealPath] = useState(null);
  const sourceName = sourceItem ? (sourceItem.name || basename(sourceItem.path)) : '';
  const library = useMemo(() => readMediaLibrary?.() ?? NO_LIBRARY, [readMediaLibrary]);
  // `audioRecipes` (état) change quand un extrait ou une validation ajoute une recette : la puce et ✎ suivent.
  const recipes = projectRecipeTable({ audioRecipes, readAudioRecipes });

  // Zone active : le montage depuis un champ, la source sinon.
  const [activeZone, setActiveZone] = useState(field ? 'timeline' : 'source');
  const [peaks, setPeaks] = useState(null);
  const [peaksError, setPeaksError] = useState(false);
  const [marks, setMarks] = useState({});
  const [view, setView] = useState(INITIAL_VIEW);
  const [timelineMarkIn, setTimelineMarkIn] = useState(null);
  const [timelineMarkOut, setTimelineMarkOut] = useState(null);
  const [timelineView, setTimelineView] = useState(INITIAL_VIEW);
  const [target, setTarget] = useState(0);
  const [dock, setDock] = useState('bottom');
  const [panelOpen, setPanelOpen] = useState(true);
  // Hauteurs de la source et des pistes : préférences d'affichage retenues, hors historique.
  const sizes = useWorkshopSizes();
  const { width, height, media, mediaMax } = sizes.layout;
  const dragHeight = useHeightDrag();
  const [drag, setDrag] = useState(null);
  const [ask, setAsk] = useState(false);
  const [discardAsk, setDiscardAsk] = useState(false);
  const [reopenAsk, setReopenAsk] = useState(null);
  const [askMontage, setAskMontage] = useState(false);
  const [defaultNewName] = useState(() => !item && !field ? (initialName || newMontageName(t)) : '');
  const [newName, setNewName] = useState(defaultNewName);
  // Fenêtre Utilisation / Associer à… du panneau Médias (`AssociatePopover`).
  const [assoc, setAssoc] = useState(null);
  const [failure, setFailure] = useState(null);
  const [fieldFailure, setFieldFailure] = useState(null);
  const [working, setWorking] = useState(null);
  const [closing, setClosing] = useState(false);
  const timelineWaveRef = useRef(null);
  const mounted = useRef(true);
  // Verrou synchrone des gestes : deux dépôts rapides ne se croisent pas (l'état `working` n'est lu qu'au rendu suivant).
  const gestureLock = useRef(false);
  // Sons écrits par l'atelier depuis le montage (extraits, nouveau son) : sélectionnés dans la médiathèque à la fermeture.
  const montageCreated = useRef([]);
  // « Piste figée : posé sans décaler » : dit une seule fois par séance.
  const frozenTold = useRef(false);
  // Inspections anticipées (glisser, son ouvert dans la source) : le dépôt n'attend plus le décodage.
  const inspections = useRef(null);
  inspections.current ??= createInspectionCache({
    inspect: inspectAudioRecipeSource,
    quickKey: (path, options) => invokeAudioSource(invoke, 'audio_workshop_source_quick_key', { path }, options),
  });
  useEffect(() => {
    mounted.current = true;
    const cache = inspections.current;
    return () => { mounted.current = false; cache.clear(); };
  }, []);

  // Zone source. Les marques sont gardées par son pendant la séance.
  const sourcePath = sourceItem?.path ?? null;
  const markIn = marks[sourcePath]?.markIn ?? null;
  const markOut = marks[sourcePath]?.markOut ?? null;
  const setMark = useCallback((key, value) => {
    setMarks((current) => ({ ...current, [sourcePath]: { ...current[sourcePath], [key]: value } }));
  }, [sourcePath]);
  const setMarkIn = useCallback((value) => setMark('markIn', value), [setMark]);
  const setMarkOut = useCallback((value) => setMark('markOut', value), [setMark]);
  const tagsOfSource = sourceItem === item ? sourceTags : mediaTagsOf(library.mediaTags, sourcePath);
  const extract = useWorkshopExtract({
    path: sourcePath, sourceTags: tagsOfSource, onAddMediaTag, projectEpoch, inspectSource: (id, path) => inspections.current.take(id, path),
  });
  const transport = useSourceTransport({
    path: sourcePath, durationSeconds: sourceItem?.durationSecs, exactSource: extract.listenSource, exactFailed: extract.listenFailed,
  });
  const duration = peaks?.duration || transport.duration || sourceItem?.durationSecs || 0;
  const length = Math.round(duration * TIMELINE_RATE);
  const range = useMemo(() => resolveSourceRange({ markIn, markOut, length }), [markIn, markOut, length]);

  // Zone montage : la recette du champ, ou un montage vide depuis la médiathèque.
  const montage = useFieldMontage({ file: fieldFile, readAudioRecipes, blank: !field, initialItems });
  const montageTransport = useMontageTransport({
    fieldFile,
    recipe: montage.recipe, sources: montage.sources, failed: montage.status === 'failed',
  });
  const montageLength = montage.recipe?.length ?? 0;
  const montageDuration = montageLength > 0 ? montageLength / TIMELINE_RATE : 0;
  const timelineRange = useMemo(
    () => resolveSourceRange({ markIn: timelineMarkIn, markOut: timelineMarkOut, length: montageLength }),
    [timelineMarkIn, timelineMarkOut, montageLength],
  );
  const lanes = useMemo(() => {
    const names = Object.fromEntries((montage.recipe?.sources ?? []).map((source) => [source.id, sourceStem(basename(source.path))]));
    const gains = Object.fromEntries((montage.recipe?.tracks ?? []).map((track) => [track.id, track.gainDb ?? 0]));
    return timelineLanes(montage.recipe).map((lane, index) => ({
      ...lane, gainDb: gains[lane.id], height: trackHeightAt(sizes.sizes, index), blocks: lane.blocks.map((block) => ({ ...block, name: names[block.sourceId] ?? '' })),
    }));
  }, [montage.recipe, sizes.sizes]);
  const gaps = useMemo(() => silentGaps(montage.recipe).map((gap) => ({ start: framesToSeconds(gap.start), stop: framesToSeconds(gap.stop) })), [montage.recipe]);
  const markers = useMemo(() => (montage.recipe?.markers ?? []).map((frame) => framesToSeconds(frame.at ?? frame)), [montage.recipe]);
  const targetIndex = Math.min(target, Math.max(0, lanes.length - 1));
  const busy = working !== null;
  const answerDiscard = useWorkshopCloseGuard({ montage, setDiscardAsk });
  // Messages : plus dans l'en-tête, dans les notifications d'Annuler / Rétablir, au-dessus de l'atelier.
  const inspectFailed = extract.sourceStatus === 'failed'
    ? translateMedia('workshop:error.inspect.failed', { reason: presentWorkshopError(extract.sourceError) })
    : '';
  const loadError = montage.status === 'failed' ? t('workshop:timeline.failed', { reason: presentWorkshopError(montage.error) }) : '';
  const alert = fieldFailure || (failure ? failure.text ? failure : workshopErrorNotice(failure) : null)
    || (inspectFailed ? workshopErrorNotice(extract.sourceError, inspectFailed) : null)
    || (loadError ? workshopErrorNotice(montage.error, loadError) : null);
  const alertText = typeof alert === 'string' ? alert : alert?.text ?? '';
  const alertDetail = alert?.detail ?? '';
  const alertSeverity = alert?.severity ?? 'error';
  const notices = useWorkshopNotices({ alertText, alertDetail, alertSeverity, onDismissAlert: () => { setFailure(null); setFieldFailure(null); } });
  const announce = notices.announce;
  const notify = useCallback((text, severity = 'info', autoCloseMs) => { setFailure(null); setFieldFailure(null); announce(text, severity, autoCloseMs); }, [announce]);
  const keys = getShortcutLabelMap(getCurrentShortcuts());
  const editing = useWorkshopEditing({
    montage, lanes, run: runGestures, transport: montageTransport, targetIndex, setTarget, markIn: timelineMarkIn, markOut: timelineMarkOut,
    extent: timelineExtent(montageDuration), setView: setTimelineView, notify, onFailure: setFailure, busy, isLocked: () => gestureLock.current, pose, tellFrozen, t, keys,
    markNotice: notices.mark,
  });
  // Geste hors moteur réussi (entrée, sortie) : l'avertissement du geste précédent se ferme.
  const settleNotice = () => notices.settle(notices.mark());

  useEffect(() => {
    if (!sourcePath) return undefined;
    const controller = new AbortController();
    setPeaks(null);
    setPeaksError(false);
    loadAudioPeaks(sourcePath, { signal: controller.signal })
      .then(setPeaks)
      .catch((error) => { if (error?.name !== 'AbortError') setPeaksError(true); });
    return () => controller.abort();
  }, [sourcePath]);

  // Une seule lecture à la fois : activer une zone arrête l'autre.
  const transportsRef = useRef(null);
  transportsRef.current = { source: transport, timeline: montageTransport };
  useEffect(() => {
    const { source, timeline } = transportsRef.current;
    if (activeZone === 'timeline') source.pause(); else timeline.pause();
  }, [activeZone]);

  const sourceZone = { transport, duration, markIn, markOut, setMarkIn, setMarkOut, setView };
  const timelineZone = {
    transport: montageTransport, duration: montageDuration, markIn: timelineMarkIn, markOut: timelineMarkOut,
    setMarkIn: setTimelineMarkIn, setMarkOut: setTimelineMarkOut, setView: setTimelineView,
  };
  const zone = activeZone === 'timeline' ? timelineZone : sourceZone;

  const finishClose = useCallback(async () => {
    setClosing(true);
    transport.pause();
    montageTransport.pause();
    // Un extrait demandé n'est jamais perdu : pendant son écriture, Fermer est retenu et l'atelier se
    // ferme seul à la fin ; en cas d'échec il reste ouvert, l'erreur affichée (voir `createExtract`).
    const outcome = await extract.requestClose();
    if (!outcome.closed) {
      if (mounted.current) setClosing(false);
      return;
    }
    onClose([...outcome.created, ...montageCreated.current]);
  }, [extract, montageTransport, onClose, transport]);

  const handleClose = useCallback(async () => {
    if (closing || working) return;
    if (drag) { setDrag(null); return; }
    // Sans Ctrl+Z, fermer un montage modifié et non validé demande d'abord confirmation.
    if (montage.modified) { setDiscardAsk(true); return; }
    await finishClose();
  }, [closing, drag, finishClose, montage.modified, working]);

  const seekBy = (delta) => zone.transport.seek(Math.min(Math.max(0, zone.transport.time + delta), zone.duration));

  const zoomBy = useCallback((factor) => {
    zone.setView((current) => ({ zoom: clampZoom(current.zoom * factor), anchor: { time: zone.transport.time, x: null } }));
  }, [zone]);

  const openInSource = useCallback((source) => {
    // Un extrait en cours d'écriture ne doit pas perdre son atelier : pas de changement de source.
    if (!source || workshopBusyForbids({ extractBusy: extract.busy })) return;
    if (source.path !== sourcePath) {
      transport.pause();
      setSourceItem(source);
      setView(INITIAL_VIEW);
    }
    setActiveZone('source');
  }, [extract.busy, sourcePath, transport]);

  // Micro et voix du panneau Médias (§14.6) : le son arrivé est sélectionné dans le panneau et s'ouvre dans la source.
  const inputs = useWorkshopAudioInputs({
    projectEpoch,
    onArrived: (source) => { setRevealPath(source.path); openInSource(source); },
    onNotice: (text) => announce(text, 'success'),
  });
  // États annoncés une fois, quand ils apparaissent : montage rouvert, fermeture retenue par l'écriture d'un extrait.
  const reopened = montage.reopened;
  useEffect(() => { if (reopened) announce(t('workshop:message.reopened')); }, [reopened, announce, t]);
  const closingName = closing && extract.busy ? extract.pendingName ?? '' : null;
  useEffect(() => {
    if (closingName !== null) announce(t('workshop:message.closing', { name: closingName }));
  }, [closingName, announce, t]);

  const extractSentence = range.ok
    ? (range.whole && markIn === null && markOut === null
      ? t('workshop:ask.sentence.whole', { duration: span(duration) })
      : t('workshop:ask.sentence.range', {
        start: clock(markIn ?? 0), end: clock(markOut ?? duration), duration: span(framesToSeconds(range.frames)),
      }))
    : '';

  function askExtract() {
    if (!range.ok) {
      setFailure({ key: 'workshop:range.invalid' });
      return;
    }
    setFailure(null);
    setAsk(true);
  }

  async function createExtract(name) {
    setAsk(false);
    setFailure(null);
    const result = await extract.create({ markIn, markOut, name });
    if (!mounted.current || result.busy) return;
    if (result.ok) {
      setRevealPath(result.path);
      announce(t('workshop:message.created', { name: extractDisplayName(result.name), duration: span(result.duration) }), 'success');
    } else {
      setFailure(workshopErrorNotice(result.error, t('workshop:error.extract.failed', { name: result.name, reason: presentWorkshopError(result.error) })));
    }
  }

  /**
   * Gestes du moteur, l'un après l'autre ; une erreur s'affiche en notification. `noticeMark` : numéro de la carte au
   * début du geste de l'utilisateur, pris avant un refus émis pendant ce geste (piste figée) ; une réussite ne ferme
   * que l'avertissement d'un geste précédent.
   */
  async function runGestures(gestures, after, locked = false, label = null, noticeMark = notices.mark()) {
    if (!gestures.length || (!locked && (gestureLock.current || working)) || montage.status !== 'ready') {
      if (locked) releaseGestureLock();
      return;
    }
    gestureLock.current = true;
    setFieldFailure(null);
    setWorking('gesture');
    try {
      // Un geste de l'utilisateur = une étape d'historique, même s'il envoie plusieurs gestes au moteur ; tout ou rien.
      await montage.applyAll(gestures, { label });
      if (mounted.current) { notices.settle(noticeMark); after?.(); }
    } catch (error) {
      if (mounted.current) setFieldFailure(workshopErrorNotice(error));
    } finally {
      releaseGestureLock();
    }
  }

  function releaseGestureLock() {
    gestureLock.current = false;
    if (mounted.current) setWorking(null);
  }

  // ---- Sons écrits depuis le montage : extrait (la plage, ou tout le montage) et « Enregistrer comme nouveau son ».
  const montageRange = timelineMarkIn !== null && timelineMarkOut !== null ? timelineRange : null;
  const montageSentence = montageRange?.ok
    ? t('workshop:ask.sentence.range', { start: clock(timelineMarkIn), end: clock(timelineMarkOut), duration: span(framesToSeconds(montageRange.frames)) })
    : t('workshop:ask.sentence.whole', { duration: span(montageDuration) });
  const montageStem = sourceStem(basename(montage.recipe?.sources?.[0]?.path ?? '')) || t('workshop:timeline.newSound');

  async function publishMontage(name, range, fallbackName = t('workshop:extract.defaultName', { name: montageStem })) {
    if (!workspaceDir) throw new Error(t('workshop:error.validate.workspace'));
    const recipe = await recipeToPublish(montage.query, montage.recipe, range);
    return publishMontageSound({
      invoke,
      runWithOutput: withProjectMediaOutput,
      outputContext: mediaStorage ?? { root: workspaceDir, ephemeral: true },
      newRequestId: () => crypto.randomUUID(),
      recipe,
      sources: montage.sources,
      name,
      fallbackName,
      project: workshopProjectKey({ savePath, workspaceDir }),
      register: ({ output, recipe: written }) => {
        addAudioRecipe?.(output, written);
        onMediaCreated?.(output, { projectEpoch });
        montageCreated.current.push(output);
      },
    });
  }

  async function createMontageExtract(name) {
    setAskMontage(false);
    if (gestureLock.current || working || montage.status !== 'ready') return;
    gestureLock.current = true;
    setFieldFailure(null);
    setWorking('extract');
    try {
      const { output, recipe } = await publishMontage(name, montageRange);
      if (mounted.current) {
        setRevealPath(output);
        announce(t('workshop:message.created', { name: extractDisplayName(basename(output)), duration: span(framesToSeconds(recipe.length)) }), 'success');
      }
    } catch (error) {
      if (mounted.current) setFieldFailure(workshopErrorNotice(error, t('workshop:error.extract.failed', { name: name || montageStem, reason: presentWorkshopError(error) })));
    } finally {
      releaseGestureLock();
    }
  }

  /** « Enregistrer comme nouveau son » (atelier ouvert depuis la médiathèque) : un son de plus, le montage reste rouvrable. */
  async function saveAsNew() {
    if (field || gestureLock.current || !canValidate) return;
    montageTransport.pause();
    gestureLock.current = true;
    setFieldFailure(null);
    setWorking('validate');
    try {
      const { output } = await publishMontage(newName, null, defaultNewName || undefined);
      transport.pause();
      if (mounted.current) onClose([...montageCreated.current], { savedPath: output });
    } catch (error) {
      if (mounted.current) setFieldFailure(workshopErrorNotice(error, t('workshop:error.validate.failed', { reason: presentWorkshopError(error) })));
    } finally {
      releaseGestureLock();
    }
  }

  function runRangeGesture(kind) {
    const gesture = rangeGesture(kind, timelineRange, { markIn: timelineMarkIn, markOut: timelineMarkOut });
    if (!gesture) return;
    void runGestures([gesture], () => { setTimelineMarkIn(null); setTimelineMarkOut(null); }, false, kind === 'keep' ? t('workshop:hist.keep') : t('workshop:hist.cut'));
  }


  // ---- Glisser vers la ligne de temps (source ou panneau Médias).
  function dropAt(event, current) {
    // L'inspection peut s'achever pendant le glisser : relire la durée avant aimantation et calage.
    if (!current.piece) current.duration = mediaDropDuration(montage.recipe, current, inspections.current.peek(current.path));
    const box = timelineWaveRef.current?.getBoundingClientRect();
    if (!box || event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) return null;
    const scroller = timelineWaveRef.current.querySelector('.aw-wave');
    const extent = timelineExtent(montageDuration);
    const pixelsPerSecond = (box.width * Math.max(1, timelineView.zoom)) / extent;
    const laneIndex = laneAt(lanes, event.clientY - box.top, sizes.trackScroll);
    if (laneIndex < 0) return null;
    const pointed = Math.max(0, ((scroller?.scrollLeft ?? 0) + event.clientX - box.left) / pixelsPerSecond - current.grab);
    // Maj : même aimant que le déplacement d'un bloc posé (repères, plage I/O, aiguille, bords des blocs).
    const rate = montage.recipe?.timelineRate || TIMELINE_RATE;
    const frameOf = (seconds) => (seconds === null ? null : Math.round(seconds * rate));
    const snap = snapSettings({
      shiftKey: event.shiftKey, recipe: montage.recipe, cursor: frameOf(montageTransport.time),
      markIn: frameOf(timelineMarkIn), markOut: frameOf(timelineMarkOut), ppf: pixelsPerSecond / rate,
    });
    const snapped = snapDrop({ atSeconds: pointed, durationSeconds: current.duration, rate, snap });
    // Ctrl, ou Cmd sous macOS (où Ctrl + clic est un clic droit).
    const overwrite = event.ctrlKey || event.metaKey;
    const { at, covered } = dropPreview({ recipe: montage.recipe, laneIndex, at: snapped.at, duration: current.duration, overwrite });
    const snapAt = at === snapped.at ? snapped.snapAt : null;
    return { laneIndex, at, requestedAt: snapped.at, snapAt, covered, duration: current.duration, overwrite, label: `${current.name} · ${clock(at)}${overwrite ? ` · ${t('workshop:drop.overwrite')}` : ''}` };
  }

  /** Pose un son de la source ou du panneau Médias : inspection de la source, borne, puis les gestes de `build`. */
  async function placeSource(current, build, after, label, noticeMark = notices.mark()) {
    if (montage.status !== 'ready' || !montage.recipe || gestureLock.current || working) return;
    // Le verrou est pris avant l'inspection : un second dépôt ne calcule pas le même identifiant de source.
    gestureLock.current = true;
    setWorking('gesture');
    const recipe = montage.recipe;
    let handed = false;
    const started = performance.now();
    try {
      const { existing, id } = recipeSourceFor(recipe, current.path);
      const source = existing ?? await inspections.current.take(id, current.path);
      const inspected = performance.now();
      const wanted = current.piece ?? { sourceIn: 0, sourceOut: source.length };
      // La plage vient de la durée affichée ; l'inspection (décodage exact) fait foi : jamais au-delà de la source.
      const piece = clampPieceToSource(wanted, source);
      handed = true;
      await runGestures(build({ recipe, source, piece }), after, true, label, noticeMark);
      const done = performance.now();
      logger.debug(`workshop:place ${Math.round(done - started)} ms (source ${Math.round(inspected - started)} ms${existing ? ', already in montage' : ''}, gestures ${Math.round(done - inspected)} ms)`);
    } catch (error) {
      if (mounted.current) setFieldFailure(workshopErrorNotice(error));
    } finally {
      if (!handed) releaseGestureLock();
    }
  }

  async function performDrop(current, plan) {
    if (!plan) return;
    await placeSource(
      current,
      ({ recipe, source, piece }) => dropGestures({ recipe, laneIndex: plan.laneIndex, source, piece, atSeconds: plan.requestedAt, overwrite: plan.overwrite }),
      () => setTarget(plan.laneIndex),
      t('workshop:hist.drop', { name: current.name }),
    );
  }

  function tellFrozen() {
    if (frozenTold.current) return;
    frozenTold.current = true;
    notify(t('workshop:message.frozen'), 'warning');
  }

  /** Poser E / W / D : la plage de la source sur la piste cible, au point d'entrée ou à l'aiguille du montage. */
  async function pose(kind) {
    if (montage.status !== 'ready' || busy) return;
    const noticeMark = notices.mark();
    if (!sourceItem) { notify(t('workshop:message.noSource'), 'warning'); return; }
    const piece = sourcePiece(range);
    if (!piece) { notify(t('workshop:message.noPiece'), 'warning'); return; }
    const atSeconds = timelineMarkIn ?? montageTransport.time;
    if (poseOnFrozenTrack(montage.recipe, targetIndex, kind)) tellFrozen();
    let placed = null;
    await placeSource(
      { path: sourcePath, piece },
      ({ recipe, source, piece: bounded }) => {
        placed = nextBlockId(recipe);
        const gesture = poseGesture({ kind, recipe, laneIndex: targetIndex, source, piece: bounded, at: atSeconds * TIMELINE_RATE, blockId: placed });
        return gesture ? [gesture] : [];
      },
      () => editing.select([placed]),
      poseLabel(kind, { name: sourceStem(sourceName), track: targetIndex + 1 }),
      noticeMark,
    );
  }

  function startDrag(event, payload) {
    if (montage.status !== 'ready' || working) return;
    // L'inspection part dès le début du glisser : le geste en recouvre tout ou partie.
    if (montage.recipe && !recipeSourceFor(montage.recipe, payload.path).existing) inspections.current.prefetch(payload.path);
    const current = { ...payload, grab: payload.grab ?? 0, x: event.clientX, y: event.clientY, plan: null };
    setDrag(current);
    const move = (moveEvent) => {
      current.x = moveEvent.clientX;
      current.y = moveEvent.clientY;
      current.plan = dropAt(moveEvent, current);
      setDrag({ ...current });
    };
    const cancel = (keyEvent) => { if (keyEvent.key === 'Escape') { keyEvent.stopPropagation(); finish(null); } };
    const modifiers = (keyEvent) => {
      if (!['Control', 'Meta', 'Shift'].includes(keyEvent.key)) return;
      move({ clientX: current.x, clientY: current.y, ctrlKey: keyEvent.ctrlKey, metaKey: keyEvent.metaKey, shiftKey: keyEvent.shiftKey });
    };
    const up = (upEvent) => finish(dropAt(upEvent, current));
    function finish(plan) {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('keydown', modifiers);
      window.removeEventListener('keyup', modifiers);
      setDrag(null);
      if (plan) void performDrop(current, plan);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('keydown', modifiers);
    window.addEventListener('keyup', modifiers);
  }

  /** Appui sur la forme d'onde de la source : au-delà de 5 px, on attrape « ce qui partira ». */
  function pressSourceWave(event, at) {
    const piece = sourcePiece(range);
    if (!piece || montage.status !== 'ready') return false;
    const start = { x: event.clientX, y: event.clientY };
    const payload = { path: sourcePath, name: sourceStem(sourceName), piece, duration: framesToSeconds(piece.frames) };
    let dragged = false;
    const move = (moveEvent) => {
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < DRAG_THRESHOLD) return;
      dragged = true;
      stop();
      startDrag(moveEvent, payload);
    };
    const up = () => { stop(); if (!dragged) transport.seek(at.time); };
    const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return true;
  }

  function pressMediaRow(event, source) {
    startDrag(event, { path: source.path, name: sourceStem(source.name), piece: null, durationSecs: source.durationSecs,
      duration: mediaDropDuration(montage.recipe, source, inspections.current.peek(source.path)) });
  }

  function startSourceResize(event) {
    dragHeight(event, sizes.sourceHeight, sizes.setSourceHeight, sizes.saveSizes);
  }

  // ---- Associer à… : le champ que l'atelier remplace est interdit ; l'association est une étape d'arbre.
  function openAssoc(item, point, mode = 'associate') {
    const replaced = field ? { file: field.file, kind: field.origin?.kind, name: field.origin?.name, stageId: field.origin?.stageId } : null;
    setAssoc({
      mode, x: point.x, y: point.y, name: item.stem ?? sourceStem(item.name), path: item.path, usages: item.usages ?? [],
      targets: readAudioFieldTargets?.({ mediaPath: item.path, replaced }) ?? [],
    });
  }

  async function pickAssoc(target) {
    const { path, name } = assoc;
    setAssoc(null);
    const { ok, error } = await attemptAssociation(assignAudioToField, target, path);
    if (error) logger.warn(`workshop:associate failed: ${presentWorkshopError(error)}`);
    if (!ok) { if (mounted.current) setFieldFailure(workshopErrorNotice(error, t('workshop:assoc.failed'))); return; }
    // Comme un choix dans le champ : l'ancien son reste visible en médiathèque (« Non utilisés »).
    if (target.current) onMediaCreated?.(target.current);
    if (mounted.current) notify(associateNotice(t, target, name), 'success');
  }

  // ---- Rouvrir le montage : grisé depuis un champ (infobulle de §14.5), actif depuis la médiathèque.
  function reopenStateOf(path) {
    const usageLabel = library.items.find((candidate) => pathKey(candidate.path) === pathKey(path))?.usages?.[0]?.label ?? '';
    const hasRecipe = !!path && Object.keys(recipes).some((key) => pathKey(key) === pathKey(path));
    return reopenState({ t, hasRecipe, fromField: !!field, usageLabel });
  }

  async function reopenMontage(path, name, confirmed = false) {
    if (field || busy || gestureLock.current || montage.status !== 'ready') return;
    const recipe = findFieldRecipe(recipes, path);
    if (!recipe) return;
    if (!confirmed && (montage.modified || montage.recipe?.tracks.some((track) => track.blocks.length > 0))) {
      setReopenAsk({ path, name });
      return;
    }
    gestureLock.current = true;
    setFieldFailure(null);
    setWorking('gesture');
    try {
      await montage.reopen(recipe, t('workshop:hist.reopen'));
      if (mounted.current) {
        setTimelineMarkIn(null);
        setTimelineMarkOut(null);
        setActiveZone('timeline');
        announce(t('workshop:message.reopenedFromLibrary', { name }));
      }
    } catch (error) {
      logger.warn(`workshop:reopenFromLibrary failed: ${presentWorkshopError(error)}`);
      if (mounted.current) setFieldFailure({ text: reopenFallbackMessage(error?.reason), severity: 'warning' });
    } finally {
      releaseGestureLock();
    }
  }

  function gotoNextGap() {
    if (!gaps.length) return;
    const next = gaps.find((gap) => gap.start > montageTransport.time + 1e-3) ?? gaps[0];
    setActiveZone('timeline');
    montageTransport.seek(next.start);
    setTimelineMarkIn(next.start);
    setTimelineMarkOut(next.stop);
  }

  // `mode` : 'here' (ce champ seulement) ou 'all' (« Mettre à jour les N endroits » : une seule étape d'arbre).
  async function validate(mode = 'here') {
    if (!field || gestureLock.current || working || workshopBusyForbids({ extractBusy: extract.busy }) || montage.status !== 'ready' || !montage.recipe) return;
    if (!workspaceDir) { setFieldFailure(t('workshop:error.validate.workspace')); return; }
    montageTransport.pause();
    setFieldFailure(null);
    gestureLock.current = true;
    setWorking('validate');
    let partial = null;
    try {
      const published = await publishFieldRecipe({
        invoke,
        runWithOutput: withProjectMediaOutput,
        outputContext: mediaStorage ?? { root: workspaceDir, ephemeral: true },
        // Le champ reçoit le son produit, puis sa recette (hors historique) ; l'ancien son reste en médiathèque.
        // Une affectation refusée (graphe : statut rendu sans exception) lève et déclenche le roll_back.
        assign: mode === 'all'
          ? assignEverywhere({
            from: field.file, replaceEverywhere: (...args) => field.check?.() === false ? 0 : replaceAudioEverywhere?.(...args),
            addRecipe: addAudioRecipe, onMediaCreated,
            onPartial: (info) => { partial = info; },
          })
          : async ({ output, recipe }) => {
            ensureFieldAssigned(await field.onPick(output));
            addAudioRecipe?.(output, recipe);
            onMediaCreated?.(output);
            if (field.file) onMediaCreated?.(field.file);
          },
        newRequestId: () => crypto.randomUUID(),
        recipe: montage.recipe,
        sources: montage.sources,
        previousField: field.file,
        sharedField: mode === 'all' ? false : (isAudioShared?.(field.file) ?? false),
        outputStem: sourceStem(basename(field.file)),
        project: workshopProjectKey({ savePath, workspaceDir }),
      });
      // Aucune sauvegarde forcée : la publication est confirmée au prochain enregistrement réussi du projet.
      holdPublication(published);
      logger.info(`workshop:validated pending=${published.publicationId ? 'yes' : 'no'} saved=${savePath ? 'yes' : 'never'}`);
      transport.pause();
      // Mise à jour incomplète : ce qui est fait reste fait (annulable), l'atelier reste ouvert pour le dire.
      if (partial) {
        if (mounted.current) setFieldFailure({ text: t('workshop:foot.all.partial', { done: partial.updated, total: partial.total }), severity: 'warning' });
        return;
      }
      if (mounted.current) onClose([]);
    } catch (error) {
      if (!mounted.current) return;
      if (error?.code === FIELD_ASSIGN_REFUSED_CODE) {
        setFieldFailure(error.held ? t('workshop:error.assign.held') : t('workshop:error.assign.refused'));
      } else {
        setFieldFailure(workshopErrorNotice(error, t('workshop:error.validate.failed', { reason: presentWorkshopError(error) })));
      }
    } finally {
      releaseGestureLock();
    }
  }

  useWorkshopShortcuts({
    suspended: ask || askMontage || discardAsk || !!reopenAsk || !!editing.menu || inputs.open,
    actions: {
      playPause: zone.transport.playPause,
      markIn: () => { zone.setMarkIn(zone.transport.time); settleNotice(); },
      markOut: () => { zone.setMarkOut(zone.transport.time); settleNotice(); },
      clearIn: () => { zone.setMarkIn(null); settleNotice(); },
      clearOut: () => { zone.setMarkOut(null); settleNotice(); },
      goToIn: () => { if (zone.markIn !== null) zone.transport.seek(zone.markIn); },
      goToOut: () => { if (zone.markOut !== null) zone.transport.seek(zone.markOut); },
      goStart: () => zone.transport.seek(0),
      goEnd: () => zone.transport.seek(zone.duration),
      nudgeBack: () => zone.transport.nudge(-NUDGE_SECONDS),
      nudgeForward: () => zone.transport.nudge(NUDGE_SECONDS),
      nudgeBackFar: () => seekBy(-SEEK_FAR_SECONDS),
      nudgeForwardFar: () => seekBy(SEEK_FAR_SECONDS),
      placeEnd: () => void pose('E'),
      placeInsert: () => void pose('W'),
      placeOverwrite: () => void pose('D'),
      split: editing.actions.split,
      deleteBlock: editing.actions.remove,
      cutBlock: editing.actions.cut,
      copyBlock: () => void editing.actions.copy(),
      pasteBlock: editing.actions.paste,
      marker: editing.actions.marker,
      markerPrev: editing.actions.markerPrev,
      markerNext: editing.actions.markerNext,
      zoomRange: zone === timelineZone ? editing.actions.zoomRange : () => zone.setView({ zoom: ZOOM_MIN, anchor: null }),
      undo: editing.actions.undo,
      redo: editing.actions.redo,
      shuttleBack: () => zone.transport.shuttleKey('reverse'),
      shuttleStop: () => zone.transport.shuttleKey('stop'),
      shuttleForward: () => zone.transport.shuttleKey('forward'),
      zoomIn: () => zoomBy(ZOOM_STEP),
      zoomOut: () => zoomBy(1 / ZOOM_STEP),
      // Échap annule d'abord un geste en cours, puis la sélection ; ensuite seulement il ferme l'atelier.
      close: () => { if (!editing.cancel()) void handleClose(); },
    },
  });

  const banner = montage.fallbackReason ? reopenFallbackMessage(montage.fallbackReason) : null;
  const contextName = contextRequest ? (contextRequest.storyNames?.[0] || translateMedia('media:story.unnamed')) : null;
  const subName = field ? field.origin?.name ?? '' : contextName;
  const subText = field
    ? (field.origin?.kind === 'recit' ? t('workshop:head.from.recit', { name: subName })
      : field.origin?.kind === 'selection' ? t('workshop:head.from.selection', { name: subName })
        : t('workshop:head.from.other', { name: subName }))
    : contextName !== null ? t('workshop:source.context', { name: contextName }) : t('workshop:head.from.library');
  const shared = field ? (isAudioShared?.(field.file) ?? false) : false;
  // Endroits du son partagé : calculés par le parcours même de « remplacer partout » (arbre ou liaisons du graphe),
  // donc le N affiché est le nombre remplacé. Le pied à deux boutons n'existe qu'à partir de deux endroits connus.
  const foot = sharedFoot({ t, shared, places: shared ? (readAudioPlaces?.(field.file)?.places ?? []) : [] });
  const canValidate = montage.status === 'ready' && !busy && !workshopBusyForbids({ extractBusy: extract.busy })
    && montageLength > 0 && (field || lanes.some((lane) => lane.blocks.length > 0));

  return (
    <div className="aw-ov" data-modal-surface data-notifications-uncovered={notices.covered ? undefined : true}>
      <div className={`atelier audio-workshop${drag ? ' is-dragging' : ''}`} style={{ width, height, '--aw-media-width': media + 'px' }} role="dialog" aria-modal="true" aria-labelledby="aw-title" onClick={(event) => event.stopPropagation()}>
        {['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw'].map(edge => (
          <div key={edge} aria-hidden="true" className={`aw-edge aw-edge-${edge}`}
            style={{ cursor: edge + '-resize' }} onPointerDown={event => sizes.resizeWindow(event, edge)} />
        ))}
        <header className="at-head">
          <h2 id="aw-title">{t('workshop:window.title')}</h2>
          <HeadSub text={subText} name={field ? subName : null} />
          {inputs.waiting ? (
            <Tooltip text={t('workshop:media.voice.pending')} placement="below">
              <span className="aw-waiting" role="status" aria-label={t('workshop:media.voice.pending')}><Loader2 className="aw-spin" aria-hidden="true" /></span>
            </Tooltip>
          ) : null}
          <Tooltip text={t('workshop:head.close')} placement="below">
            <button type="button" className="aw-btn aw-btn-icon" aria-label={t('workshop:head.close')} disabled={closing || busy} onClick={handleClose}>
              <IconClose width={16} height={16} />
            </button>
          </Tooltip>
        </header>
        <div className={`at-body dock-${dock}`}>
          <div className="at-col">
            <SourcePanel
              name={sourceName}
              path={sourcePath ?? ''}
              duration={duration}
              peaks={peaks}
              peaksError={peaksError}
              view={view}
              onViewChange={setView}
              markIn={markIn}
              markOut={markOut}
              range={range}
              transport={transport}
              extract={{ status: extract.sourceStatus, busy: extract.busy }}
              empty={!sourceItem}
              active={activeZone === 'source'}
              onActivate={() => setActiveZone('source')}
              onMarkIn={() => { setMarkIn(transport.time); settleNotice(); }}
              onMarkOut={() => { setMarkOut(transport.time); settleNotice(); }}
              onGoStart={() => transport.seek(0)}
              onAskExtract={askExtract}
              targetIndex={targetIndex}
              onPressWave={pressSourceWave}
              dragNeedle={editing.dragNeedle}
              hasRecipe={!!sourcePath && Object.keys(recipes).some((key) => pathKey(key) === pathKey(sourcePath))}
              reopenLocked={!!field}
              reopenTip={reopenStateOf(sourcePath).tip}
              onReopen={() => void reopenMontage(sourcePath, sourceName)}
              height={sizes.sourceHeight}
              onResizeStart={startSourceResize}
              onPoseMenu={(anchor) => editing.openMenu(poseMenu({ t, keys, trackName: t('workshop:timeline.track.name', { n: targetIndex + 1 }) }), 0, 0, null, anchor)}
            />
            <TimelinePanel
              title={field ? originTitle(field.origin) : t('workshop:timeline.newSound')}
              duration={montageDuration}
              extent={timelineExtent(montageDuration)}
              lanes={editing.lanes}
              trackScroll={sizes.trackScroll}
              onTrackScroll={sizes.setTrackScroll}
              onTrackResize={sizes.setTrackHeight}
              onTrackResizeEnd={sizes.saveSizes}
              peaksBySource={montage.peaksBySource}
              selection={editing.selection}
              selGap={editing.selGap}
              overlay={editing.overlay}
              canvas={editing.canvas}
              gaps={gaps}
              markers={markers}
              status={montage.status}
              view={timelineView}
              onViewChange={setTimelineView}
              onFit={editing.actions.fitAll}
              markIn={timelineMarkIn}
              markOut={timelineMarkOut}
              range={timelineRange}
              transport={montageTransport}
              busy={busy}
              active={activeZone === 'timeline'}
              onActivate={() => setActiveZone('timeline')}
              onMarkIn={() => { setTimelineMarkIn(montageTransport.time); settleNotice(); }}
              onMarkOut={() => { setTimelineMarkOut(montageTransport.time); settleNotice(); }}
              onGoStart={() => montageTransport.seek(0)}
              onCut={() => runRangeGesture('cut')}
              onKeep={() => runRangeGesture('keep')}
              onSplit={editing.actions.toggleCutter}
              cutter={editing.cutter}
              onExtract={() => setAskMontage(true)}
              extractBusy={extract.busy}
              onFade={editing.actions.fade}
              onCrossfade={editing.actions.crossfade}
              canFade={editing.canFade}
              canCrossfade={editing.canCrossfade}
              onTrackGain={(lane, db) => void runGestures([trackGainGesture(lane.id, db)], null, false, t('workshop:hist.trackGain', { track: lane.n }))}
              onMarker={editing.actions.marker}
              onAddTrack={() => void runGestures(
                [{ kind: 'addTrack', id: nextTrackId(montage.recipe) }],
                // La piste ajoutée est la dernière : défiler jusqu'en bas (borné par la zone, comme la maquette).
                () => sizes.setTrackScroll(TRACK_SCROLL_END),
                false,
                t('workshop:hist.addTrack'),
              )}
              onRemoveTrack={(lane) => {
                const removed = lanes.findIndex((candidate) => candidate.id === lane.id);
                void runGestures([{ kind: 'removeTrack', id: lane.id }], () => setTarget((current) => targetAfterRemoval(current, removed)), false, t('workshop:hist.removeTrack'));
              }}
              onToggleFollow={(lane) => void runGestures([{ kind: 'setFollowTime', id: lane.id, followTime: !lane.followTime }], null, false, t('workshop:hist.follow'))}
              onGotoGap={gotoNextGap}
              onTarget={setTarget}
              targetIndex={targetIndex}
              drop={drag?.plan ?? null}
              dragging={!!drag}
              waveRef={timelineWaveRef}
              banner={banner}
            />
          </div>
          {dock === 'right' && panelOpen && mediaMax > MEDIA_MIN && (
            <div className="aw-media-resize" role="separator" aria-orientation="vertical" tabIndex={0}
              aria-label={t('workshop:media.resize')} title={t('workshop:media.resize')}
              aria-valuemin={MEDIA_MIN} aria-valuemax={mediaMax} aria-valuenow={media}
              onPointerDown={sizes.resizeMedia} onKeyDown={sizes.mediaKey} />
          )}
          <WorkshopMediaPanel
            items={library.items}
            mediaTags={library.mediaTags}
            recipes={recipes}
            revealPath={revealPath}
            sourcePath={sourcePath}
            onOpen={openInSource}
            onPressRow={pressMediaRow}
            inputs={inputs}
            onUsage={(item, point) => openAssoc(item, point, (item.usages?.length && item.projectUsedCount) || item.exists === false ? 'usage' : 'associate')}
            onRowMenu={(event, row, asSource) => editing.openMenu(
              mediaRowMenu({
                t, reopen: reopenStateOf(row.path), onOpen: () => openInSource(asSource), onReopen: () => void reopenMontage(row.path, asSource.name),
                onAssociate: () => openAssoc(row, { x: event.clientX, y: event.clientY }),
              }),
              event.clientX, event.clientY,
            )}
            dock={dock}
            onDock={() => setDock((current) => (current === 'right' ? 'bottom' : 'right'))}
            open={panelOpen}
            onToggle={() => setPanelOpen((current) => !current)}
          />
        </div>
        <footer className="produce">
          <div className="acts">
            {field ? null : (
              <Tooltip text={t('workshop:foot.saveNew')} placement="above">
                <input
                  className="nmin" value={newName} placeholder={t('workshop:foot.name.placeholder')} spellCheck={false}
                  onChange={(event) => setNewName(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void saveAsNew(); } }}
                />
              </Tooltip>
            )}
            <Tooltip text={t('workshop:foot.close.tip')} placement="above">
              <button type="button" className="aw-btn" onClick={handleClose} disabled={closing || busy}>{t('workshop:window.close')}</button>
            </Tooltip>
            {field && foot.shared ? (
              <>
                <Tooltip text={t('workshop:foot.here.tip')} placement="above">
                  <button type="button" className="aw-btn" onClick={() => validate('here')} disabled={!canValidate}>
                    {working === 'validate' ? t('workshop:field.validate.progress') : t('workshop:foot.here')}
                  </button>
                </Tooltip>
                <Tooltip wrap text={foot.allTip} placement="above">
                  <button type="button" className="aw-btn aw-btn-violet" onClick={() => validate('all')} disabled={!canValidate}>
                    {working === 'validate' ? t('workshop:field.validate.progress') : foot.allLabel}
                  </button>
                </Tooltip>
              </>
            ) : field ? (
              <button type="button" className="aw-btn aw-btn-violet" onClick={() => validate('here')} disabled={!canValidate}>
                {working === 'validate' ? t('workshop:field.validate.progress') : t('workshop:field.validate')}
              </button>
            ) : (
              <button type="button" className="aw-btn aw-btn-violet" onClick={saveAsNew} disabled={!canValidate}>
                {working === 'validate' ? t('workshop:field.validate.progress') : t('workshop:foot.saveNew')}
              </button>
            )}
          </div>
        </footer>
        {assoc ? <AssociatePopover view={assoc} onPick={pickAssoc} onAssociate={() => openAssoc({ stem: assoc.name, path: assoc.path, usages: assoc.usages }, assoc)} onClose={() => setAssoc(null)} /> : null}
        {editing.menu ? <WorkshopMenu menu={editing.menu} onPick={editing.runMenuAction} onClose={editing.closeMenu} /> : null}
        {drag ? <div className="drag-chip" style={{ left: drag.x + 12, top: drag.y + 10 }}>{drag.name}</div> : null}
        {askMontage ? (
          <ExtractNameDialog
            sentence={montageSentence}
            defaultName={t('workshop:extract.defaultName', { name: montageStem })}
            onCancel={() => setAskMontage(false)}
            onConfirm={createMontageExtract}
          />
        ) : null}
        {ask ? (
          <ExtractNameDialog
            sentence={extractSentence}
            defaultName={t('workshop:extract.defaultName', { name: sourceStem(sourceName) })}
            onCancel={() => setAsk(false)}
            onConfirm={createExtract}
          />
        ) : null}
        {inputs.modal}
        {notices.toasts}
        {reopenAsk ? (
          <ContentDialog label={t('workshop:reopen.confirm.title')} onClose={() => setReopenAsk(null)}>
            <div className="dialog-header"><h2>{t('workshop:reopen.confirm.title')}</h2></div>
            <div className="dialog-message">{t('workshop:reopen.confirm.body')}</div>
            <div className="dialog-actions">
              <Button autoFocus onClick={() => setReopenAsk(null)}>{t('common:dialog.cancel.label')}</Button>
              <Button variant="primary" onClick={() => {
                const { path, name } = reopenAsk;
                setReopenAsk(null);
                void reopenMontage(path, name, true);
              }}>{t('workshop:reopen.confirm.accept')}</Button>
            </div>
          </ContentDialog>
        ) : null}
        {discardAsk ? (
          <DiscardDialog
            onContinue={() => answerDiscard(false)}
            onDiscard={() => {
              setReopenAsk(null);
              if (!answerDiscard(true)) void finishClose();
            }}
          />
        ) : null}
      </div>
    </div>
  );
}
