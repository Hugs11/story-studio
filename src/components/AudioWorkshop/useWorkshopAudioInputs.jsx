// Boutons micro et voix du panneau Médias de l'atelier (§14.6) : mêmes fenêtres que la barre de la médiathèque
// (`RecordModal`, `GenerateVoiceModal`). La prise est ajoutée à la médiathèque puis ouverte dans la source ; la voix,
// générée par la file IA, s'ouvre dans la source quand elle arrive, si l'atelier est encore ouvert. Pendant l'attente,
// `waiting` (indicateur de l'en-tête) ; à l'arrivée, une notification.
import { lazy, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { playbackArbiter } from '../../audio/playbackArbiter.js';
import { useProjectContext } from '../../store/ProjectContext';
import { isTtsAvailable } from '../../store/xttsSettings';
import { renderDeferred } from '../renderDeferred';
import { arrivalNotice, settleWorkshopVoices, sourceItemOf, workshopVoiceTarget } from './workshopAudioInputs.js';

const RecordModal = lazy(() => import('../RecordModal/RecordModal')
  .then((module) => ({ default: module.RecordModal })));
const GenerateVoiceModal = lazy(() => import('../GenerateVoiceModal/GenerateVoiceModal')
  .then((module) => ({ default: module.GenerateVoiceModal })));
const LIBRARY_LABEL = { key: 'media:usage.label.library' };

/**
 * @param {object} options
 * @param {number|undefined} options.projectEpoch époque du travail à l'ouverture (sinon celle du contexte)
 * @param {(source: object) => void} options.onArrived le son arrivé : ouvert dans la source et montré dans le panneau
 * @param {(text: string) => void} [options.onNotice] notification de l'arrivée
 */
export function useWorkshopAudioInputs({ projectEpoch, onArrived, onNotice }) {
  const {
    workspaceDir, savePath, xttsSettings, xttsJobs, onUpdateXttsSettings, onQueueXttsGenerate, onMediaCreated, readWorkEpoch,
  } = useProjectContext() ?? {};
  const [tool, setTool] = useState(null);
  const [pending, setPending] = useState([]);
  const arrived = useRef(onArrived);
  const notice = useRef(onNotice);
  useEffect(() => { arrived.current = onArrived; notice.current = onNotice; }, [onArrived, onNotice]);
  // Époque figée à l'ouverture de l'atelier : un changement de projet pendant qu'il reste ouvert ne la déplace pas.
  const [epoch] = useState(() => projectEpoch ?? readWorkEpoch?.() ?? null);
  const canRecord = epoch != null && Boolean(workspaceDir);
  const canVoice = canRecord && isTtsAvailable(xttsSettings);

  useEffect(() => {
    if (!pending.length) return;
    const settled = settleWorkshopVoices(xttsJobs, pending, readWorkEpoch ? readWorkEpoch() : undefined);
    if (settled.pending.length !== pending.length) setPending(settled.pending);
    for (const path of settled.opened) {
      arrived.current?.(sourceItemOf(path));
      notice.current?.(arrivalNotice('voice', path));
    }
  }, [pending, xttsJobs, readWorkEpoch]);

  const close = () => setTool(null);
  const modal = tool ? createPortal(renderDeferred(tool === 'record' ? (
    <RecordModal
      workspaceDir={workspaceDir}
      onSaved={(path) => {
        onMediaCreated?.(path, { projectEpoch: epoch });
        close();
        arrived.current?.(sourceItemOf(path));
        notice.current?.(arrivalNotice('record', path));
      }}
      onClose={close}
    />
  ) : (
    <GenerateVoiceModal
      savePath={savePath}
      xttsSettings={xttsSettings}
      labelRef={LIBRARY_LABEL}
      initialText=""
      target={tool.target}
      onUpdateXttsSettings={onUpdateXttsSettings}
      onQueueGenerate={(job) => {
        setPending((current) => [...current, tool.target.workshopVoiceId]);
        return onQueueXttsGenerate?.(job);
      }}
      onClose={close}
    />
  )), document.body) : null;

  return {
    open: Boolean(tool),
    // Voix demandées depuis l'atelier et pas encore arrivées.
    waiting: pending.length,
    canRecord,
    canVoice,
    // Le son en cours (source, montage ou autre lecteur) s'arrête avant la prise du micro.
    record: () => { if (!canRecord) return; void playbackArbiter.stopAll(); setTool('record'); },
    voice: () => { if (canVoice) setTool({ target: workshopVoiceTarget(epoch, crypto.randomUUID()) }); },
    modal,
  };
}
