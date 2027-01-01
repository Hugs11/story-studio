import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy, arrayMove } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { copyAggregatePack, moveAggregatePack, refreshAggregateMetadata, aggregateSteps, canVisitAggregateStep, createAggregateGenerationRequest } from './aggregateLanding.js';
import { confirmSavedPublications } from '../AudioWorkshop/pendingPublications.js';
import { workshopProjectKey } from '../AudioWorkshop/workshopProject.js';
import { nativeGenerationLock } from '../../store/nativeGenerationLock.js';
import { readReopenableImageEdit } from '../../store/imageEditMetadata.js';
import { catalogueAssemblyApi } from '../../store/catalogue/catalogueAssemblyApi.js';
import { assemblyPacks } from '../../store/catalogue/assemblySelection.js';
import { AssemblyExcludedList } from '../Catalogue/assembly/AssemblyExcludedList.jsx';
import { translateHome as t } from '../../i18n/homePresentation.js';
import { useHomeTranslation } from '../../i18n/useHomeTranslation.js';
import { useMessageLanguage } from '../../i18n/useMessageLanguage.js';
import {presentUserMessage, presentStoredError } from '../../i18n/userMessage.js';
import { TechnicalDetail } from '../common/UserMessage.jsx';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { openOrNotify } from '../../utils/openOrNotify.js';
import { openFailureText } from '../common/OpenFailureNotice.jsx';
import { translateCommon } from '../../i18n/commonPresentation.js';
import {
  FunnelDoneState,
  FunnelDropZone,
  FunnelFooter,
  FunnelGenerationState,
  FunnelSectionHeader,
  FunnelShell,
  FunnelStepper,
  FunnelToolButton,
} from '../funnels';
import {
  Crop,
  FolderOpen,
  House,
  Image,
  Mic,
  MoveDown,
  MoveUp,
  Package,
  Pause,
  Play,
  AudioLines,
  Sparkles,
  Speech,
  Trash2,
  Upload,
} from '../icons/LucideLocal';
import { convertFolderPackToZip, readPathKinds } from '../../utils/packFolder';
import { pickAudio, pickFolder, pickImage, pickMultipleZip, getLastExportDir, saveLastExportDir } from '../../hooks/useFileDialog';
import { copyMediaToWorkspace, projectToRustExport } from '../../store/projectIO';
import { buildAggregateProject, defaultMetadataForPacks } from './aggregateProject.js';
import { sanitizeImportedName } from '../../store/importedNames.js';
import { preferredPackTitle } from '../../store/importedPackMetadata.js';
import { titleRecordingName } from '../RecordModal/recordingNames.js';
import { ProjectContext, useProjectContext } from '../../store/ProjectContext';
import { isTtsAvailable, titleVoiceText } from '../../store/xttsSettings';
import { parseConventionName, generateConventionName } from '../../utils/packConvention';
import { generateUuid } from '../../utils/uuid';
import { basename, basenameNoExt, pathKey } from '../../utils/fileUtils';
import { logger } from '../../utils/logger';
import { useLocalFile } from '../../hooks/useLocalFile';
import { USAGE_AGGREGATE } from '../../audio/transportRouting.js';
import { useRoutedAudioPreview } from '../../audio/useRoutedAudioPreview.js';
import './AggregatePacksFunnel.css';

const AudioWorkshop = lazy(() => import('../AudioWorkshop/AudioWorkshop')
  .then((module) => ({ default: module.AudioWorkshop })));
const ImageEditorModal = lazy(() => import('../ImageEditorModal/ImageEditorModal')
  .then((module) => ({ default: module.ImageEditorModal })));
const TextImagePromptModal = lazy(() => import('../TextImageGenerator/TextImagePromptModal')
  .then((module) => ({ default: module.TextImagePromptModal })));
const RecordModal = lazy(() => import('../RecordModal/RecordModal')
  .then((module) => ({ default: module.RecordModal })));
const GenerateVoiceModal = lazy(() => import('../GenerateVoiceModal/GenerateVoiceModal')
  .then((module) => ({ default: module.GenerateVoiceModal })));
const PackNameModal = lazy(() => import('../layout/PackNameModal')
  .then((module) => ({ default: module.PackNameModal })));

function SortablePackRow({ pack, children }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: pack.id });
  const { t } = useHomeTranslation();
  return <div ref={setNodeRef} className={`aggregate-pack-row${isDragging ? ' is-dragging' : ''}`}
    style={{ transform: CSS.Transform.toString(transform), transition }}>
    <button type="button" ref={setActivatorNodeRef} className="aggregate-pack-handle" {...attributes} {...listeners}
      aria-label={t('home:aggregate.packs.reorder', { name: pack.name })}><span aria-hidden="true">⋮⋮</span></button>
    {children}
  </div>;
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return t('home:aggregate.size.megabytes', { size: mb.toFixed(mb >= 10 ? 0 : 1) });
  return t('home:aggregate.size.kilobytes', { size: Math.max(1, Math.round(bytes / 1024)) });
}

function getSquareOne(data) {
  return (data?.stageNodes || []).find((node) => node?.squareOne === true) ?? null;
}

function getPackStoryCount(data) {
  const stages = Array.isArray(data?.stageNodes) ? data.stageNodes : [];
  return Math.max(0, stages.filter((stage) => !stage?.squareOne).length);
}

export function AggregatePacksFunnel({ onClose, preparation = null, onReleasePreparation, onLand, onLanded }) {
  const { t } = useHomeTranslation();
  useMessageLanguage();
  const { xttsSettings, onUpdateXttsSettings } = useProjectContext();
  const [step, setStep] = useState(0);
  const [packs, setPacks] = useState(() => preparation ? assemblyPacks(preparation) : []);
  const steps = aggregateSteps();
  const stepKey = steps[step].key;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const packName = ({ active }) => packs.find(pack => pack.id === active.id)?.name;
  const announcements = {
    onDragStart: event => t('home:aggregate.packs.pickedUp', { name: packName(event) }),
    onDragOver: () => undefined,
    onDragEnd: event => t('home:aggregate.packs.dropped', { name: packName(event) }),
    onDragCancel: event => t('home:aggregate.packs.cancelled', { name: packName(event) }),
  };
  const ageEdited = useRef(false);
  const busyRef = useRef(false);
  const cancelledRef = useRef(false);
  const mountedRef = useRef(true);
  const [loadingPacks, setLoadingPacks] = useState(false);
  const [rootAudio, setRootAudio] = useState('');
  const [rootImage, setRootImage] = useState('');
  // L'identité du pack est tirée une fois, à l'ouverture de l'assistant : les
  // générations successives livrent la même identité de pack.
  const [metadata, setMetadata] = useState(() => ({ ...defaultMetadataForPacks([], generateUuid()), minAge: preparation?.suggestedAgeMin == null ? '' : String(preparation.suggestedAgeMin) }));
  const [outputDir, setOutputDir] = useState(() => getLastExportDir() || '');
  const [phase, setPhase] = useState('collect'); // collect | landing | generating | done
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState('');
  const [openFolderFailure, setOpenFolderFailure] = useState(null);
  const [technicalDetail, setTechnicalDetail] = useState('');
  const errorRef = useRef(error);
  errorRef.current = error;
  const [result, setResult] = useState(null);
  const [audioWorkshopOpen, setAudioWorkshopOpen] = useState(false);
  const [imageEditor, setImageEditor] = useState(null);
  const [textImageOpen, setTextImageOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [recordOpen, setRecordOpen] = useState(false);
  const { playing: audioPlaying, toggle: toggleAudioPreview, release: releaseAudioPreview, error: audioPreviewError } = useRoutedAudioPreview(USAGE_AGGREGATE, rootAudio);
  const sessionDirRef = useRef('');
  const workshopRecipes = useRef({});
  const workshopMedia = useRef(new Set());
  const imageUrl = useLocalFile(rootImage);

  async function cleanupAssistantSession() {
    await releaseAudioPreview();
    const sessionDir = sessionDirRef.current;
    if (!sessionDir) return;
    sessionDirRef.current = '';
    await invoke('cleanup_session_workspace', { path: sessionDir }).catch(() => {});
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // A native reader may outlive the surface that launched it.
      if (!busyRef.current) void cleanupAssistantSession();
      void releaseAudioPreview();
    };
  }, []);

  // Échec d'écoute (fichier illisible, sortie absente) : message du code Rust dans la zone d'erreur
  // du parcours, effacé au clic suivant s'il est encore celui affiché.
  const audioPreviewErrorShownRef = useRef(null);
  useEffect(() => {
    if (!audioPreviewError) {
      const shown = audioPreviewErrorShownRef.current;
      audioPreviewErrorShownRef.current = null;
      if (shown && errorRef.current === shown) {
        setError('');
        setTechnicalDetail('');
      }
      return;
    }
    logger.warn('aggregate:audio-preview-failed', rootAudio, audioPreviewError);
    const shown = { userMessage: audioPreviewError, codedOnly: true };
    audioPreviewErrorShownRef.current = shown;
    setError(shown);
    setTechnicalDetail(presentUserMessage(audioPreviewError).technicalDetail);
  }, [audioPreviewError]);

  useEffect(() => {
    setMetadata(current => refreshAggregateMetadata(current, packs, ageEdited.current));
  }, [packs]);

  async function ensureSessionDir() {
    if (sessionDirRef.current) return sessionDirRef.current;
    const dir = await invoke('create_session_workspace');
    sessionDirRef.current = dir;
    return dir;
  }

  async function copyToSession(path, projectName = metadata.title || 'agregation') {
    if (!path) return path;
    const dir = await ensureSessionDir();
    return copyMediaToWorkspace(path, dir, undefined, projectName);
  }

  async function addPackPaths(paths) {
    // Un dossier de pack vaut une archive : converti par le lecteur unique du moteur,
    // puis traité comme un .zip. Le type réel vient du moteur, pas de l'extension.
    // Le verrou des étapes est posé avant la première attente : la lecture des
    // types interroge déjà le moteur, et peut traîner sur un support lent.
    if (!paths?.length) return;
    setLoadingPacks(true);
    try {
      const kinds = await readPathKinds(paths);
      const isFolder = (path) => kinds?.get(path) === 'folder';
      const candidates = paths
        .filter((path) => isFolder(path) || (/\.(zip|7z)$/i.test(path) && kinds?.get(path) !== 'folder'))
        .filter((path) => !packs.some((pack) => (pack.sourcePath ?? pack.path) === path));
      if (candidates.length === 0) return;
      setError('');
      setTechnicalDetail('');
      const nextPacks = [];
      for (const sourcePath of candidates) {
        let path = sourcePath;
        try {
          if (isFolder(sourcePath)) path = await convertFolderPackToZip(sourcePath);
          const json = await invoke('load_pack_zip', { zipPath: path });
          const data = JSON.parse(json);
          const sq = getSquareOne(data);
          const fileName = basename(sourcePath) || sourcePath;
          const parsed = parseConventionName(fileName);
          const title = preferredPackTitle(data.title, '',
            sanitizeImportedName(parsed?.title || basenameNoExt(sourcePath), fileName));
          nextPacks.push({
            id: crypto.randomUUID(),
            path,
            ...(sourcePath !== path ? { sourcePath } : {}),
            fileName,
            name: title,
            coverImage: sq?.image || null,
            coverAudio: sq?.audio || null,
            packUuid: sq?.uuid || data.uuid || '',
            officialProvenance: data.officialProvenance ?? 'unknown',
            officialOriginUuid: data.officialOriginUuid,
            storyCount: getPackStoryCount(data),
            sizeBytes: null,
          });
        } catch (packError) {
          const presented = presentUserMessage(packError);
          setError({ userMessage: packError, codedOnly: true, prefix: { key: 'home:aggregate.packs.ignoredPrefix', params: { name: basename(sourcePath) || sourcePath } } });
          setTechnicalDetail(presented.technicalDetail);
        }
      }
      if (nextPacks.length) {
        const stamps = await invoke('media_file_stamps', { paths: nextPacks.map(pack => pack.path) }).catch(() => []);
        const sizes = new Map(stamps.map(stamp => [stamp.path, stamp.size_bytes]));
        setPacks((current) => [...current, ...nextPacks.map(pack => ({ ...pack, sizeBytes: sizes.get(pack.path) ?? null }))]);
      }
    } finally {
      setLoadingPacks(false);
    }
  }

  async function handleBrowsePacks() {
    const files = await pickMultipleZip();
    await addPackPaths(files);
  }

  async function handleBrowsePackFolders() {
    const folders = await pickFolder({ multiple: true });
    await addPackPaths(Array.isArray(folders) ? folders : folders ? [folders] : []);
  }

  async function handlePickAudio() {
    const path = await pickAudio();
    if (path) setRootAudio(path);
  }

  async function handleRecordAudio() {
    await ensureSessionDir();
    setRecordOpen(true);
  }

  async function handleGenerateVoice() {
    await ensureSessionDir();
    setVoiceOpen(true);
  }

  async function handleQueueFunnelVoice(job) {
    const sessionDir = await ensureSessionDir();
    const command = xttsSettings?.backend === 'piper' ? 'piper_generate_audio' : 'xtts_generate_audio';
    const generatedPath = await invoke(command, {
      settings: xttsSettings,
      request: {
        ...job.request,
        savePath: null,
        workspaceDir: sessionDir,
      },
    });
    if (generatedPath) setRootAudio(generatedPath);
  }

  async function handlePickImage() {
    const path = await pickImage();
    if (path) setRootImage(path);
  }

  function movePack(index, delta) {
    setPacks(current => moveAggregatePack(current, index, delta));
  }

  function removePack(id) {
    setPacks((current) => current.filter((pack) => pack.id !== id));
  }

  function canGoTo(index) {
    return canVisitAggregateStep({ index, packs, rootAudio, rootImage });
  }

  function handlePrimary() {
    if (canGoTo(step + 1)) setStep(step + 1);
  }

  function saveMetadataDraft(draft, changedField) {
    if (changedField === 'minAge' || (draft.minAge !== undefined && String(draft.minAge) !== String(metadata.minAge))) ageEdited.current = true;
    setMetadata((current) => ({ ...current, ...draft }));
  }

  async function openEditor() {
    if (busyRef.current || !onLand) return;
    busyRef.current = true;
    // eslint-disable-next-line i18next/no-literal-string -- État interne de préparation de session.
    setPhase('landing');
    setError('');
    setTechnicalDetail('');
    try {
      const landed = await onLand({ draft: { packs, rootAudio, rootImage, metadata }, preparation });
      if (landed) {
        await handleClose(true);
        onLanded?.();
        return;
      }
    } catch (landingError) {
      setError({ userMessage: landingError, codedOnly: true });
      setTechnicalDetail(presentUserMessage(landingError).technicalDetail);
    } finally {
      busyRef.current = false;
      if (!mountedRef.current) await cleanupAssistantSession();
      else setPhase('collect');
    }
  }

  async function saveMetadataAndGenerate(draft) {
    const nextMetadata = { ...metadata, ...draft };
    setMetadata(nextMetadata);
    // Le dossier de sortie est choisi ici, au moment de générer (comme le flux
    // normal), plutôt que dans une étape dédiée en amont.
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: t('home:aggregate.output.dialogTitle'),
      defaultPath: outputDir || getLastExportDir() || undefined,
    });
    if (!selected) return;
    setOutputDir(selected);
    saveLastExportDir(selected);
    await generate(createAggregateGenerationRequest({ packs, rootAudio, rootImage, metadata: nextMetadata }, selected));
  }

  async function generate(request) {
    const { packs, rootAudio, rootImage, metadata: activeMetadata } = request.draft;
    const outputFolder = request.folder;
    if (!packs.length || !rootAudio || !rootImage || !activeMetadata.title?.trim() || !outputFolder) return;
    if (busyRef.current) return;
    const generationLease = nativeGenerationLock.acquire({ owner: 'aggregate', label: activeMetadata.title });
    if (!generationLease) { setError({ key: 'home:aggregate.generation.busy', params: {} }); return; }
    busyRef.current = true;
    cancelledRef.current = false;
    setPhase('generating');
    setProgress(0.05);
    setError('');
    setTechnicalDetail('');
    let unlisten = null;
    let timer = null;
    let assemblyTask = null;
    try {
      if (preparation) assemblyTask = await catalogueAssemblyApi.retainTask(preparation.preparationId);
      const sessionDir = await ensureSessionDir();
      const preparedAudio = await copyToSession(rootAudio, activeMetadata.title || 'agregation');
      setProgress(0.12);
      const preparedImage = await copyToSession(rootImage, activeMetadata.title || 'agregation');
      setProgress(0.18);
      const preparedPacks = [];
      for (let index = 0; index < packs.length; index += 1) {
        const pack = packs[index];
        preparedPacks.push(await copyAggregatePack(pack, path => copyToSession(path, activeMetadata.title || 'agregation')));
        setProgress(0.18 + ((index + 1) / packs.length) * 0.18);
      }

      const project = buildAggregateProject({
        packs: preparedPacks,
        rootAudio: preparedAudio,
        rootImage: preparedImage,
        metadata: activeMetadata,
      });
      const projectJson = JSON.stringify(projectToRustExport(project));
      unlisten = await listen('generate-log', () => {
        setProgress((current) => Math.min(0.94, current + 0.035));
      });
      timer = window.setInterval(() => {
        setProgress((current) => Math.min(0.9, current + 0.012));
      }, 350);
      logger.info(`aggregate-funnel:generate start count=${packs.length} output='${outputFolder}' session='${sessionDir}'`);
      if (cancelledRef.current) throw { key: 'home:aggregate.generation.cancelled', params: {} };
      const generationResult = await invoke('generate_pack', { projectJson, outputFolder });
      const resultPath = typeof generationResult === 'string'
        ? generationResult
        : generationResult?.zipPath;
      const warnings = Array.isArray(generationResult?.warnings)
        ? generationResult.warnings
        : [];
      if (!resultPath) throw { key: 'home:aggregate.generation.missingPath', params: {} };
      window.clearInterval(timer);
      timer = null;
      unlisten?.();
      unlisten = null;
      setProgress(1);
      const stamps = await invoke('media_file_stamps', { paths: [resultPath] }).catch(() => []);
      const sizeBytes = stamps.find(stamp => stamp.path === resultPath)?.size_bytes ?? null;
      setResult({
        path: resultPath,
        fileName: basename(resultPath) || `${generateConventionName(activeMetadata)}.zip`,
        sizeBytes,
        packCount: packs.length,
        storyCount: packs.reduce((sum, pack) => sum + (pack.storyCount || 0), 0),
        warnings,
      });
      setPhase('done');
    } catch (generationError) {
      window.clearInterval(timer);
      unlisten?.();
      const presented = presentUserMessage(generationError);
      setError({ userMessage: generationError, codedOnly: true, prefix: { key: 'home:aggregate.generation.errorPrefix' } });
      setTechnicalDetail(presented.technicalDetail);
      setPhase('collect');
    } finally {
      try { if (assemblyTask) await catalogueAssemblyApi.finishTask(assemblyTask.leaseId); }
      finally {
        generationLease.release();
        busyRef.current = false;
        if (!mountedRef.current) await cleanupAssistantSession();
      }
    }
  }

  async function handleClose(landed = false) {
    if (busyRef.current && landed !== true) return;
    await cleanupAssistantSession();
    await onReleasePreparation?.();
    onClose?.();
  }

  const totalStories = packs.reduce((sum, pack) => sum + (pack.storyCount || 0), 0);
  const sceneCountKnown = packs.every(pack => Number.isFinite(pack.storyCount));
  const totalSize = packs.every(pack => Number.isFinite(pack.sizeBytes) && pack.sizeBytes > 0)
    ? packs.reduce((sum, pack) => sum + pack.sizeBytes, 0)
    : null;
  const ttsAvailable = isTtsAvailable(xttsSettings);
  const primaryDisabled = !canGoTo(step + 1) || loadingPacks;
  const previewProject = buildAggregateProject({ packs, rootAudio, rootImage, metadata });
  const generationPhases = [
    { label: t('home:aggregate.phase.combine'), status: progress >= 0.28 ? 'done' : 'active' },
    { label: t('home:aggregate.phase.volume'), status: progress < 0.28 ? 'todo' : progress >= 0.55 ? 'done' : 'active' },
    { label: t('home:aggregate.phase.images'), status: progress < 0.55 ? 'todo' : progress >= 0.8 ? 'done' : 'active' },
    { label: t('home:aggregate.phase.archive'), status: progress < 0.8 ? 'todo' : progress >= 1 ? 'done' : 'active' },
  ];

  return (
    <FunnelShell
      icon={<Package />}
      title={t('home:modeSelector.aggregate.label')}
      subtitle={t('home:aggregate.header.description')}
      onClose={() => handleClose()}
      closeDisabled={audioWorkshopOpen || phase === 'generating' || phase === 'landing'}
      showChrome={phase === 'collect'}
      size="wide"
      ariaLabel={t('home:modeSelector.aggregate.label')}
      stepper={(
        <FunnelStepper
          steps={steps.map((step) => ({ ...step, label: t(step.labelKey) }))}
          current={step}
          onStepClick={(index) => { if (canGoTo(index)) setStep(index); }}
          // Une lecture de packs en cours bloque aussi le saut direct vers une autre étape.
          disabled={phase !== 'collect' || loadingPacks}
        />
      )}
      footer={phase !== 'collect' || stepKey === 'metadata' ? null : (
        <FunnelFooter
          onBack={() => setStep((current) => Math.max(0, current - 1))}
          backDisabled={step === 0}
          stepLabel={t('home:funnel.footer.stepCount', { step: step + 1, total: steps.length })}
          onPrimary={handlePrimary}
          primaryLabel={t('home:funnel.footer.continue')}
          onSecondary={openEditor}
          secondaryLabel={t('home:aggregate.editor.continue')}
          secondaryDisabled={!packs.length || loadingPacks}
          primaryDisabled={primaryDisabled}
        />
      )}
    >
      {phase === 'landing' && <p role="status">{t('home:aggregate.destination.opening')}</p>}
      {phase === 'generating' && (
        <div><button type="button" className="funnel-btn" onClick={() => { cancelledRef.current = true; void invoke('cancel_generate_pack').catch(() => {}); }}>{t('common:dialog.cancel.label')}</button>
        <FunnelGenerationState
          title={t('home:aggregate.generation.title')}
          hint={t('home:funnel.generation.hint')}
          phases={generationPhases}
          progress={progress}
        /></div>
      )}

      {phase === 'done' && (
        <FunnelDoneState
          title={t('home:aggregate.done.title')}
          fileName={result?.fileName}
          meta={[
            formatBytes(result?.sizeBytes),
            sceneCountKnown ? t('home:aggregate.count.scenes', { count: result?.storyCount ?? totalStories }) : null,
            t('home:aggregate.done.packCount', { count: result?.packCount ?? packs.length }),
          ].filter(Boolean).join(' · ')}
          notice={result?.warnings?.length ? (
            <div>
              <strong>
                {t('home:aggregate.done.audioWarnings', { count: result.warnings.length })}
              </strong>
              {result.warnings.map((warning, index) => (
                <div key={`${warning.code || 'audio'}-${warning.role || index}`}>{presentUserMessage(warning).message}<TechnicalDetail value={presentUserMessage(warning).technicalDetail} /></div>
              ))}
              <small>{t('home:aggregate.done.warningHint')}</small>
            </div>
          ) : null}
        >
          <FunnelToolButton icon={<FolderOpen />} accent="neutral" onClick={() => outputDir && void openOrNotify(outputDir, { onFailure: setOpenFolderFailure })}>{t('home:aggregate.done.openFolder')}</FunnelToolButton>
          <button type="button" className="funnel-btn funnel-btn-primary" onClick={() => handleClose()}>
            <span>{t('home:aggregate.done.finish')}</span>
            <House />
          </button>
        </FunnelDoneState>
      )}
      {phase === 'done' && openFolderFailure && (() => {
        // La pile des notifications reste sous le tunnel : le motif s'affiche ici.
        const { title, detail } = openFailureText(translateCommon, openFolderFailure);
        return <div className="funnel-error" role="alert">{title}{detail && <div>{detail}</div>}</div>;
      })()}

      {phase === 'collect' && step === 0 && (
        <div className="funnel-step-content aggregate-step">
          <AssemblyExcludedList entries={preparation?.excluded} />
          <FunnelSectionHeader
            icon={<Package />}
            title={t('home:aggregate.packs.title')}
            description={t('home:aggregate.packs.description')}
          />
          <FunnelDropZone
            icon={<Upload />}
            title={t('home:aggregate.packs.dropTitle')}
            hint={t('home:aggregate.packs.formats')}
            onFiles={addPackPaths}
            disabled={loadingPacks}
          >
            <FunnelToolButton icon={<FolderOpen />} accent="neutral" onClick={handleBrowsePacks} disabled={loadingPacks}>{t('home:aggregate.packs.browse')}</FunnelToolButton>
            <FunnelToolButton icon={<FolderOpen />} accent="neutral" onClick={handleBrowsePackFolders} disabled={loadingPacks}>{t('home:aggregate.packs.browseFolder')}</FunnelToolButton>
          </FunnelDropZone>

          {preparation && <p>{t('catalogue:assembly.effectiveValues')}</p>}
          {packs.length > 0 && (
            <DndContext sensors={sensors} collisionDetection={closestCenter}
              accessibility={{ announcements, screenReaderInstructions: { draggable: t('home:aggregate.packs.dragInstructions') } }} onDragEnd={({ active, over }) => {
              if (over && active.id !== over.id) setPacks(current => arrayMove(current, current.findIndex(pack => pack.id === active.id), current.findIndex(pack => pack.id === over.id)));
            }}>
            <SortableContext items={packs.map(pack => pack.id)} strategy={verticalListSortingStrategy}>
            <div className="aggregate-pack-list">
              {packs.map((pack, index) => (
                <SortablePackRow pack={pack} key={pack.id}>
                  <span className="aggregate-pack-icon"><Package /></span>
                  <span className="aggregate-pack-copy">
                    {preparation && pack.provenance?.some(field => field.effective?.origin === 'correction' || field.effective?.origin === 'cleared') && <span>{t('catalogue:data.corrected')}</span>}
                    {preparation ? <input aria-label={t('home:aggregate.packs.title')} value={pack.name} onChange={event => setPacks(current => current.map(item => item.id === pack.id ? { ...item, name: event.target.value } : item))} /> : <span className="aggregate-pack-name" title={pack.fileName}>{pack.fileName}</span>}
                    <span className="aggregate-pack-meta">
                      {[formatBytes(pack.sizeBytes), Number.isFinite(pack.storyCount) ? t('home:aggregate.count.scenes', { count: pack.storyCount }) : null].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <button type="button" className="aggregate-icon-btn" onClick={() => movePack(index, -1)} disabled={index === 0} aria-label={t('home:aggregate.packs.moveUp')}>
                    <MoveUp />
                  </button>
                  <button type="button" className="aggregate-icon-btn" onClick={() => movePack(index, 1)} disabled={index === packs.length - 1} aria-label={t('home:aggregate.packs.moveDown')}>
                    <MoveDown />
                  </button>
                  <button type="button" className="aggregate-icon-btn" onClick={() => removePack(pack.id)} aria-label={t('home:aggregate.packs.remove')}>
                    <Trash2 />
                  </button>
                </SortablePackRow>
              ))}
              <div className="aggregate-pack-list-foot">
                <span>{[t('home:aggregate.count.packs', { count: packs.length }), sceneCountKnown ? t('home:aggregate.count.scenes', { count: totalStories }) : null].filter(Boolean).join(' · ')}</span>
                <span>{formatBytes(totalSize)}</span>
              </div>
            </div>
            </SortableContext>
            </DndContext>
          )}
          {loadingPacks && <div className="aggregate-inline-note">{t('home:aggregate.packs.loading')}</div>}
          {error && <div className="funnel-error" role="alert">{presentStoredError(error)}<TechnicalDetail value={technicalDetail} /></div>}
        </div>
      )}

      {phase === 'collect' && stepKey === 'audio' && (
        <div className="funnel-step-content aggregate-step">
          <FunnelSectionHeader
            icon={<Mic />}
            title={t('home:aggregate.audio.title')}
            description={t('home:aggregate.audio.description')}
          />
          <p className="aggregate-inline-note">{t('home:aggregate.audio.editorHint')}</p>
          <div className="aggregate-audio-card">
            <button
              type="button"
              className="aggregate-play-btn"
              disabled={!rootAudio}
              aria-label={audioPlaying ? t('home:aggregate.audio.pause') : t('home:aggregate.audio.play')}
              onClick={toggleAudioPreview}
            >
              {audioPlaying ? <Pause /> : <Play />}
            </button>
            <div className="aggregate-wave" aria-hidden="true">
              {Array.from({ length: 42 }).map((_, index) => (
                <span key={index} style={{ height: `${10 + ((index * 13) % 30)}px` }} />
              ))}
            </div>
            <div className="aggregate-selected-file" title={rootAudio}>{rootAudio ? basename(rootAudio) : t('home:aggregate.audio.empty')}</div>
          </div>
          <div className="aggregate-tool-grid">
            <FunnelToolButton icon={<FolderOpen />} accent="neutral" block onClick={handlePickAudio}>{t('home:aggregate.audio.choose')}</FunnelToolButton>
            <FunnelToolButton icon={<Mic />} accent="violet" variant="solid" block onClick={handleRecordAudio}>{t('home:aggregate.audio.record')}</FunnelToolButton>
            {ttsAvailable && (
              <FunnelToolButton icon={<Speech />} accent="violet" variant="solid" block onClick={handleGenerateVoice}>{t('home:aggregate.audio.voice')}</FunnelToolButton>
            )}
            <FunnelToolButton icon={<AudioLines />} accent="neutral" block onClick={async () => {
              if (!rootAudio) return;
              await ensureSessionDir();
              await releaseAudioPreview();
              setAudioWorkshopOpen(true);
            }} disabled={!rootAudio}>{t('home:aggregate.audio.edit')}</FunnelToolButton>
          </div>
        </div>
      )}

      {phase === 'collect' && stepKey === 'image' && (
        <div className="funnel-step-content aggregate-step">
          <FunnelSectionHeader
            icon={<Image />}
            title={t('home:aggregate.image.title')}
            description={t('home:aggregate.image.description')}
          />
          <div className="aggregate-image-layout">
            <div className="aggregate-image-preview">
              {imageUrl ? <img src={imageUrl} alt="" /> : (
                <div className="aggregate-image-placeholder">
                  <strong>{metadata.title || t('home:aggregate.creation.title')}</strong>
                  <span>{t('home:aggregate.count.combined', { count: packs.length })}</span>
                </div>
              )}
            </div>
            <div className="aggregate-image-actions">
              <FunnelToolButton icon={<FolderOpen />} accent="neutral" onClick={handlePickImage}>{t('home:aggregate.image.choose')}</FunnelToolButton>
              <FunnelToolButton
                icon={<Sparkles />}
                accent="violet"
                variant="solid"
                onClick={async () => {
                  try {
                    await ensureSessionDir();
                    setTextImageOpen(true);
                  } catch (sessionError) {
                    setError({ userMessage: sessionError, codedOnly: true, prefix: { key: 'home:aggregate.session.errorPrefix' } });
                    setTechnicalDetail(presentUserMessage(sessionError).technicalDetail);
                  }
                }}
              >{t('home:aggregate.image.generate')}</FunnelToolButton>
              <FunnelToolButton icon={<Crop />} accent="violet" variant="outline" onClick={async () => {
                await ensureSessionDir();
                const metadata = await readReopenableImageEdit(rootImage);
                setImageEditor({ path: rootImage, metadata });
              }} disabled={!rootImage}>{t('home:aggregate.image.edit')}</FunnelToolButton>
              <div className="aggregate-inline-note">{t('home:aggregate.image.dimensionsHint')}</div>
            </div>
          </div>
        </div>
      )}

      {phase === 'collect' && (stepKey === 'audio' || stepKey === 'image') && error && (
        <div className="funnel-error" role="alert">{presentStoredError(error)}<TechnicalDetail value={technicalDetail} /></div>
      )}

      {phase === 'collect' && stepKey === 'metadata' && (
        <div className="funnel-step-content aggregate-step aggregate-metadata-step">
          <FunnelSectionHeader
            icon={<Package />}
            title={t('home:aggregate.step.metadata')}
            description={t('home:aggregate.metadata.description')}
            trailing={<span className="funnel-badge">{t('home:aggregate.metadata.badge')}</span>}
          />
          <Suspense fallback={null}>
            <PackNameModal
              open
              embedded
              packMetadata={metadata}
              project={previewProject}
              coverImage={rootImage}
              exportFolder={outputDir || null}
              onDraftChange={saveMetadataDraft}
              onSave={saveMetadataDraft}
              onSaveAndGenerate={saveMetadataAndGenerate}
              primaryActionLabel={t('home:aggregate.generation.action')}
              onClose={() => setStep(2)}
            />
          </Suspense>
          {error && <div className="funnel-error" role="alert">{presentStoredError(error)}<TechnicalDetail value={technicalDetail} /></div>}
        </div>
      )}

      {audioWorkshopOpen && rootAudio && (
        <Suspense fallback={null}>
          <ProjectContext.Provider value={{
            workspaceDir: sessionDirRef.current,
            savePath: null,
            mediaStorage: null,
            xttsSettings,
            onUpdateXttsSettings,
            readAudioRecipes: () => workshopRecipes.current,
            addAudioRecipe: (path, recipe) => { workshopRecipes.current[path] = recipe; },
            onMediaCreated: (path) => { workshopMedia.current.add(path); },
            readMediaLibrary: () => ({
              items: [...new Set([rootAudio, ...workshopMedia.current])].map((path) => ({ id: pathKey(path), path, name: basename(path), kind: 'audio', exists: true })),
              mediaTags: {},
            }),
          }}>
            <AudioWorkshop
              field={{
                file: rootAudio,
                onPick: (path) => setRootAudio(path),
                origin: { kind: 'other', name: t('home:aggregate.audio.title') },
              }}
              onClose={async () => {
                // La destination est cette session éphémère, déjà affectée ; aucun projet à enregistrer ici.
                await confirmSavedPublications({
                  invoke, saved: { audioRecipes: workshopRecipes.current },
                  project: workshopProjectKey({ workspaceDir: sessionDirRef.current }),
                  onFailure: (entry, error) => logger.warn('aggregate:workshop-confirm-failed', entry.output, error),
                });
                setAudioWorkshopOpen(false);
              }}
            />
          </ProjectContext.Provider>
        </Suspense>
      )}

      {recordOpen && (
        <Suspense fallback={null}>
          <RecordModal
            workspaceDir={sessionDirRef.current || null}
            projectName={metadata.title || 'agregation'}
            defaultName={titleRecordingName(metadata.title)}
            onSaved={(path) => {
              if (path) setRootAudio(path);
              setRecordOpen(false);
            }}
            onClose={() => setRecordOpen(false)}
          />
        </Suspense>
      )}

      {voiceOpen && ttsAvailable && (
        <Suspense fallback={null}>
          <GenerateVoiceModal
            savePath={null}
            xttsSettings={xttsSettings}
            label={t('home:aggregate.audio.title')}
            labelRef={{ key: 'home:aggregate.audio.title' }}
            initialText={titleVoiceText(metadata.title) || t('home:aggregate.creation.title')}
            filenameHint={`menu-${metadata.title || 'agregation'}`}
            target={null}
            onUpdateXttsSettings={onUpdateXttsSettings}
            onQueueGenerate={handleQueueFunnelVoice}
            onClose={() => setVoiceOpen(false)}
          />
        </Suspense>
      )}

      {rootImage && imageEditor?.path === rootImage && (
        <Suspense fallback={null}>
          <ImageEditorModal
            sourcePath={imageEditor.metadata?.sourcePath || rootImage}
            initialTransform={imageEditor.metadata?.transform ?? null}
            initialFilters={imageEditor.metadata?.filters ?? null}
            workspaceDir={sessionDirRef.current || ''}
            forceExport
            onConfirm={(path) => {
              if (path) setRootImage(path);
              setImageEditor(null);
            }}
            onCancel={() => setImageEditor(null)}
          />
        </Suspense>
      )}

      {textImageOpen && (
        <Suspense fallback={null}>
          <TextImagePromptModal
            defaultText={metadata.title || t('home:aggregate.creation.title')}
            workspaceDir={sessionDirRef.current || ''}
            onConfirm={(path) => {
              if (path) setRootImage(path);
              setTextImageOpen(false);
            }}
            onCancel={() => setTextImageOpen(false)}
          />
        </Suspense>
      )}
    </FunnelShell>
  );
}
