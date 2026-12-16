import { presentStoredError } from '../../i18n/userMessage.js';
import { presentMedia } from '../../i18n/mediaPresentation.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { useProjectContext } from '../../store/ProjectContext';
import { useState, useRef, useEffect } from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { Mic } from '../icons/LucideLocal';
import { Button } from '../common/Button';
import { beginProjectMediaOutput } from '../../store/projectMediaOutput';
import { createRoutedAudioPlayer, USAGE_RECORDING } from '../../audio/transportRouting';
import { playbackArbiter } from '../../audio/playbackArbiter';
import { describeAudioError } from '../../audio/nativeTransport';
import { cancelTake, commitTake, prepareTake, startTake, stopTake, takeFileName } from './recordingCommands';
import './RecordModal.css';

const COUNTDOWN_SECONDS = 3;

export function RecordModal({ workspaceDir, onSaved, onClose }) {
  const { t } = useMediaTranslation();
  const { mediaStorage } = useProjectContext();
  // countdown | recording | finishing | preview | saving | error
  const [phase, setPhase] = useState('countdown');
  const [countdown, setCountdown] = useState(COUNTDOWN_SECONDS);
  // Durée en échantillons, telle que le moteur natif l'écrit ; jamais un chronomètre d'interface.
  const [progress, setProgress] = useState({ samples: 0, sampleRate: 0, silent: false, clipping: false });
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
  const [recordingName, setRecordingName] = useState(() => {
    return `rec_${Date.now()}`;
  });

  const mediaOutputRef = useRef(null);
  const audioRef = useRef(null);
  const closedRef = useRef(false);
  const savingRef = useRef(false);
  const stoppingRef = useRef(false);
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

  // Pendant l'écriture, Escape reste capturé par cette modale mais ne la ferme
  // pas : il ne doit pas atteindre une surface située dessous.
  useEscapeKey(true, handleClose);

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
      setPhase('recording');
    } catch (e) {
      mediaOutputRef.current?.release();
      if (closedRef.current) return;
      setError({ userMessage: e });
      setPhase('error');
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
    setTake(null);
    setInterruption(null);
    setProgress({ samples: 0, sampleRate: 0, silent: false, clipping: false });
    setPreviewPosition(0);
    setPreviewStatus('idle');
    setPreviewError(null);
    setCountdown(COUNTDOWN_SECONDS);
    setPhase('countdown');
  }

  async function confirm() {
    if (!take || savingRef.current) return;
    setCommitError(null);
    setPhase('saving');
    savingRef.current = true;
    const output = mediaOutputRef.current;
    try {
      // Le moteur lâche le fichier avant qu'on le renomme.
      await (releasePreview() ?? releasingRef.current);
      // Le moteur renomme le FLAC déjà publié, sans écraser : le chemin rendu est le vrai.
      const path = await commitTake(takeFileName(recordingName));
      output?.release();
      if (!closedRef.current) onSaved?.(path);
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
      <div className="modal-box record-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <span>{t('media:record.title')}</span>
          <Button variant="icon" className="modal-close" onClick={handleClose} disabled={phase === 'saving'}>×</Button>
        </div>

        <div className="record-body">
          {phase === 'countdown' && (
            <>
              <div className="record-countdown">{countdown}</div>
              <div className="record-hint">{t('media:record.countdown.hint')}</div>
            </>
          )}

          {phase === 'recording' && (
            <>
              <div className="record-pulse" />
              <div className="record-timer">{formatDuration(Math.floor(elapsed))}</div>
              {(progress.clipping || progress.silent) && (
                <div className="record-hint" role="status">
                  {progress.silent ? t('media:record.silent.hint') : t('media:record.clipping.hint')}
                </div>
              )}
              <Button variant="danger" onClick={stopRecording}>{t('media:record.stop.action')}</Button>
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
              <div className="record-name-field">
                <input
                  className="record-name-input"
                  value={recordingName}
                  onChange={(e) => { setRecordingName(e.target.value); setCommitError(null); }}
                  placeholder={t('media:record.name.placeholder')}
                  spellCheck={false}
                />
                <span className="record-name-ext">.flac</span>
              </div>
              <div className="record-actions">
                <Button onClick={playPreview} disabled={!previewPath || previewStatus === 'loading' || previewStatus === 'playing'}>
                  {previewStatus === 'paused' ? t('media:record.preview.resume') : t('media:record.preview.listen')}
                </Button>
                <Button onClick={pausePreview} disabled={previewStatus !== 'playing'}>{t('media:record.preview.pause')}</Button>
                <Button onClick={retry}>{t('media:record.retry.action')}</Button>
                <Button variant="primary" onClick={confirm}>{t('media:record.use.action')}</Button>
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
      </div>
    </div>
  );
}
