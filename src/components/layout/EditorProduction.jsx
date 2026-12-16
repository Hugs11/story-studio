// La commande de production des trois éditeurs et sa destination : « Dossier »
// (générer le pack, comme toujours) ou une Lunii branchée et prête, par son nom.
// Sans Lunii prête, rien ne change : la pastille de la Lunii et « Générer le pack ».
// L'envoi prend la route du Catalogue (même file, même commande, même bilan).
import { EditorReplacementNotice } from './EditorReplacementNotice.jsx';
import { useEditorLuniiMirror } from '../../hooks/useEditorLuniiMirror.js';
import { useLuniiGestures } from '../../hooks/useLuniiGestures.js';
import { useLuniiReplacement } from '../../hooks/useLuniiReplacement.js';
import { sendRefusal } from '../../store/catalogue/luniiSend.js';
import { useState, useSyncExternalStore } from 'react';
import { presentCommon, translateCommon as tc, useCommonTranslation } from '../../i18n/commonPresentation.js';
import { useEditorLuniiSend } from '../../hooks/useEditorLuniiSend.js';
import { useLuniiDevices } from '../../hooks/useLuniiDevices.js';
import { presentCatalogueError } from '../../store/catalogue/catalogueApi.js';
import { destinationChoice, editorDestination, sendButtonMode } from '../../store/editorDestination.js';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { Tooltip } from '../common/Tooltip.jsx';
import { Loader2, Package, Send } from '../icons/LucideLocal.jsx';
import { EditorLuniiStatus } from './EditorLuniiStatus.jsx';
import { parsePackAudioEdgeSilenceOverride, readPackAudioEdgeSilenceOverrides, readPackAudioProcessing } from '../../config/audioProcessing.js';
import { PackAudioProcessingFields } from './PackAudioProcessingFields.jsx';
import './PackNameModal.css';

/**
 * The update confirmation form: the audio processing only. An update keeps the title retained on the Lunii
 * (the engine's custom name), whatever the project says. A first send opens the pack sheet instead.
 */
function sendForm(t, project, { dirty }) {
  const audioInitial = { ...readPackAudioProcessing(project.globalOptions), ...readPackAudioEdgeSilenceOverrides(project.globalOptions) };
  return {
    initial: audioInitial,
    parse(draft) {
      const leadingSilenceSec = parsePackAudioEdgeSilenceOverride(draft.leadingSilenceSec);
      const trailingSilenceSec = parsePackAudioEdgeSilenceOverride(draft.trailingSilenceSec);
      if (leadingSilenceSec === undefined || trailingSilenceSec === undefined) return null;
      const audio = { ...draft, leadingSilenceSec, trailingSilenceSec };
      const changed = Object.keys(audioInitial).some(key => audio[key] !== audioInitial[key]);
      return changed ? { audio } : true;
    },
    render(draft, setDraft, parsed) {
      const edit = (field, value) => setDraft(current => ({ ...current, [field]: value }));
      return <div>
        {(dirty || Boolean(parsed?.audio)) && <div>{t('common:toolbar.sendLunii.saveNotice')}</div>}
        <PackAudioProcessingFields values={draft} onChange={edit} />
      </div>;
    },
  };
}

// Refusals that carry a text key: the unreadable signature of the story on the Lunii.
const REFUSAL_TEXTS = Object.freeze({
  'catalogue:lunii.replacement.unreadable': t => t('catalogue:lunii.replacement.unreadable'),
});

const icon = Icon => <Icon className="chrome-icon" aria-hidden="true" strokeWidth={2} absoluteStrokeWidth />;

function commandTitle(entry, label) {
  const titled = entry.shortcut ? tc('common:toolbar.shortcut.tooltip', { label, shortcut: entry.shortcut }) : label;
  return entry.available ? titled : tc('common:toolbar.command.unavailable', { label: titled, reason: presentCommon(entry.unavailableReason) });
}

/**
 * The destination chip and the main button. `generate` is the toolbar inventory entry:
 * its availability (« à corriger », checks in progress, export lock) holds the send too.
 */
export function EditorProduction({ generate, onGenerate, onOpenCatalogue, project, onSaveProject, packMetadata }) {
  const { t } = useCommonTranslation();
  const lunii = useLuniiDevices(undefined, { catalogue: false });
  const choice = useSyncExternalStore(destinationChoice.subscribe, destinationChoice.get, destinationChoice.get);
  const [pending, setPending] = useState(null);
  // A reserved device drops out of the available destinations during the transfer.
  const destination = pending?.destination ?? editorDestination(lunii.luniiDevices, lunii.activeLuniiId, choice);
  const gestures = useLuniiGestures(lunii);
  const confirm = useLuniiReplacement();
  const editorSend = useEditorLuniiSend({
    lunii, project, onSave: onSaveProject, applyAudio: packMetadata?.applyAudio,
    // A first send opens the pack sheet (« Envoyer sur la Lunii »); an update keeps its short confirmation.
    confirmReplacement: request => (request.mirror?.state === 'absent'
      ? packMetadata.requestSend({ title: request.title })
      : confirm({ ...request, form: sendForm(t, project, request) })),
  });
  // The send performs its own inspection. Do not compete for the device after saving.
  const mirror = useEditorLuniiMirror(pending ? null : destination.device, project);
  const busy = Boolean(pending?.queued);
  const toLunii = destination.kind === 'lunii';
  const name = toLunii ? destination.device.name || tc('catalogue:lunii.name') : null;
  const mode = sendButtonMode(project, mirror, destination.device);
  const block = toLunii ? sendRefusal(destination.device) : null;
  const label = busy
    ? (pending.update ? t('common:toolbar.sendLunii.updating') : t('common:toolbar.sendLunii.sending'))
    : pending ? pending.label
    : !toLunii ? generate?.label
    : mode === 'current' ? t('common:toolbar.sendLunii.current')
      : mode === 'saveAndUpdate' || mode === 'update' ? t('common:toolbar.sendLunii.update')
        : t('common:toolbar.sendLunii.send');
  const title = busy ? label : block ? presentCatalogueError({ code: block, params: {} }).message : !generate ? '' : toLunii
    ? (!generate.available ? commandTitle({ ...generate, shortcut: null }, label)
      : mode === 'current' || mode === 'update' || mode === 'saveAndUpdate' ? label : t('common:toolbar.sendLunii.sendTooltip', { name }))
    : commandTitle(generate, generate.label);
  async function sendNow() {
    const device = destination.device;
    setPending({ destination, label });
    try {
      await editorSend.send(device, update => setPending({ destination, queued: true, update }));
    } finally { setPending(null); }
  }
  const refusal = REFUSAL_TEXTS[editorSend.refusal?.key]
    ? { message: REFUSAL_TEXTS[editorSend.refusal.key](t) }
    : editorSend.refusal?.code === 'STORYTELLER_DEVICE_CHANGED'
    ? { message: t('catalogue:lunii.replacement.changed') }
    : editorSend.refusal ? presentCatalogueError(editorSend.refusal) : null;
  return <>
    <EditorReplacementNotice lunii={lunii} />
    <EditorLuniiStatus onEject={gestures.eject} onOpenCatalogue={onOpenCatalogue}
      destination={destination.targets.length ? destination : null} onChooseDestination={destinationChoice.set} mirror={mirror} />
    {/* Un seul bouton de production, au même rang et sous le même identifiant
        dans les éditeurs : `data-toolbar-id` reste celui de « Générer ». */}
    {generate ? (
      <div className="chrome-generate-split">
        <Tooltip text={title}>
          <button
            className={`chrome-toolbar-cta chrome-generate-main${toLunii ? ' is-lunii-send' : ''}`}
            data-toolbar-id={generate.id}
            data-destination={toLunii ? 'lunii' : 'folder'}
            onClick={toLunii ? sendNow : onGenerate}
            disabled={!generate.available || Boolean(pending) || Boolean(block) || (toLunii && mode === 'current')}
            aria-busy={busy || undefined}
            aria-label={title}
          >
            {busy ? <span className="validation-pill-spinner">{icon(Loader2)}</span> : icon(toLunii ? Send : Package)}
            <span className="chrome-generate-main-label">{label}</span>
          </button>
        </Tooltip>
      </div>
    ) : null}
    {/* Refus de l'envoi, hors de la zone de la Lunii : avertissement jusqu'au geste suivant (règle 4). */}
    <NotificationToast visible={Boolean(refusal)} severity="warning" title={refusal?.message}
      detail={refusal?.technicalDetail} longDetail resetKey={editorSend.refusal} onClose={editorSend.clearRefusal} />
  </>;
}
