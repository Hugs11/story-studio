import { presentStoredError } from '../../i18n/userMessage.js';
import { presentMedia } from '../../i18n/mediaPresentation.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { useProjectContext } from '../../store/ProjectContext';
import { useState, useRef, useEffect } from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { Mic } from '../icons/LucideLocal';
import { Button } from '../common/Button';
import { Dialog } from '../common/Dialog';
import { beginProjectMediaOutput } from '../../store/projectMediaOutput';
import { createRoutedAudioPlayer, USAGE_RECORDING } from '../../audio/transportRouting';
import { playbackArbiter } from '../../audio/playbackArbiter';
import { describeAudioError } from '../../audio/nativeTransport';
import { cancelTake, commitTake, prepareTake, setTakePaused, startTake, stopTake, takeFileName } from './recordingCommands';
import { recordingFilePart } from './recordingNames.js';
import { cycleFocus } from '../common/cycleFocus.js';
import './RecordModal.css';

const COUNTDOWN_SECONDS = 3;
// À partir de cette durée, un enregistrement ne s'efface plus sans question.
const DISCARD_QUESTION_SECONDS = 5;

/**
 * @param {string} [props.defaultName] nom de fichier proposé, sur un champ dont l'élément a un nom
 * @param {string} [props.defaultStoryName] la prise devient une histoire : on demande son nom (celui-ci sans saisie)
 *   et on peut enchaîner ; `onSaved` reçoit alors `{ name, next }`, et ne ferme pas la fenêtre si `next`
 */
export function RecordModal({ workspaceDir, defaultName, defaultStoryName, onSaved, onClose }) {
  const { t } = useMediaTranslation();
  const { mediaStorage } = useProjectContext();
  // countdown | recording | finishing | preview | saving | error
  const [phase, setPhase] = useState('countdown');
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  // Durée en échantillons, telle que le moteur natif l'écrit ; jamais un chronomètre d'interface.
  const [progress, setProgress] = useState({ samples: 0, sampleRate: 0, silent: false, clipping: false });
  // Prise en pause (phase 'recording') : le moteur jette le son reçu et la durée ne bouge plus.
  const [paused, setPaused] = useState(false);
  const [take, setTake] = useState(null);
  const [interruption, setInterruption] = useState(null);
  const [error, setError] = useState(null);
  // Échec de « Utiliser » : la prise reste là, le nom se corrige et on réessaie.
  const [commitError, setCommitError] = useState(null);
  // L'accès au micro est vérifié avant le décompte (invite du système au premier usage).
  const [ready, setReady] = useState(false);
  const [previewStatus, setPreviewStatus] = useState('idle');
  const [previewPosition, setPreviewPosition] = useState(0);
  const [previewError, setPreviewError] = useState(null);
  const [recordingName, setRecordingName] = useState(() => (defaultStoryName ? '' : defaultName || `rec_${Date.now()}`));
  // Dernière histoire posée par « Utiliser et enregistrer la suivante ».
  const [savedName, setSavedName] = useState(null);
  // Geste en attente de « Supprimer cet enregistrement ? » : 'close' | 'retry'.
  const [question, setQuestion] = useState(null);

  const boxRef = useRef(null);
  const nameInputRef = useRef(null);
  const mediaOutputRef = useRef(null);
  const audioRef = useRef(null);
  const closedRef = useRef(false);
  const savingRef = useRef(false);
  const stoppingRef = useRef(false);
  const pausingRef = useRef(false);
  // Identifie la prise en cours : un événement tardif d'une prise abandonnée est ignoré.
  const takeSessionRef = useRef(null);
  // Abandon de la prise écoutée, envoyé après la libération du lecteur : une nouvelle prise
  // l'attend (sinon l'abandon tardif couperait la prise qui commence).
  const discardRef = useRef(null);
  // Dernière libération du lecteur d'aperçu, quel que soit son déclencheur (fin, erreur, geste) :
  // l'abandon et le renommage l'attendent même quand le lecteur est déjà parti.
  const releasingRef = useRef(null);
  // Le FLAC publié à l'arrêt est celui qu'on écoute (moteur natif, par son chemin) et celui qu'on garde.
  const previewPath = phase === 'preview' ? take?.path ?? null : null;

  const duration = take ? take.samples / take.sampleRate : 0;
  const elapsed = progress.sampleRate ? progress.samples / progress.sampleRate : 0;
  const capturedSeconds = take ? duration : elapsed;
  const holdsTake = phase === 'recording' || phase === 'finishing' || phase === 'preview';
  // La question part avec la prise : une finalisation ratée laisse la place à son message.
  const asking = holdsTake ? question : null;

  useEffect(() => {
    prepareTake()
      .then(() => { if (!closedRef.current) setReady(true); })
      .catch((e) => {
        if (closedRef.current) return;
        setError({ userMessage: e });
        setPhase('error');
      });
  }, []);

  // Countdown → démarrage enregistrement
  useEffect(() => {
    if (phase !== 'countdown' || !ready) return;
    if (countdown === 0) {
      startRecording();
      return;
    }
    const t = setTimeout(() => setCountdown(c => c - 1), 1000);
    return () => clearTimeout(t);
  }, [phase, countdown, ready]);

  useEffect(() => {
    // React StrictMode simule un démontage/remontage en développement : chaque
    // montage doit réarmer explicitement la demande micro.
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      const released = releasePreview();
      if (!savingRef.current) {
        mediaOutputRef.current?.release();
        cancelNative(released);
      }
    };
  }, []);

  // Le clavier entre dans la fenêtre et y reste : dessous, un autre outil remplacerait la prise. À chaque
  // étape, le bouton actif a pu disparaître avec la précédente.
  useEffect(() => {
    const box = boxRef.current;
    if (!question && !box?.contains?.(document.activeElement)) box?.focus?.({ preventScroll: true });
  }, [phase, question]);

  // Nom de l'histoire prêt à être tapé, sans prendre le clavier à la question.
  useEffect(() => {
    if (phase === 'preview' && !question && defaultStoryName) nameInputRef.current?.focus();
  }, [phase, question]);

  // Pendant l'écriture, Escape reste capturé par cette modale mais ne la ferme
  // pas : il ne doit pas atteindre une surface située dessous. Une touche maintenue ne compte qu'une fois.
  useEscapeKey(true, (event) => { if (!event?.repeat) handleClose(); });

  // Abandonne la prise en cours ou en attente (journal ou FLAC) ; sans effet s'il n'y en a pas.
  // `released` : libération du lecteur d'aperçu en cours ; le FLAC n'est supprimé qu'une fois le
  // décodeur du moteur arrêté (sous Windows, un fichier ouvert ne se supprime pas).
  // Sans libération fournie, l'abandon se range derrière l'abandon ou la libération encore en vol
  // (démontage juste après « Fermer », fin ou erreur de lecture).
  function cancelNative(released = null) {
    takeSessionRef.current = null;
    const after = released ?? discardRef.current ?? releasingRef.current;
    if (!after) {
      void cancelTake();
      return;
    }
    const discard = after.then(() => cancelTake()).catch(() => {});
    discardRef.current = discard;
    void discard.finally(() => { if (discardRef.current === discard) discardRef.current = null; });
  }

  function handleClose() {
    if (phase === 'saving') return;
    // eslint-disable-next-line i18next/no-literal-string -- geste interne, jamais affiché
    if (holdsTake && capturedSeconds >= DISCARD_QUESTION_SECONDS) setQuestion('close');
    else close();
  }

  function handleRetry() {
    // eslint-disable-next-line i18next/no-literal-string -- geste interne, jamais affiché
    if (capturedSeconds >= DISCARD_QUESTION_SECONDS) setQuestion('retry');
    else retry();
  }

  function answerQuestion(choice) {
    setQuestion(null);
    if (choice !== 'discard') return;
    if (question === 'retry') retry();
    else close();
  }

  function close() {
    closedRef.current = true;
    mediaOutputRef.current?.release();
    cancelNative(releasePreview());
    onClose?.();
  }

  function handleNativeEvent(event) {
    if (event.kind === 'progress') {
      setProgress({ samples: event.samples, sampleRate: event.sampleRate, silent: event.silent, clipping: event.clipping });
    } else if (event.kind === 'interrupted') {
      // La prise s'est arrêtée d'elle-même (micro débranché, veille, disque plein…) :
      // ce qui est enregistré est finalisé comme après un arrêt volontaire.
      void stopRecording();
    }
  }

  async function startRecording() {
    const session = {};
    takeSessionRef.current = session;
    try {
      // Arrêt effectif de tout son avant la capture : l'aperçu précédent, puis chaque lecteur actif
      // (champ, atelier…) ; l'abandon de la prise précédente part avant le départ de la nouvelle.
      // Sans rien à attendre, aucun tour de plus avant le départ.
      const released = releasePreview() ?? releasingRef.current;
      if (released) await released;
      if (discardRef.current) await discardRef.current;
      const silenced = playbackArbiter.stopAll();
      if (silenced) await silenced;
      if (closedRef.current || takeSessionRef.current !== session) return;
      mediaOutputRef.current?.release();
      mediaOutputRef.current = beginProjectMediaOutput(mediaStorage ?? { root: workspaceDir, ephemeral: true });
      const output = await mediaOutputRef.current.arguments();
      await startTake(output, (event) => {
        if (takeSessionRef.current === session) handleNativeEvent(event);
      });
      if (closedRef.current || takeSessionRef.current !== session) {
        cancelNative();
        return;
      }
      setProgress({ samples: 0, sampleRate: 0, silent: false, clipping: false });
      setPaused(false);
      setPhase('recording');
    } catch (e) {
      mediaOutputRef.current?.release();
      if (closedRef.current) return;
      setError({ userMessage: e });
      setPhase('error');
    }
  }

  async function togglePause(event) {
    // Le second clic d'un double clic tomberait sur l'autre geste, au même endroit.
    if (event?.detail > 1 || pausingRef.current || stoppingRef.current) return;
    const session = takeSessionRef.current;
    pausingRef.current = true;
    try {
      await setTakePaused(!paused);
      if (takeSessionRef.current === session) setPaused(!paused);
    } catch {
      // Prise déjà finie côté moteur : son arrêt arrive par l'interruption, rien n'a changé ici.
    } finally {
      pausingRef.current = false;
    }
  }

  async function stopRecording() {
    if (stoppingRef.current || closedRef.current) return;
    stoppingRef.current = true;
    setPhase('finishing');
    try {
      const stopped = await stopTake();
      if (closedRef.current) return;
      setTake(stopped);
      setInterruption(stopped.interruption ?? null);
      setPhase('preview');
    } catch (e) {
      if (closedRef.current) return;
      mediaOutputRef.current?.release();
      setError({ userMessage: e });
      setPhase('error');
    } finally {
      stoppingRef.current = false;
    }
  }

  function previewFailed(error) {
    setPreviewStatus('error');
    setPreviewError({ key: 'media:record.preview.failed', params: { detail: describeAudioError(error) } });
  }

  function playPreview() {
    if (!previewPath) return;
    setPreviewError(null);
    try {
      let a = audioRef.current;
      if (!a) {
        a = createRoutedAudioPlayer(USAGE_RECORDING, { path: previewPath }, duration > 0 ? { durationSeconds: duration } : {});
        const current = () => audioRef.current === a;
        a.onplay = () => { if (current()) setPreviewStatus('playing'); };
        a.onpause = () => { if (current()) setPreviewStatus('paused'); };
        a.ontimeupdate = () => { if (current()) setPreviewPosition(a.currentTime); };
        a.onended = () => {
          if (!current()) return;
          void releasePreview();
          setPreviewPosition(duration);
          setPreviewStatus('ended');
        };
        // Le lecteur natif signale ses échecs (fichier illisible, sortie absente) par `error`, une fois.
        a.onerror = (event) => {
          if (!current()) return;
          void releasePreview();
          previewFailed(event?.error ?? a.error);
        };
        audioRef.current = a;
      }
      setPreviewStatus('loading');
      void Promise.resolve(a.play()).then(() => {
        // Geste annulé sans son (prise reprise ailleurs) : le bouton redevient disponible.
        if (audioRef.current === a && a.paused) {
          setPreviewStatus((status) => (status === 'loading' ? (a.currentTime > 0 ? 'paused' : 'idle') : status));
        }
      }, (e) => {
        if (audioRef.current !== a) return;
        void releasePreview();
        previewFailed(e);
      });
    } catch (e) {
      void releasePreview();
      previewFailed(e);
    }
  }

  function pausePreview() {
    void audioRef.current?.pause();
  }

  // Libère le lecteur d'aperçu ; la promesse se résout quand le moteur a lâché le fichier.
  function releasePreview() {
    const a = audioRef.current;
    audioRef.current = null;
    if (!a) return null;
    const releasing = Promise.resolve(a.destroy?.()).catch(() => {});
    releasingRef.current = releasing;
    void releasing.finally(() => { if (releasingRef.current === releasing) releasingRef.current = null; });
    return releasing;
  }

  function retry() {
    // « Recommencer » : la prise écoutée disparaît tout de suite, pas au prochain départ.
    cancelNative(releasePreview());
    resetTake();
  }

  // Fenêtre prête pour une nouvelle prise ; ne supprime rien.
  function resetTake() {
    setTake(null);
    setInterruption(null);
    setProgress({ samples: 0, sampleRate: 0, silent: false, clipping: false });
    setPreviewPosition(0);
    setPreviewStatus('idle');
    setPreviewError(null);
    setCommitError(null);
    setCountdown(COUNTDOWN_SECONDS);
    setPhase('countdown');
  }

  async function confirm({ next = false } = {}) {
    if (!take || savingRef.current) return;
    setCommitError(null);
    setPhase('saving');
    savingRef.current = true;
    const output = mediaOutputRef.current;
    // L'histoire garde le titre saisi ; seul le fichier est nettoyé.
    const storyName = defaultStoryName ? recordingName.trim() || defaultStoryName : undefined;
    try {
      // Le moteur lâche le fichier avant qu'on le renomme.
      await (releasePreview() ?? releasingRef.current);
      // Le moteur renomme le FLAC déjà publié, sans écraser : le chemin rendu est le vrai.
      const path = await commitTake(takeFileName(storyName ? recordingFilePart(storyName, defaultStoryName) : recordingName));
      output?.release();
      if (closedRef.current) return;
      onSaved?.(path, { name: storyName, next });
      if (next) {
        // La prise validée est hors du moteur : remise à zéro sans abandon.
        takeSessionRef.current = null;
        setSavedName(storyName);
        setRecordingName('');
        resetTake();
      }
    } catch (e) {
      // Jamais vers un état dont la seule sortie supprime la prise : retour à l'aperçu. La
      // prise attend encore dans le dossier du projet : sa réservation reste tenue tant que
      // la modale est ouverte (Fermer et Recommencer la rendent).
      if (closedRef.current) {
        output?.release();
      } else {
        setCommitError({ userMessage: e, prefix: { key: 'media:record.write.failedPrefix' } });
        setPhase('preview');
        setPreviewStatus('idle');
      }
    } finally {
      savingRef.current = false;
    }
  }

  function formatDuration(s) {
    return `${Math.floor(s / 60).toString().padStart(2, '0')}:${(s % 60).toString().padStart(2, '0')}`;
  }

  return (
    <div className="modal-overlay">
      <div ref={boxRef} className="modal-box record-modal" tabIndex={-1} onKeyDown={cycleFocus} onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t('media:record.title')}</span>
          <Button variant="icon" className="modal-close" onClick={handleClose} disabled={phase === 'saving'}>×</Button>
        </div>

        <div className="record-body">
          {savedName && (phase === 'countdown' || phase === 'recording') && (
            <div className="record-hint record-saved" role="status">{t('media:record.story.saved', { name: savedName })}</div>
          )}
          {phase === 'countdown' && (
            <>
              <div className="record-countdown">{countdown}</div>
              <div className="record-hint">{t('media:record.countdown.hint')}</div>
            </>
          )}

          {phase === 'recording' && (
            <>
              <div className={paused ? 'record-pulse is-paused' : 'record-pulse'} />
              <div className="record-timer">{formatDuration(Math.floor(elapsed))}</div>
              {paused && <div className="record-hint" role="status">{t('media:record.paused.hint')}</div>}
              {!paused && (progress.clipping || progress.silent) && (
                <div className="record-hint" role="status">
                  {progress.silent ? t('media:record.silent.hint') : t('media:record.clipping.hint')}
                </div>
              )}
              <div className="record-actions">
                <Button onClick={togglePause}>{paused ? t('media:record.preview.resume') : t('media:record.preview.pause')}</Button>
                <Button variant="danger" onClick={stopRecording}>{t('media:record.stop.action')}</Button>
              </div>
            </>
          )}

          {phase === 'preview' && (
            <>
              <div className="record-preview-icon">
                <Mic className="record-preview-icon-svg" strokeWidth={2} absoluteStrokeWidth />
              </div>
              <div className="record-hint">{t('media:record.duration.label', { duration: formatDuration(Math.floor(duration)) })}</div>
              {interruption && <div className="record-hint" role="status">{presentStoredError({ userMessage: interruption })}</div>}
              {previewStatus !== 'idle' && previewStatus !== 'error' && (
                <div className="record-hint" role="status">
                  {previewStatus === 'loading' && t('media:record.preview.loading')}
                  {previewStatus === 'playing' && t('media:record.preview.playing', { position: formatDuration(Math.floor(previewPosition)), duration: formatDuration(Math.floor(duration)) })}
                  {previewStatus === 'paused' && t('media:record.preview.paused', { position: formatDuration(Math.floor(previewPosition)) })}
                  {previewStatus === 'ended' && t('media:record.preview.ended')}
                </div>
              )}
              {commitError && <div className="record-hint" role="alert" style={{ color: '#E24B4A' }}>{presentStoredError(commitError)}</div>}
              {previewError && <div className="record-hint" role="alert" style={{ color: '#E24B4A' }}>{presentMedia(previewError)}</div>}
              {defaultStoryName && <label className="field-label record-name-label" htmlFor="record-story-name">{t('media:record.story.name')}</label>}
              <div className="record-name-field">
                <input
                  ref={nameInputRef}
                  id={defaultStoryName ? 'record-story-name' : undefined}
                  className="record-name-input"
                  value={recordingName}
                  onChange={(e) => { setRecordingName(e.target.value); setCommitError(null); }}
                  placeholder={defaultStoryName || t('media:record.name.placeholder')}
                  spellCheck={false}
                />
                {!defaultStoryName && <span className="record-name-ext">.flac</span>}
              </div>
              <div className="record-actions">
                <Button onClick={playPreview} disabled={!previewPath || previewStatus === 'loading' || previewStatus === 'playing'}>
                  {previewStatus === 'paused' ? t('media:record.preview.resume') : t('media:record.preview.listen')}
                </Button>
                <Button onClick={pausePreview} disabled={previewStatus !== 'playing'}>{t('media:record.preview.pause')}</Button>
                <Button onClick={handleRetry}>{t('media:record.retry.action')}</Button>
                <Button variant="primary" onClick={() => confirm()}>{t('media:record.use.action')}</Button>
                {defaultStoryName && <Button onClick={() => confirm({ next: true })}>{t('media:record.useNext.action')}</Button>}
              </div>
            </>
          )}

          {(phase === 'saving' || phase === 'finishing') && (
            <div className="record-hint">{t('media:record.saving.progress')}</div>
          )}

          {phase === 'error' && (
            <>
              <div className="record-hint" role="alert" style={{ color: '#E24B4A' }}>{presentStoredError(error)}</div>
              <Button onClick={handleClose}>{t('common:dialog.close.label')}</Button>
            </>
          )}
        </div>
        {/* Rendue ici plutôt que dans la file commune : la question part avec la fenêtre. */}
        {asking && (
          <Dialog
            entry={{
              id: 'record-discard',
              dialog: {
                variant: 'warning',
                title: t('media:record.discard.title'),
                message: t('media:record.duration.label', { duration: formatDuration(Math.floor(capturedSeconds)) }),
                actions: [
                  { value: 'keep', label: t('media:record.discard.keep'), kind: 'primary', autoFocus: true },
                  { value: 'discard', label: t('common:dialog.delete.label'), kind: 'danger-outline' },
                ],
              },
            }}
            onClose={(event) => { if (!event?.repeat) answerQuestion(); }}
            onAction={answerQuestion}
          />
        )}
      </div>
    </div>
  );
}
