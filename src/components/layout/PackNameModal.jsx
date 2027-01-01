import { suggestedPackTitle } from '../../store/packMetadataModel.js';
import { readPackIdentityLock } from '../../store/officialProvenance.js';
import { presentStoredError, presentUserMessage } from '../../i18n/userMessage.js';
import { TechnicalDetail } from '../common/UserMessage.jsx';
import { Trans } from 'react-i18next';
import { translateHome as t } from '../../i18n/homePresentation.js';
import { useHomeTranslation } from '../../i18n/useHomeTranslation.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { exists } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { CircleCheck, Image, Package, RotateCcw, TriangleAlert } from '../icons/LucideLocal';
import { Tooltip } from '../common/Tooltip';
import { Button } from '../common/Button';
import { Toggle } from '../common/Toggle';
import { ImageField } from '../editors/ImageField';
import { createPictogramDraftHolder } from '../../pictograms/pictogramDraftHolder.js';
import { PackAudioProcessingFields } from './PackAudioProcessingFields';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useBackdropClick } from '../../hooks/useBackdropClick.js';
import { useLocalFile } from '../../hooks/useLocalFile';
import { generateConventionName } from '../../utils/packConvention';
import {
  ARCHIVE_NAMING_CONVENTION,
  ARCHIVE_NAMING_FREE,
  advancedArchiveBaseName,
  archiveNamingFields,
} from '../../store/advancedExport/archiveName';
import { generateUuid } from '../../utils/uuid';
import { hasConfirmedFreeExportName, shouldPromptRegenerateImportedUuid } from '../../store/projectHelpers';
import { parsePackAudioEdgeSilenceOverride, readPackAudioEdgeSilenceOverrides, readPackAudioProcessing } from '../../config/audioProcessing';
import { initialLuniiName, parseLuniiName } from '../../store/luniiSendName.js';
import './PackNameModal.css';

// La fiche du pack, **commune aux deux éditeurs**.
//
// Elle écrit à deux endroits, et c'est la seule chose qu'il faut savoir en la
// lisant :
//
// - **le document** porte le titre, la version et la description. Côté graphe,
//   l'identité livrée est dans le contexte du document ; la vue de lecture les
//   expose et un **geste d'auteur** annulable les écrit. Côté Libre, ces valeurs
//   vivent dans l'enveloppe du projet.
// - **l'enveloppe du projet** porte l'âge minimum, l'auteur, le producteur, le
//   bonus et le mode de nommage. Ces cinq-là ne composent que le **nom du
//   fichier exporté** : ils n'entrent dans aucun pack, d'aucun côté. Les tenir
//   dans l'enveloppe ne crée donc aucune seconde vérité — il n'existe aucune
//   valeur du document qu'ils pourraient contredire.
//
// Côté graphe aussi, l'auteur peut nommer son pack par convention et y faire
// apparaître sa version, **sans y être contraint** : le défaut reste le nom
// libre, qui retombe sur le titre, pour ne poser sur son fichier aucun « 3+ »
// qu'il n'a pas saisi.
//
// Le choix du chemin d'écriture est fait par l'appelant ; la fiche ne connaît
// que `onSave`. Ce qu'elle ne comble toujours pas d'un repli : les compteurs
// d'un projet sans arbre, qui donneraient un zéro calculé là où rien n'est connu.

const AGE_CHIPS = ['2', '3', '6', '9', '12'];

function normalizeVersion(value) {
  const parsed = Number.parseInt(String(value || '').replace(/\D/g, ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function defaultDraft(packMetadata = {}) {
  return {
    title: '',
    author: '',
    version: 1,
    minAge: '',
    producer: '',
    bonus: '',
    description: '',
    uuid: '',
    originalUuid: '',
    namingMode: 'convention',
    legacyExportName: '',
    legacyName: '',
    ...packMetadata,
  };
}

// Champ du brouillon graphe qui porte le drapeau racine du mode nuit.
const NIGHT_MODE_FIELD = 'nightMode';

function normalizeDraft(draft) {
  const namingMode = draft.namingMode === 'legacy' ? 'legacy' : 'convention';
  return {
    ...draft,
    title: String(draft.title || '').trim(),
    author: String(draft.author || '').trim(),
    producer: String(draft.producer || '').trim(),
    bonus: String(draft.bonus || '').trim(),
    description: String(draft.description || '').trim(),
    uuid: String(draft.uuid || '').trim(),
    originalUuid: String(draft.originalUuid || '').trim(),
    minAge: String(draft.minAge ?? '').replace(/\D/g, ''),
    version: normalizeVersion(draft.version),
    namingMode,
  };
}

function countStats(project) {
  let stories = 0;
  let media = 0;

  function countMedia(...values) {
    for (const value of values) {
      if (typeof value === 'string' && value.trim()) media += 1;
    }
  }

  countMedia(project?.rootAudio, project?.rootImage, project?.thumbnailImage, project?.nightModeAudio);
  function walk(entries = []) {
    for (const entry of entries) {
      if (entry.type === 'story' || entry.type === 'zip') stories += 1;
      countMedia(entry.audio, entry.image, entry.itemAudio, entry.itemImage, entry.zipPath, entry.coverAudio, entry.coverImage);
      if (entry.type === 'menu') walk(entry.children || []);
    }
  }
  walk(project?.rootEntries || []);
  return { stories, media };
}

function filenameTokens(exportName) {
  if (!exportName) return [{ kind: 'empty', text: t('home:packName.filename.required'), insert: '' }];
  const tokens = [];
  let rest = String(exportName || '');
  const ageMatch = rest.match(/^(\d+\+\])/);
  if (ageMatch) {
    const value = ageMatch[1];
    tokens.push({ kind: 'age', text: value, insert: value.replace(/\]$/, '') });
    rest = rest.slice(value.length);
  }

  const authorIndex = rest.indexOf('[by_');
  const body = authorIndex === -1 ? rest : rest.slice(0, authorIndex);
  const byPart = authorIndex === -1 ? '' : rest.slice(authorIndex);
  if (body) tokens.push({ kind: 'title', text: body, insert: body.replace(/_/g, ' ') });

  if (byPart) {
    const versionMatch = byPart.match(/([_-]V\d+)$/i);
    const author = versionMatch ? byPart.slice(0, byPart.length - versionMatch[1].length) : byPart;
    if (author) tokens.push({ kind: 'author', text: author, insert: author.replace(/^\[by_/, '').replace(/_/g, ' ') });
    if (versionMatch) tokens.push({ kind: 'version', text: versionMatch[1], insert: versionMatch[1].replace(/[^\d]/g, '') });
  }

  tokens.push({ kind: 'ext', text: '.zip', insert: '' });
  return tokens;
}

export function PackNameModal({
  open,
  packMetadata = {},
  project = null,
  coverImage = null,
  // La vignette catalogue, éditable ici quand l'hôte la fournit : l'image
  // propre du catalogue (`null` si elle reprend l'image racine) et l'image
  // racine qu'elle reprend alors. Absentes, la couverture reste en lecture
  // seule — c'est le cas du funnel « Agréger des packs », qui a son étape image.
  catalogImage,
  fallbackImage = null,
  exportFolder = null,
  generateDisabled = false,
  embedded = false,
  promptRegenerateUuid = false,
  // Présent seulement pour un projet graphe : le brouillon lu dans le document,
  // la gouvernance de chaque champ et les compteurs de la structure.
  advanced = null,
  onSave,
  onSaveAndGenerate,
  primaryActionLabel = null,
  onDraftChange = null,
  // Premier envoi depuis un éditeur : la fiche se termine par « Envoyer sur la Lunii » au lieu de générer.
  // Rien n'est exporté : le nommage du fichier est masqué. Le titre devient le nom sur la Lunii ; proposé
  // depuis `sendTitle`, vide s'il n'est qu'un nom par défaut, et alors obligatoire.
  onSaveAndSend = null,
  sendTitle = '',
  onClose,
}) {
  const { t } = useHomeTranslation();
  const isAdvanced = !!advanced;
  const sendMode = typeof onSaveAndSend === 'function';
  // Côté graphe, l'UUID présenté est l'identité réellement utilisée à l'export.
  const governance = advanced?.governance ?? {};
  const [freeIdentityLocked, setFreeIdentityLocked] = useState(false);
  const [identityLockPending, setIdentityLockPending] = useState(!isAdvanced && open);
  const uuidLocked = isAdvanced ? !governance.uuid.editable : freeIdentityLocked;
  useEffect(() => {
    if (!open || isAdvanced) return;
    let cancelled = false;
    setIdentityLockPending(true);
    readPackIdentityLock(packMetadata?.uuid, project?.officialProvenance, invoke)
      .then((locked) => { if (!cancelled) setFreeIdentityLocked(locked); })
      .catch((error) => { if (!cancelled) { setFreeIdentityLocked(true); setNotice({ userMessage: error, codedOnly: true }); } })
      .finally(() => { if (!cancelled) setIdentityLockPending(false); });
    return () => { cancelled = true; };
  }, [open, isAdvanced, packMetadata?.uuid, project?.officialProvenance]);
  // Côté graphe, la fiche compose sa source des deux endroits : l'enveloppe du
  // projet pour le nommage, le document pour ce qu'il porte réellement. L'ordre
  // compte — le document est l'autorité sur le titre et la version, et une
  // valeur d'enveloppe ne doit jamais le recouvrir.
  const source = useMemo(
    () => (advanced ? { ...(packMetadata ?? {}), ...advanced.draft } : { ...packMetadata, title: suggestedPackTitle({ rootName: project?.rootName, packMetadata }) }),
    [advanced, packMetadata, project?.rootName],
  );
  // Le traitement demandé appartient au projet, pas aux métadonnées affichées
  // ici. La fiche ne fait que le brouillonner avec les autres changements :
  // Annuler ne touche donc jamais `globalOptions`.
  const audioEditable = !embedded && project != null;
  const audioSource = useMemo(
    () => ({ ...readPackAudioProcessing(project?.globalOptions), ...readPackAudioEdgeSilenceOverrides(project?.globalOptions) }),
    [project?.globalOptions?.harmonizeLoudness, project?.globalOptions?.silenceMode, project?.globalOptions?.leadingSilenceSec, project?.globalOptions?.trailingSilenceSec],
  );
  const [draft, setDraft] = useState(() => defaultDraft(source));
  const [audioDraft, setAudioDraft] = useState(() => audioSource);
  // Vrai dès que l'auteur a choisi lui-même un mode de nommage.
  //
  // Sans ce témoin, toucher un champ de la convention bascule la fiche en mode
  // convention — un raccourci qui écraserait un choix explicite. Le
  // comportement du Libre est donc conservé **exactement** pour qui ne touche
  // pas au réglage du mode.
  //
  // Un nom libre déjà saisi et appliqué compte comme ce choix : rouvrir la fiche
  // pour retoucher la description, le titre ou la version ne l'abandonne pas.
  const [namingChosen, setNamingChosen] = useState(() => hasConfirmedFreeExportName({ packMetadata: source }));
  const [saving, setSaving] = useState(null);
  const [notice, setNotice] = useState(null);
  const [collision, setCollision] = useState('unknown');
  // La vignette part avec le brouillon : elle n'est écrite qu'à « Appliquer ».
  const catalogEditable = catalogImage !== undefined;
  const [catalogDraft, setCatalogDraft] = useState(catalogImage ?? null);
  const shownCover = catalogEditable ? (catalogDraft || fallbackImage) : coverImage;
  const coverUrl = useLocalFile(catalogEditable ? null : shownCover);
  useEscapeKey(open && !embedded, onClose);
  const backdrop = useBackdropClick(onClose);

  // Pictogramme choisi pour la vignette : le PNG est prêt dans le projet, mais rien
  // n'est écrit dans le projet avant « Appliquer » ; les récents ne bougent qu'après son succès.
  const pictogramDraftRef = useRef(null);
  pictogramDraftRef.current ??= createPictogramDraftHolder({
    field: 'catalogImage',
    record: (key) => import('../../pictograms/preferences.js').then((m) => m.recordPictogramUse(key)),
  });
  function acceptPictogramDraft(prepared) {
    const path = pictogramDraftRef.current.accept(prepared);
    if (path) setCatalogDraft(path);
  }
  // Fiche fermée ou démontée : le choix en attente est oublié, sans récents.
  useEffect(() => {
    const holder = pictogramDraftRef.current;
    if (open) holder.open();
    else holder.close();
    return () => holder.close();
  }, [open]);

  // Le brouillon se resynchronise sur la **valeur** de sa source, pas sur son
  // identité. L'hôte reconstruit ces objets à chaque rendu, et un export en
  // cours fait battre l'hôte : se fier à l'identité effaçait la saisie en cours
  // à chaque progression. La signature ne change que si le document change
  // réellement — auquel cas reprendre ses valeurs est la bonne réponse.
  const sourceSignature = JSON.stringify({
    metadata: sendMode ? { ...(source ?? {}), title: initialLuniiName(sendTitle) } : (source ?? {}),
    audio: audioEditable ? audioSource : null,
  });
  const syncedSignatureRef = useRef(null);
  useEffect(() => {
    if (!open) {
      syncedSignatureRef.current = null;
      return;
    }
    if (syncedSignatureRef.current === sourceSignature) return;
    if (onDraftChange && syncedSignatureRef.current !== null) {
      syncedSignatureRef.current = sourceSignature;
      return;
    }
    syncedSignatureRef.current = sourceSignature;
    const parsedSource = JSON.parse(sourceSignature);
    setDraft(defaultDraft(parsedSource.metadata));
    setAudioDraft(parsedSource.audio ?? { ...readPackAudioProcessing(null), ...readPackAudioEdgeSilenceOverrides(null) });
    setCatalogDraft(catalogImage ?? null);
    pictogramDraftRef.current.discard();
    setNamingChosen(hasConfirmedFreeExportName({ packMetadata: parsedSource.metadata }));
    setSaving(null);
    setNotice(null);
    // La vignette n'est relue qu'avec la source : la reprendre à chaque rendu
    // effacerait le choix en cours, comme pour le reste du brouillon.
  }, [open, sourceSignature, onDraftChange]);

  const normalizedDraft = useMemo(() => normalizeDraft(draft), [draft]);
  const namingMode = normalizedDraft.namingMode;
  const showImportedUuidHint = !uuidLocked && promptRegenerateUuid
    && shouldPromptRegenerateImportedUuid(normalizedDraft);
  const exportName = useMemo(() => {
    // Côté graphe, l'aperçu passe par **le composeur que la production
    // appelle**. En tenir un second ici le ferait diverger, et la fiche
    // annoncerait un nom que le fichier ne porterait pas.
    if (isAdvanced) {
      return advancedArchiveBaseName({
        packMetadata: normalizedDraft,
        title: normalizedDraft.title,
        version: normalizedDraft.version,
      });
    }
    return normalizedDraft.namingMode === ARCHIVE_NAMING_FREE
      ? (normalizedDraft.legacyExportName || normalizedDraft.title)
      : generateConventionName(normalizedDraft);
  }, [isAdvanced, normalizedDraft]);
  const tokens = filenameTokens(exportName);
  const stats = useMemo(() => countStats(project), [project]);
  const hasExportName = namingMode === ARCHIVE_NAMING_FREE
    ? !!(normalizedDraft.legacyExportName || normalizedDraft.title)
    : !!normalizedDraft.title;
  const currentAge = String(draft.minAge ?? '').replace(/\D/g, '');
  const customAgeValue = AGE_CHIPS.includes(currentAge) ? '' : currentAge;

  useEffect(() => {
    // Les deux éditeurs composent un nom exporté : la recherche de
    // collision vaut donc des deux côtés. Elle reste **approximative** — le
    // moteur assainit encore ce nom, et suffixera de toute façon `-2` plutôt
    // que d'écraser un fichier.
    if (!open || !exportFolder || !exportName) {
      setCollision('unknown');
      return undefined;
    }
    let cancelled = false;
    const fullPath = `${exportFolder.replace(/[\\/]+$/, '')}/${exportName}.zip`;
    exists(fullPath)
      .then((found) => {
        if (!cancelled) setCollision(found ? 'collision' : 'free');
      })
      .catch(() => {
        if (!cancelled) setCollision('unknown');
      });
    return () => {
      cancelled = true;
    };
  }, [open, exportFolder, exportName]);

  if (!open) return null;

  // Les champs dont la saisie ne bascule pas la fiche en mode convention.
  // `uuid` y était déjà ; les deux autres s'y ajoutent parce que ce sont
  // précisément ceux du **nom libre** — les taper pour se voir renvoyer au mode
  // convention serait absurde. La liste reste sinon celle du Libre, sans
  // retrait : son comportement ne change pas.
  const NAMING_NEUTRAL_FIELDS = ['uuid', NIGHT_MODE_FIELD, 'namingMode', 'legacyExportName'];

  function updateField(field, value) {
    if (field === 'uuid' && (uuidLocked || identityLockPending)) return;
    const next = {
      ...draft,
      [field]: value,
      namingMode: namingChosen || NAMING_NEUTRAL_FIELDS.includes(field)
        ? draft.namingMode
        : ARCHIVE_NAMING_CONVENTION,
    };
    setDraft(next);
    onDraftChange?.(field === 'version' && !isAdvanced
      ? { ...next, version: normalizeVersion(value) }
      : next, field);
  }

  function chooseNamingMode(mode) {
    setNamingChosen(true);
    const next = { ...draft, namingMode: mode };
    setDraft(next);
    onDraftChange?.(next);
  }

  function regenerateUuid() {
    updateField('uuid', generateUuid());
  }

  function updateAge(value) {
    updateField('minAge', String(value || '').replace(/\D/g, ''));
  }

  function updateAudioField(field, value) {
    setAudioDraft((current) => ({ ...current, [field]: value }));
  }

  const audioDurationInvalid = audioEditable && ['leadingSilenceSec', 'trailingSilenceSec']
    .some((field) => parsePackAudioEdgeSilenceOverride(audioDraft[field]) === undefined);

  async function submit(kind) {
    if (audioDurationInvalid) return;
    // La proposition de régénération d'UUID (nouvelle révision d'un pack importé)
    // est gérée en amont de la génération dans App.jsx (handleSavePackMetadata),
    // via un dialogue in-app awaitable — pour qu'elle soit résolue AVANT l'ouverture
    // du sélecteur de dossier de sortie (dialogue natif OS qui passerait devant).
    // Côté graphe, le brouillon part **tel quel** : c'est `packMetadataModel`
    // qui compare au document et n'envoie que les champs réellement changés.
    // Le passer par le normaliseur Libre y poserait un âge et une version que
    // le document ne porte pas.
    const payload = isAdvanced
      ? {
          // Ce que porte le document, et que seul un geste d'auteur écrit.
          title: draft.title,
          description: draft.description,
          version: draft.version,
          uuid: draft.uuid,
          nightMode: !!draft.nightMode,
          // Ce qui ne compose que le nom du fichier, et vit dans l'enveloppe du
          // projet. Séparé du reste parce que l'appelant l'écrit autrement :
          // aucun geste, aucune entrée dans le pack.
          naming: archiveNamingFields(normalizeDraft(draft)),
        }
      : normalizeDraft(draft);
    // Le nom envoyé sur la Lunii est le titre nettoyé, des deux côtés.
    if (kind === 'send') payload.title = parseLuniiName(draft.title);
    // L'agrégateur réutilise cette fiche pour les champs de nommage, mais son
    // projet provisoire n'a pas encore de source ni de destination persistante
    // pour les réglages audio. Ils ne sont donc ni montrés ni envoyés ici.
    if (audioEditable) {
      payload.harmonizeLoudness = audioDraft.harmonizeLoudness;
      payload.silenceMode = audioDraft.silenceMode;
      payload.leadingSilenceSec = parsePackAudioEdgeSilenceOverride(audioDraft.leadingSilenceSec);
      payload.trailingSilenceSec = parsePackAudioEdgeSilenceOverride(audioDraft.trailingSilenceSec);
    }
    // La vignette ne part que si elle a changé : un enregistrement sans rapport
    // ne réécrit pas l'image du catalogue.
    if (catalogEditable && catalogDraft !== (catalogImage ?? null)) payload.catalogImage = catalogDraft;
    setSaving(kind);
    setNotice(null);
    // La validation prend en charge le pictogramme choisi : récents seulement après son succès.
    const pictogramChoice = pictogramDraftRef.current.submit();
    // Une graphie que les passerelles ne liraient pas est refusée ici, avec sa
    // raison, plutôt qu'à l'export. La fiche reste ouverte avec sa saisie.
    try {
      await invoke('check_pack_identity', { value: String(draft.uuid ?? ''), currentUuid: String(source.uuid ?? ''), officialProvenance: project?.officialProvenance ?? 'unknown' });
    } catch (error) {
      setNotice({ userMessage: error, codedOnly: true, suffix: { key: 'home:packName.uuid.refusalSuffix' } });
      setSaving(null);
      pictogramChoice.abort();
      return;
    }
    try {
      if (kind === 'generate') {
        const decision = await onSaveAndGenerate?.(payload);
        if (decision?.result === 'kept') pictogramChoice.abort();
        else pictogramChoice.settle(payload);
        return;
      }
      if (kind === 'send') {
        // Côté graphe, une demande tenue (export en cours…) laisse la fiche ouverte avec sa raison.
        const decision = await onSaveAndSend(payload);
        if (decision?.result === 'kept') {
          setNotice(decision.noticeRef ?? decision.notice);
          pictogramChoice.abort();
        } else pictogramChoice.settle(payload);
        return;
      }
      const decision = await onSave?.(payload);
      // Côté graphe, `onSave` rend sa décision : la fiche reste ouverte avec sa
      // saisie quand la demande n'a pas abouti, et dit pourquoi. Côté Libre,
      // rien n'est rendu et le comportement ne change pas.
      if (decision?.result === 'kept') {
        setNotice(decision.noticeRef ?? decision.notice);
        pictogramChoice.abort();
      } else pictogramChoice.settle(payload);
    } catch (error) {
      pictogramChoice.abort();
      setNotice({ userMessage: error, codedOnly: true });
    } finally {
      setSaving(null);
    }
  }

  const collisionText = collision === 'collision'
    ? t('home:packName.filename.collision')
    : collision === 'free'
      ? t('home:packName.filename.available')
      : exportFolder
        ? t('home:packName.filename.checking')
        : t('home:packName.filename.noFolder');
  const generateButtonDisabled = !!saving || audioDurationInvalid || !hasExportName || generateDisabled;
  // eslint-disable-next-line i18next/no-literal-string -- Identifiant technique de l'action de la fiche.
  const submitSend = () => submit('send');
  const sendButtonDisabled = !!saving || audioDurationInvalid || !parseLuniiName(draft.title) || generateDisabled;
  const sendButtonTooltip = audioDurationInvalid
    ? t('home:packName.generate.invalidSilence')
    : saving
      ? t('home:packName.generate.busy')
      : !parseLuniiName(draft.title)
        ? t('home:packName.send.missingTitle')
        : generateDisabled
          ? t('home:packName.send.blocked')
          : t('home:packName.send.hint');
  const generateButtonTooltip = audioDurationInvalid
    ? t('home:packName.generate.invalidSilence')
    : saving
    ? t('home:packName.generate.busy')
    : !hasExportName
      ? t('home:packName.generate.missingTitle')
      : generateDisabled
        ? t('home:packName.generate.blocked')
        : isAdvanced
          // Côté graphe, ce qui bloque est demandé au départ de la production,
          // sur le document courant : la fiche ne peut pas le promettre ici
          // sans tenir un second verdict.
          ? t('home:packName.generate.graphHint')
          : t('home:packName.generate.menuHint');

  const modalContent = (
    <div className={`pack-meta-modal${embedded ? ' pack-meta-modal--embedded' : ''}`} onClick={(event) => event.stopPropagation()}>
      <header className="pack-meta-header">
        <span className="pack-meta-header-icon"><Package className="chrome-icon" strokeWidth={2} absoluteStrokeWidth /></span>
        <div className="pack-meta-heading">
          <span className="pack-meta-eyebrow">{t('home:packName.header.title')}</span>
          <h2 title={(isAdvanced || sendMode ? draft.title : exportName) || undefined}>
            {(isAdvanced || sendMode ? draft.title : exportName) || t('home:packName.header.title')}
          </h2>
        </div>
        {!embedded && <Button variant="icon" className="modal-close pack-meta-close" onClick={onClose} aria-label={t('common:dialog.close.label')}>×</Button>}
      </header>

      <div className="pack-meta-body">
        {catalogEditable ? (
          <aside className="pack-meta-cover-panel pack-meta-cover-panel--editable">
            <span className="pack-meta-cover-label">{t('home:packName.cover.catalogLabel')}</span>
            <ImageField
              compact
              align="start"
              fieldId="root:thumbnailImage"
              file={shownCover}
              badge={t('home:packName.cover.catalogBadge')}
              formatHint={t('home:packName.cover.catalogHint')}
              onPick={setCatalogDraft}
              // Patte : le pictogramme part dans le brouillon, comme une image choisie.
              pictogramTarget={{ draft: true, name: draft.title || t('home:packName.cover.catalogLabel') }}
              pictogramSuggestion={(live) => ({
                title: draft.title || '', neighbours: [], packLanguage: String(live?.packMetadata?.language ?? ''),
              })}
              onPictogramDraft={acceptPictogramDraft}
              // Retirer revient à l'image racine : il n'y a rien à retirer
              // tant que la vignette la reprend déjà.
              onClear={catalogDraft ? () => setCatalogDraft(null) : undefined}
            />
            <div className="pack-meta-cover-copy">
              <span>
                {catalogDraft
                  ? t('home:packName.cover.custom')
                  : fallbackImage
                    ? (isAdvanced ? t('home:packName.cover.entryFallback') : t('home:packName.cover.menuFallback'))
                    : t('home:packName.cover.emptyHint')}
              </span>
            </div>
            {audioEditable ? (
              <PackAudioProcessingFields values={audioDraft} onChange={updateAudioField} />
            ) : null}
          </aside>
        ) : (
          <aside className="pack-meta-cover-panel">
            <span className="pack-meta-cover-label">{t('home:packName.cover.label')}</span>
            <div className="pack-meta-cover">
              {coverUrl ? <img src={coverUrl} alt="" /> : <Image className="pack-meta-cover-empty" strokeWidth={1.7} absoluteStrokeWidth />}
            </div>
            <div className="pack-meta-cover-copy">
              <span>{coverUrl ? t('home:packName.cover.library') : t('home:packName.cover.missing')}</span>
              <small>{t('home:packName.cover.readOnly')}</small>
            </div>
            {audioEditable ? (
              <PackAudioProcessingFields values={audioDraft} onChange={updateAudioField} />
            ) : null}
          </aside>
        )}

        <section className="pack-meta-form">
          <div className="pack-meta-field-row">
            <label>{t('home:packName.title.label')}</label>
            <input className="pack-meta-input" value={draft.title || ''} onChange={(event) => updateField('title', event.target.value)} placeholder={t('home:packName.title.placeholder')} />
          </div>

          {/* Le nommage du fichier exporté : sans objet pour un envoi sur la Lunii. */}
          {sendMode ? null : <>
          {/* Le mode de nommage, offert des deux côtés. C'est lui
              qui rend les quatre combinaisons atteignables : nommer par
              convention ou librement, croisé avec versionner ou non. */}
          <div className="pack-meta-field-row">
            <label>{t('home:packName.filename.label')}</label>
            <div className="pack-meta-naming-modes" role="group" aria-label={t('home:packName.filename.modeLabel')}>
              <button
                type="button"
                className={`pack-meta-age-chip ${namingMode === ARCHIVE_NAMING_CONVENTION ? 'is-active' : ''}`}
                onClick={() => chooseNamingMode(ARCHIVE_NAMING_CONVENTION)}
              >{t('home:packName.filename.convention')}</button>
              <button
                type="button"
                className={`pack-meta-age-chip ${namingMode === ARCHIVE_NAMING_FREE ? 'is-active' : ''}`}
                onClick={() => chooseNamingMode(ARCHIVE_NAMING_FREE)}
              >{t('home:packName.filename.free')}</button>
            </div>
          </div>

          {namingMode === ARCHIVE_NAMING_FREE ? (
            <div className="pack-meta-field-row">
              <label>{t('home:packName.filename.free')}</label>
              <input
                className="pack-meta-input"
                value={draft.legacyExportName || ''}
                onChange={(event) => updateField('legacyExportName', event.target.value)}
                placeholder={draft.title ? t('home:packName.filename.defaultPlaceholder', { title: draft.title }) : t('home:packName.filename.placeholder')}
              />
            </div>
          ) : (
            <>
          <div className="pack-meta-field-row">
            <label>{t('home:packName.age.label')}</label>
            <div className="pack-meta-age-control">
              <div className="pack-meta-age-chips" role="group" aria-label={t('home:packName.age.presets')}>
                {AGE_CHIPS.map((age) => (
                  <button
                    key={age}
                    type="button"
                    className={`pack-meta-age-chip ${currentAge === age ? 'is-active' : ''}`}
                    aria-pressed={currentAge === age}
                    onClick={() => updateAge(currentAge === age ? '' : age)}
                  >
                    {age}+
                  </button>
                ))}
              </div>
              <div className={`pack-meta-age-custom ${customAgeValue ? 'is-active' : ''}`}>
                <span>{t('home:packName.age.other')}</span>
                <div className="pack-meta-age-custom-value">
                  <input
                    className="pack-meta-input pack-meta-age-other"
                    value={customAgeValue}
                    onChange={(event) => updateAge(event.target.value)}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    aria-label={t('home:packName.age.custom')}
                    placeholder="5"
                  />
                  <span aria-hidden="true">+</span>
                </div>
              </div>
            </div>
          </div>

          <div className="pack-meta-field-row">
            <label>{t('home:packName.author.label')}</label>
            <input className="pack-meta-input" value={draft.author || ''} onChange={(event) => updateField('author', event.target.value)} placeholder={t('home:packName.author.placeholder')} />
          </div>

          <div className="pack-meta-field-row">
            <label>{t('home:packName.producer.label')} <span>{t('home:packName.field.optional')}</span></label>
            <input className="pack-meta-input" value={draft.producer || ''} onChange={(event) => updateField('producer', event.target.value)} placeholder={t('home:packName.producer.placeholder')} />
          </div>

          <div className="pack-meta-field-row">
            <label>{t('home:packName.bonus.label')} <span>{t('home:packName.field.optional')}</span></label>
            <input className="pack-meta-input" value={draft.bonus || ''} onChange={(event) => updateField('bonus', event.target.value)} placeholder={t('home:packName.bonus.placeholder')} />
          </div>
            </>
          )}

          </>}

          {/* La version entre dans le pack — c'est le document qui la porte —
              **et** dans le nom de convention. Elle n'appartient donc pas au
              bloc du mode de nommage : elle reste visible quel que soit le
              mode. */}
          <div className="pack-meta-field-row">
            <label>{t('home:packName.version.label')}</label>
            {isAdvanced ? (
              <div className="pack-meta-uuid-control">
                <input
                  className="pack-meta-input pack-meta-version-input"
                  type="number"
                  min="1"
                  value={draft.version ?? ''}
                  readOnly={!governance.version.editable}
                  disabled={!governance.version.editable}
                  placeholder={t('home:packName.version.placeholder')}
                  onChange={(event) => updateField('version', event.target.value)}
                />
                {governance.version.reason ? (
                  <span className="pack-meta-uuid-hint">{governance.version.reason}</span>
                ) : null}
              </div>
            ) : (
              <input className="pack-meta-input pack-meta-version-input" type="number" min="1"
                value={draft.version ?? 1}
                onChange={(event) => updateField('version', event.target.value)}
                onBlur={() => setDraft(current => ({ ...current, version: normalizeVersion(current.version) }))}
                onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
              />
            )}
          </div>

          <div className="pack-meta-field-row is-textarea">
            <label>{t('home:packName.description.label')} <span>{t('home:packName.description.annotation')}</span></label>
            <textarea className="pack-meta-input pack-meta-textarea" value={draft.description || ''} onChange={(event) => updateField('description', event.target.value)} rows={3} placeholder={t('home:packName.description.placeholder')} />
          </div>

          <div className="pack-meta-field-row">
            <label>{t('home:packName.uuid.label')}</label>
            <Tooltip text={t('home:packName.uuid.officialLocked')} disabled={!uuidLocked} asChild wrap>
            <div className="pack-meta-uuid-control">
              <input
                className="pack-meta-input pack-meta-uuid-input"
                value={draft.uuid || ''}
                onChange={(event) => updateField('uuid', event.target.value)}
                readOnly={uuidLocked || identityLockPending}
                style={uuidLocked ? { pointerEvents: 'none' } : undefined}
                disabled={uuidLocked || identityLockPending}
                placeholder={t('home:packName.uuid.label')}
              />
              {/* La même action est offerte dans les deux éditeurs. */}
              {uuidLocked || identityLockPending ? null : (
                <Tooltip text={t('home:packName.uuid.regenerate')} wrap>
                  <Button variant="icon" className="pack-meta-uuid-button" onClick={regenerateUuid} aria-label={t('home:packName.uuid.regenerate')}>
                    <RotateCcw className="chrome-icon" strokeWidth={2} absoluteStrokeWidth />
                  </Button>
                </Tooltip>
              )}
            </div>
            </Tooltip>
          </div>
          {!uuidLocked ? <div className="pack-meta-field-row">
            <span />
            <p className="pack-meta-uuid-hint">{t('home:packName.uuid.help')}</p>
          </div> : null}
          {showImportedUuidHint ? (
            <div className="pack-meta-field-row">
              <span />
              <p className="pack-meta-uuid-hint">{t('home:packName.uuid.importedHint')}</p>
            </div>
          ) : null}
          {isAdvanced ? (
            <div className="pack-meta-field-row">
              <label>{t('home:packName.nightMode.label')}</label>
              <div className="pack-meta-night-control">
                <Toggle
                  on={!!draft.nightMode}
                  onChange={(next) => updateField(NIGHT_MODE_FIELD, next)}
                  ariaLabel={t('home:packName.nightMode.label')}
                />
                <p className="pack-meta-field-hint">{t('home:packName.nightMode.help')}</p>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      {sendMode ? null : <div className="pack-meta-preview">
        <div className="pack-meta-preview-head">
          <span className="pack-meta-preview-label">{t('home:packName.filename.previewLabel')}</span>
          {!embedded && <div className={`pack-meta-status is-${collision}`}>
            {collision === 'collision' ? <TriangleAlert className="chrome-icon" strokeWidth={2} absoluteStrokeWidth /> : <CircleCheck className="chrome-icon" strokeWidth={2} absoluteStrokeWidth />}
            <span>{collisionText}</span>
          </div>}
        </div>
        {/* Le nom reste un aperçu : le moteur l'assainit et peut ajouter -2. */}
        <div className="pack-meta-filename" title={exportName ? `${exportName}.zip` : ''}>
          {tokens.map((token, index) => (
            <span key={`${token.kind}-${index}-${token.text}`} className={`pack-meta-token is-${token.kind}`}>{token.text}</span>
          ))}
        </div>
      </div>}

      <footer className="pack-meta-footer">
        {/* Les compteurs comptent ce que **cette** structure porte. Un projet
            graphe n'a pas d'arbre : y compter des histoires afficherait zéro
            pour la mauvaise raison. */}
        {isAdvanced ? (
          <div className="pack-meta-summary">
            {advanced.counters ? (
              <>
                <Trans i18nKey="home:packName.count.screens" count={advanced.counters.stages} components={{ strong: <strong /> }} />
                <span>
                  {t('home:packName.count.actions', { count: advanced.counters.actions })}
                  {' · '}
                  {t('home:packName.count.options', { count: advanced.counters.options })}
                  {' · '}
                  {t('home:packName.count.media', { count: advanced.counters.media })}
                </span>
              </>
            ) : (
              <span>{t('home:packName.structure.loading')}</span>
            )}
          </div>
        ) : (
          <div className="pack-meta-summary">
            {embedded
              ? <strong>{t('home:aggregate.count.packs', { count: stats.stories })}</strong>
              : <Trans i18nKey="home:packName.count.stories" count={stats.stories} components={{ strong: <strong /> }} />}
            <span>{t('home:packName.count.media', { count: stats.media })}</span>
          </div>
        )}
        {notice ? (
          <p className="pack-meta-notice" role="status" aria-live="polite">{presentStoredError(notice)}<TechnicalDetail value={notice?.userMessage ? presentUserMessage(notice.userMessage).technicalDetail : ''} /></p>
        ) : null}
        <div className="pack-meta-actions">
          <Button onClick={onClose} disabled={saving}>{embedded ? t('home:funnel.footer.back') : t('common:dialog.cancel.label')}</Button>
          {!embedded && !sendMode && <Button
            onClick={() => submit('save')}
            disabled={!!saving || audioDurationInvalid}
          >
            {saving === 'save' ? t('home:packName.save.applying') : t('home:packName.save.apply')}
          </Button>}
          {/* Ce bouton est là **des deux côtés** : la fiche est la première
              étape du parcours de fabrication. Ce qui bloque est
              demandé juste après, au départ de la production. */}
          {sendMode ? (
            <Tooltip text={sendButtonTooltip} wrap>
              <Button
                variant="primary"
                className="pack-meta-send"
                onClick={submitSend}
                disabled={sendButtonDisabled}
              >
                {saving === 'send' ? t('home:packName.generate.preparing') : t('home:packName.send.action')}
              </Button>
            </Tooltip>
          ) : (
          <Tooltip text={generateButtonTooltip} disabled={!!primaryActionLabel && !generateButtonDisabled} wrap>
            <Button
              variant="primary"
              onClick={() => submit('generate')}
              disabled={generateButtonDisabled}
              aria-label={primaryActionLabel || generateButtonTooltip}
            >
              {saving === 'generate' ? t('home:packName.generate.preparing') : primaryActionLabel || t('home:packName.generate.action')}
            </Button>
          </Tooltip>
          )}
        </div>
      </footer>
    </div>
  );

  if (embedded) return modalContent;

  return (
    <div className="modal-overlay pack-meta-overlay" {...backdrop}>
      {modalContent}
    </div>
  );
}
