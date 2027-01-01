import { useTranslation, Trans } from 'react-i18next';
import { useProjectMediaDirectory } from '../../hooks/useProjectMediaDirectory';
import { useContext, lazy, Suspense, useRef, useState, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { revealOrNotify } from '../../utils/openOrNotify.js';
import { audioClipboard } from '../../store/fieldClipboard';
import { useMediaTransfer } from '../../store/MediaTransferContext';
import { pickAudio } from '../../hooks/useFileDialog';
import { useFileRevision } from '../../hooks/useFileRevision';
import { useMediaMetadata } from '../../hooks/useMediaMetadata';
import { FILE_CHANGED_EVENT, notifyFileChanged } from '../../store/fileMetadataCache';
import { AudioDialogContext } from './AudioFieldDialogs.jsx';
import { FIELD_ASSIGN_REFUSED } from '../AudioWorkshop/fieldPublish.js';
import { useProjectContext } from '../../store/ProjectContext';
import { readPackAudioProcessing } from '../../config/audioProcessing';
import { isTtsAvailable, titleVoiceText } from '../../store/xttsSettings';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { basename, pathKey, stripWindowsLongPathPrefix } from '../../utils/fileUtils';
import { disposeAudioPlayerRef } from '../../utils/audioPlayer';
import { createNativeAudioPlayer } from '../../audio/nativeAudioPlayer';
import { getNativeTransport } from '../../audio/nativeTransport';
import { playbackArbiter } from '../../audio/playbackArbiter';
import { presentUserMessage } from '../../i18n/userMessage';
import { useAudioLevelNotice } from '../../hooks/useAudioLevelNotice';
import { audioLevelMark, generationLevelLabel } from '../../store/audioLevelNotice';
import { AudioLevelMark } from './AudioLevelMark';
import { fieldOriginKind } from '../AudioWorkshop/fieldMontage.js';
import { formatTotalDuration } from '../MediaExplorer/durationLabel.js';
import { RecordModal } from '../RecordModal/RecordModal';
import { fieldRecordingName } from '../RecordModal/recordingNames.js';
// Atelier audio : chargé seulement à l'ouverture (« Éditer l'audio »).
const AudioWorkshop = lazy(() => import('../AudioWorkshop/AudioWorkshop')
  .then((m) => ({ default: m.AudioWorkshop })));
import { GenerateVoiceModal } from '../GenerateVoiceModal/GenerateVoiceModal';
import { AudioLines, Mic, Copy, Scissors, FolderOpen, FolderInput, ClipboardPaste, Play, Speech } from '../icons/LucideLocal';
import { Tooltip } from '../common/Tooltip';
import { Button } from '../common/Button';
import { ContextMenu } from '../TreePanel/ContextMenu';

const WAVE_HEIGHTS = [6, 10, 14, 10, 16, 12, 8, 14, 10, 6, 12, 8, 14, 10, 16, 8, 12, 6, 10, 14];
const FILLED_WAVE_HEIGHTS = Array.from({ length: 96 }, (_, index) => WAVE_HEIGHTS[index % WAVE_HEIGHTS.length]);

function formatAudioTime(value) {
  // eslint-disable-next-line i18next/no-literal-string -- format technique de durée mm:ss
  if (!Number.isFinite(value) || value <= 0) return '0:00';
  const seconds = Math.floor(value);
  const minutes = Math.floor(seconds / 60);
  // eslint-disable-next-line i18next/no-literal-string -- format technique de durée mm:ss
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

const formatAudioDuration = formatTotalDuration;

function PlayError({ error }) {
  const presented = presentUserMessage(error);
  if (!presented.message) return null;
  return <div className="info-box warn audio-field-error" role="alert" data-error-code={presented.code ?? undefined}>{presented.message}</div>;
}

export function AudioField({
  label,
  labelRef = null,
  description,
  file,
  onPick,
  onClear,
  required = true,
  ttsTextSuggestion = '',
  ttsFilenameHint = 'tts',
  xttsTarget = null,
  mediaTarget = xttsTarget,
  emptyBadge = null,
  levelLabel = null,
  elementName = null,
}) {
  const { t } = useTranslation('tree');
  // eslint-disable-next-line i18next/no-literal-string -- nom de dossier local stable
  const voiceDirectory = useProjectMediaDirectory('voix-generees');
  // eslint-disable-next-line i18next/no-literal-string -- nom de dossier local stable
  const recordingDirectory = useProjectMediaDirectory('enregistrements');
  const { notifyCutPaste } = useMediaTransfer();
  const {
    savePath,
    workspaceDir,
    projectName,
    xttsSettings,
    pathAudit,
    globalOptions,
    onImportFile,
    onSave,
    onUpdateXttsSettings,
    onQueueXttsGenerate,
    onMediaCreated,
    isAudioShared,
    readWorkEpoch,
    checkAudioTarget,
    checkAudioStage,
    keepUnassignedRecording,
    applyStepAudio,
  } = useProjectContext();
  const setDialog = useContext(AudioDialogContext);
  const [showNoSaveWarning, setShowNoSaveWarning] = useState(false);
  const [savingGeneratedAudio, setSavingGeneratedAudio] = useState(false);
  const [pendingGeneratedSource, setPendingGeneratedSource] = useState(null);
  const pendingOpen = useRef(null);

  const [ctxMenu, setCtxMenu] = useState(null);
  const [originalAvailable, setOriginalAvailable] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playError, setPlayError] = useState(null);
  const audioRef = useRef(null);
  const dropWrapRef = useRef(null);
  const { getMeta, markForProbe } = useMediaMetadata();
  const filename = file ? basename(file) : null;
  const displayPath = file ? stripWindowsLongPathPrefix(file) : null;
  const fileAvailable = !!file && pathAudit[file] !== false;
  const ttsAvailable = isTtsAvailable(xttsSettings);
  const showFilledState = !!file && fileAvailable;
  const nativeRevision = useFileRevision(showFilledState ? file : null);
  const levelNotice = useAudioLevelNotice(showFilledState ? file : null, dropWrapRef, { version: nativeRevision });
  const levelMark = audioLevelMark(levelNotice, readPackAudioProcessing(globalOptions).harmonizeLoudness);
  const tooltipText = description || displayPath || '';
  const progressRatio = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
  const playedBars = Math.round(progressRatio * FILLED_WAVE_HEIGHTS.length);

  useEscapeKey(showNoSaveWarning && !savingGeneratedAudio, () => {
    setShowNoSaveWarning(false);
    setPendingGeneratedSource(null);
  });

  useEffect(() => {
    stopPlayback();
    disposeAudioPlayerRef(audioRef);
    setCurrentTime(0);
    setDuration(0);
    setPlayError(null);
  }, [file]);

  // Fichier retouché en place : la session du moteur est périmée, la suivante rouvre le fichier.
  useEffect(() => {
    if (!file) return undefined;
    function handleChanged(event) {
      if (pathKey(event?.detail?.path ?? '') !== pathKey(file)) return;
      stopPlayback(true);
      disposeAudioPlayerRef(audioRef);
      setPlayError(null);
    }
    window.addEventListener(FILE_CHANGED_EVENT, handleChanged);
    return () => window.removeEventListener(FILE_CHANGED_EVENT, handleChanged);
  }, [file]);

  // Retouche externe (révision changée, même chemin) : la session ouverte sur l'ancien contenu est périmée.
  const seenRevision = useRef({ file: null, revision: null });
  useEffect(() => {
    if (!file || nativeRevision === null) return;
    const seen = seenRevision.current;
    seenRevision.current = { file, revision: nativeRevision };
    if (seen.file !== file || seen.revision === nativeRevision) return;
    stopPlayback(true);
    disposeAudioPlayerRef(audioRef);
    setPlayError(null);
  }, [file, nativeRevision]);

  useEffect(() => {
    if (!showFilledState || !file) return undefined;
    const element = dropWrapRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      markForProbe(file);
      return undefined;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      markForProbe(file);
      observer.disconnect();
    // eslint-disable-next-line i18next/no-literal-string -- unité CSS pour IntersectionObserver
    }, { rootMargin: '200px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [file, markForProbe, showFilledState]);

  const probedDuration = file ? getMeta(file)?.duration_secs : null;
  useEffect(() => {
    const value = Number(probedDuration);
    if (Number.isFinite(value) && value > 0) setDuration(value);
  }, [probedDuration]);

  useEffect(() => () => {
    stopPlayback();
    disposeAudioPlayerRef(audioRef);
  }, []);

  async function handleReplace() {
    const picked = await pickAudio();
    if (picked) await handlePicked(picked);
  }

  function ensureProjectSavedForGeneratedAudio(source) {
    if (!savePath && !workspaceDir) {
      pendingOpen.current = source === 'record' ? openRecorder : openVoice;
      setPendingGeneratedSource(source);
      setShowNoSaveWarning(true);
      return false;
    }
    return true;
  }

  // Le son (de ce champ ou d'un autre) s'arrête, effectivement, avant la prise du micro ou l'éditeur audio.
  function afterPlaybackStopped(next) {
    // La pause de ce champ est attendue aussi : `pause()` le retire de l'arbitre dès l'appel.
    const own = audioRef.current?.pause?.();
    const others = playbackArbiter.stopAll();
    stopPlayback(true);
    const waits = [own, others].filter((wait) => wait && typeof wait.then === 'function');
    if (waits.length) void Promise.all(waits.map((wait) => wait.catch(() => {}))).then(next);
    else next();
  }

  function dialogTarget() {
    const target = { projectEpoch: readWorkEpoch?.(), ...xttsTarget };
    if (target.kind === 'advancedStage') target.checkStage = () => checkAudioStage(mediaTarget.stageId);
    return target;
  }

  function applyResult(target, path, meta, notify = true) {
    const check = () => checkAudioTarget?.(target, notify) !== false;
    if (!check()) return FIELD_ASSIGN_REFUSED;
    if (target.kind === 'advancedStage') return target.apply(path);
    if (target.kind === 'storySequence' || target.kind === 'storyHomeStep') return applyStepAudio(target, path);
    return onPick?.(path, { ...meta, check });
  }

  function closeDialog() {
    setDialog(null);
  }

  function openRecorder() {
    const target = dialogTarget();
    afterPlaybackStopped(() => setDialog(
      <RecordModal
        workspaceDir={workspaceDir}
        projectName={projectName}
        defaultName={fieldRecordingName({ elementName, levelLabel, labelRef, fallbackName: ttsTextSuggestion })}
        onSaved={async (path) => {
          closeDialog();
          let outcome;
          try {
            outcome = await applyResult(target, path, null, !keepUnassignedRecording);
          } catch {
            outcome = FIELD_ASSIGN_REFUSED;
          }
          if (outcome?.status && outcome.status !== 'applied') keepUnassignedRecording?.(path, target, outcome);
          return outcome;
        }}
        onClose={closeDialog}
      />
    ));
  }

  function openVoice(path = savePath) {
    setDialog(
      <GenerateVoiceModal
        savePath={path}
        xttsSettings={xttsSettings}
        label={label}
        labelRef={labelRef}
        initialText={titleVoiceText(ttsTextSuggestion)}
        filenameHint={ttsFilenameHint}
        target={dialogTarget()}
        onUpdateXttsSettings={onUpdateXttsSettings}
        onQueueGenerate={onQueueXttsGenerate}
        onClose={closeDialog}
      />
    );
  }

  function openWorkshop() {
    const target = dialogTarget();
    afterPlaybackStopped(() => setDialog(
      <Suspense fallback={null}>
        <AudioWorkshop
          field={{
            file,
            check: () => checkAudioTarget?.(target) !== false,
            onPick: path => applyResult(target, path, { fromWorkshop: true }),
            origin: {
              kind: fieldOriginKind(labelRef?.key),
              name: generationLevelLabel(levelLabel, t, label || filename),
              ...(mediaTarget?.kind === 'advancedStage' ? { stageId: mediaTarget.stageId } : {}),
            },
          }}
          onClose={closeDialog}
        />
      </Suspense>
    ));
  }

  function handleMic() {
    if (!ensureProjectSavedForGeneratedAudio('record')) return;
    openRecorder();
  }

  function handleTts() {
    if (!ensureProjectSavedForGeneratedAudio('tts')) return;
    openVoice();
  }

  async function handleSaveAndContinue() {
    setSavingGeneratedAudio(true);
    const path = await onSave?.();
    setSavingGeneratedAudio(false);
    if (path) {
      setShowNoSaveWarning(false);
      pendingOpen.current?.(path);
      pendingOpen.current = null;
      setPendingGeneratedSource(null);
    }
  }

  async function handlePicked(path, clip = null, isCurrent = null) {
    if (!path) return;
    const previous = file;
    const importedPath = await onImportFile?.(path) ?? path;
    if (isCurrent && !isCurrent()) return;
    if (onPick) {
      await onPick(importedPath);
      if (clip?.mode === 'cut') notifyCutPaste({ path: clip.path, source: clip.source, target: mediaTarget });
    }
    // L'ancien fichier n'est plus référencé : on le garde visible dans le
    // gestionnaire de médias (filtre « Non utilisés ») plutôt que de le rendre
    // orphelin invisible sur le disque.
    if (previous && pathKey(previous) !== pathKey(importedPath)) onMediaCreated?.(previous);
  }

  function stopPlayback(reset = false) {
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      if (reset) audio.currentTime = 0;
    }
    setIsPlaying(false);
    if (reset) setCurrentTime(0);
  }

  function ensureAudioElement() {
    const source = file;
    if (!source) return null;
    const audio = audioRef.current;
    if (audio && audio.src === source) return audio;

    if (audio) disposeAudioPlayerRef(audioRef);
    const knownDuration = Number(probedDuration);
    const nextAudio = createNativeAudioPlayer(file, { durationSeconds: knownDuration > 0 ? knownDuration : null });
    // eslint-disable-next-line i18next/no-literal-string -- enum HTMLMediaElement
    nextAudio.preload = 'metadata';
    const syncDuration = () => {
      if (Number.isFinite(nextAudio.duration)) setDuration(nextAudio.duration);
    };
    nextAudio.addEventListener('loadedmetadata', syncDuration);
    nextAudio.addEventListener('durationchange', syncDuration);
    // `play()` natif ne rejette jamais : l'erreur typée du moteur arrive par l'événement, une fois par transition.
    nextAudio.addEventListener('error', (event) => {
      if (audioRef.current !== nextAudio) return;
      setIsPlaying(false);
      if (event.error ?? nextAudio.error) setPlayError(event.error ?? nextAudio.error);
    });
    nextAudio.addEventListener('timeupdate', () => {
      setCurrentTime(nextAudio.currentTime || 0);
    });
    nextAudio.addEventListener('ended', () => {
      nextAudio.currentTime = 0;
      setCurrentTime(Number.isFinite(nextAudio.duration) ? nextAudio.duration : 0);
      setIsPlaying(false);
      window.setTimeout(() => {
        if (audioRef.current === nextAudio && !nextAudio.paused) return;
        if (audioRef.current === nextAudio) setCurrentTime(0);
      }, 350);
    });
    nextAudio.addEventListener('pause', () => setIsPlaying(false));
    nextAudio.addEventListener('play', () => setIsPlaying(true));
    audioRef.current = nextAudio;
    return nextAudio;
  }

  // Préouvre la sortie au survol / focus du ▶ : le Play ne paie plus l'ouverture du périphérique.
  function warmOutput() {
    if (!isPlaying) getNativeTransport().warm();
  }

  async function handlePlay(e) {
    e.stopPropagation();
    const audio = ensureAudioElement();
    if (!audio) return;
    if (isPlaying) {
      stopPlayback();
      return;
    }
    setPlayError(null);
    try {
      await audio.play();
    } catch {
      setIsPlaying(false);
    }
  }

  function handleWaveScrub(e) {
    e.stopPropagation();
    const audio = ensureAudioElement();
    if (!audio) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const knownDuration = Number.isFinite(audio.duration) ? audio.duration : duration;
    if (!knownDuration) return;
    const nextTime = ratio * knownDuration;
    audio.currentTime = nextTime;
    setCurrentTime(nextTime);
  }

  const handlePickedRef = useRef(handlePicked);
  handlePickedRef.current = handlePicked;

  useEffect(() => {
    const el = dropWrapRef.current;
    if (!el) return;
    function onMediaDrop(e) {
      void handlePickedRef.current(e.detail.path, null, e.detail.isCurrent);
    }
    el.addEventListener('media-drop', onMediaDrop);
    return () => el.removeEventListener('media-drop', onMediaDrop);
  }, []);

  function restoreOriginal() {
    afterPlaybackStopped(async () => {
      setPlayError(null);
      try {
        const result = await invoke('restore_audio_original', {
          inputPath: file, preserveInput: isAudioShared?.(file) ?? false, savePath, workspaceDir,
        });
        notifyFileChanged(result.output_path);
        await onPick?.(result.output_path, { fromWorkshop: true });
        onMediaCreated?.(result.output_path);
      } catch (error) { setPlayError(error); }
    });
  }

  function handleContextMenu(e) {
    if (!file && !audioClipboard.get() && !onPick) return;
    e.preventDefault();
    e.stopPropagation();
    setOriginalAvailable(false);
    setCtxMenu({ x: e.clientX, y: e.clientY });
  }

  useEffect(() => {
    setOriginalAvailable(false);
    if (!ctxMenu || !file || !onPick) return undefined;
    let cancelled = false;
    invoke('audio_original_available', { inputPath: file, savePath, workspaceDir })
      .then((available) => { if (!cancelled) setOriginalAvailable(available); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [ctxMenu, file, savePath, workspaceDir, onPick]);

  function pasteClipboardAudio() {
    const clip = audioClipboard.getEntry();
    if (!clip?.path) return;
    void handlePicked(clip.path, clip);
    if (clip.mode === 'cut') audioClipboard.clear();
  }

  function stopButtonEvent(e) {
    e.stopPropagation();
  }

  return (
    <>
      <div
        ref={dropWrapRef}
        data-drop-kind="audio"
        aria-disabled={!onPick || undefined}
        data-media-field={mediaTarget?.field}
        data-media-entry={mediaTarget?.entryId || mediaTarget?.stageId || 'root'}
        data-media-step={mediaTarget?.stepId}
        data-media-scope={mediaTarget?.kind}
        onContextMenu={handleContextMenu}
      >
        {!showFilledState ? (
          <div className="audio-empty-row">
            <div className={`audio-empty ${!file ? (required ? 'is-empty' : 'is-silent') : ''} ${file && !fileAvailable ? 'is-missing' : ''}`}>
              <div
                className="audio-empty-import"
                role="button"
                tabIndex={0}
                onClick={handleReplace}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  void handleReplace();
                }}
              >
                <div className="audio-empty-wave" aria-hidden="true">
                  {WAVE_HEIGHTS.slice(0, 12).map((h, i) => (
                    <span key={i} className="audio-empty-wave-bar" style={{ height: h }} />
                  ))}
                </div>
                <span className="audio-empty-text">
                  {file && !fileAvailable
                    ? t("tree:audio.file.missing")
                    : (label || t("tree:audio.file.choose"))}
                </span>
                {!file && required ? <span className="audio-required-badge">{t("tree:audio.required.badge")}</span> : null}
                {!file && emptyBadge ? <span className="audio-silent-badge">{emptyBadge}</span> : null}
                <span className="audio-empty-plus">+</span>
              </div>
              <div className="audio-bar-actions" aria-label={t("tree:audio.actions.label")}>
                <Tooltip text={t("tree:audio.record.action")}>
                  <Button variant="icon" size="sm" onPointerDown={stopButtonEvent} onClick={(e) => { e.stopPropagation(); handleMic(); }} aria-label={t("tree:audio.record.action")}>
                    <Mic className="mic-btn-icon" strokeWidth={2} absoluteStrokeWidth />
                  </Button>
                </Tooltip>
                {ttsAvailable && (
                  <Tooltip text={t("tree:audio.voice.action")}>
                    <Button variant="icon" size="sm" onPointerDown={stopButtonEvent} onClick={(e) => { e.stopPropagation(); handleTts(); }} aria-label={t("tree:audio.voice.action")}>
                      <Speech className="audio-action-icon" strokeWidth={2} absoluteStrokeWidth />
                    </Button>
                  </Tooltip>
                )}
              </div>
              {file && !fileAvailable && onClear && (
                <Tooltip text={t("tree:audio.brokenLink.remove")}>
                  <button
                    className="audio-clear-btn"
                    type="button"
                    onPointerDown={stopButtonEvent}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClear();
                    }}
                    aria-label={t("tree:audio.brokenLink.remove")}
                  >×</button>
                </Tooltip>
              )}
            </div>
          </div>
        ) : (
          <div className="audio-empty-row">
          <div className={`audio-bar ${isPlaying ? 'is-playing' : ''}`}>
            <Tooltip text={isPlaying ? t("common:simulator.pause.label") : t("tree:audio.play.listen")}>
              <button
                className="play-btn"
                onClick={handlePlay}
                onPointerEnter={warmOutput}
                onFocus={warmOutput}
                aria-label={isPlaying ? t("tree:audio.play.pause") : t("tree:audio.play.start")}
              >
                {isPlaying
                  ? <span className="audio-pause-icon"><span className="audio-pause-bar" /><span className="audio-pause-bar" /></span>
                  : <Play className="play-icon" strokeWidth={2.2} absoluteStrokeWidth />
                }
              </button>
            </Tooltip>

            <div className="audio-label-wrap">
              <Tooltip text={tooltipText} wrap>
                <span className="audio-time">{label || filename}</span>
              </Tooltip>
              <AudioLevelMark mark={levelMark} label={generationLevelLabel(levelLabel, t, label || filename)} />
            </div>

            <Tooltip text={t("tree:audio.play.seek")} className="audio-wave-tip">
              <button
                type="button"
                className="wave"
                onPointerDown={handleWaveScrub}
                aria-label={t("tree:audio.play.seek")}
                style={{ '--audio-progress': `${progressRatio * 100}%` }}
              >
                {FILLED_WAVE_HEIGHTS.map((h, i) => (
                  <span key={i} className={`wbar${i < playedBars ? ' is-played' : ''}`} style={{ height: h }} />
                ))}
                <span className="wave-playhead" aria-hidden="true" />
              </button>
            </Tooltip>

            <span className="audio-duration" aria-label={t("tree:audio.play.time")}>
              {formatAudioTime(currentTime)} / {formatAudioDuration(duration)}
            </span>

            {onClear && (
                <Tooltip text={t("tree:audio.field.remove")} className="audio-clear-control">
                <button
                  className="audio-clear-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    stopPlayback(true);
                    onClear();
                  }}
                  aria-label={t("tree:audio.field.removeAudio")}
                >×</button>
              </Tooltip>
            )}
            <div className="audio-bar-actions" aria-label={t("tree:audio.actions.label")}>
              <Tooltip text={t("tree:audio.record.replace")}>
                <Button variant="icon" size="sm" onClick={handleMic} aria-label={t("tree:audio.record.replace")}>
                  <Mic className="mic-btn-icon" strokeWidth={2} absoluteStrokeWidth />
                </Button>
              </Tooltip>
              {ttsAvailable && (
                <Tooltip text={t("tree:audio.voice.replace")}>
                  <Button variant="icon" size="sm" onClick={handleTts} aria-label={t("tree:audio.voice.replace")}>
                    <Speech className="audio-action-icon" strokeWidth={2} absoluteStrokeWidth />
                  </Button>
                </Tooltip>
              )}
              <Tooltip text={t("tree:audio.edit.action")}>
                <Button
                  variant="icon"
                  size="sm"
                  onClick={openWorkshop}
                  aria-label={t("tree:audio.edit.action")}
                >
                  <AudioLines className="audio-action-icon" strokeWidth={2} absoluteStrokeWidth />
                </Button>
              </Tooltip>
            </div>
          </div>
          </div>
        )}
        {showFilledState && playError && <PlayError error={playError} />}
      </div>

      {/* Notice conversion webm activée automatiquement */}
      {/* Warning projet non enregistré — propose d'enregistrer */}
      {showNoSaveWarning && (
        <div className="modal-overlay">
          <div className="modal-box" onClick={e => e.stopPropagation()} style={{ width: 360 }}>
            <div className="modal-header">
              <span>{t("tree:audio.unsaved.title")}</span>
              <Button
                variant="icon"
                className="modal-close"
                onClick={() => { setShowNoSaveWarning(false); setPendingGeneratedSource(null); }}
                disabled={savingGeneratedAudio}
              >
                ×
              </Button>
            </div>
            <div className="audio-notice-body">
              {pendingGeneratedSource === 'tts' ? (
                <Trans t={t} i18nKey="tree:audio.unsaved.voiceNotice" values={{ directory: voiceDirectory }} components={{ strong: <strong /> }} />
              ) : (
                <Trans t={t} i18nKey="tree:audio.unsaved.recordNotice" values={{ directory: recordingDirectory }} components={{ strong: <strong /> }} />
              )}
            </div>
            <div className="audio-notice-actions">
              <Button
                onClick={() => { setShowNoSaveWarning(false); setPendingGeneratedSource(null); }}
                disabled={savingGeneratedAudio}
              >{t("common:dialog.cancel.label")}</Button>
              <Button variant="primary" onClick={handleSaveAndContinue} disabled={savingGeneratedAudio}>
                {savingGeneratedAudio ? t("tree:audio.unsaved.progress") : t("tree:audio.unsaved.save")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          actions={[
            ...(onPick ? [
              { icon: <FolderInput />, label: file ? t("tree:audio.file.replace") : t("tree:audio.file.chooseDialog"), fn: handleReplace },
            ] : []),
            ...(file ? [
              // eslint-disable-next-line i18next/no-literal-string -- marqueur de séparateur du menu contextuel
              ...(onPick ? ['sep'] : []),
              ...(onPick && originalAvailable ? [{ label: t('tree:audio.restore.action'), fn: restoreOriginal }] : []),
              { icon: <Copy />, label: t("tree:media.clipboard.copy"), fn: () => audioClipboard.set(file) },
              // eslint-disable-next-line i18next/no-literal-string -- enum du presse-papiers
              { icon: <Scissors />, label: t("tree:media.clipboard.cut"), fn: () => audioClipboard.set(file, { mode: 'cut', source: mediaTarget ?? { clear: onClear } }) },
              { icon: <FolderOpen />, label: t("tree:media.file.reveal"), fn: () => revealOrNotify(file) },
            ] : []),
            ...(audioClipboard.get() && onPick ? [
              {
                icon: <ClipboardPaste />,
                label: audioClipboard.getEntry()?.mode === 'cut' ? t("tree:media.clipboard.move") : t("tree:media.clipboard.paste"),
                fn: pasteClipboardAudio,
              },
            ] : []),
          ]}
        />
      )}

    </>
  );
}
