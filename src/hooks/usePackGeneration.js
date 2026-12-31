import { invoke } from '@tauri-apps/api/core';
import { productionRef, translateProduction } from '../i18n/productionPresentation.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { getLastExportDir, saveLastExportDir } from './useFileDialog';
import { ensureExportsDir, projectToRustExport } from '../store/projectIO';
import { getGenerateErrors } from '../store/projectValidation';
import { mediaVerificationProblem, verifyMenuProduction } from '../store/production/mediaVerification.js';
import { hasConfirmedFreeExportName, hasExplicitExportPackName } from '../store/projectHelpers';
import { KEYS, read as readSetting } from '../store/persistentSettings';
import { logger } from '../utils/logger';
import { askImportedUuidRevision, OWN_PACK } from './importedUuidRevision';
import { captureProjectMediaJob } from '../store/projectMediaOutput';
import { HISTORY_TYPE, historyAction } from '../store/historyActions.js';
import { projectSessionGuard, refusalWhileReason } from '../store/projectScopedState.js';
import { useProjectScopedState } from './useProjectScopedState.js';
import { METADATA_SAVE_CLOSED, packTitleBarName } from '../store/packMetadataModel.js';

// Grappe « générer le pack » extraite d'AppContent : étape métadonnées
// (PackNameModal), gardes de validation (audit en cours puis erreurs bloquantes),
// résolution du dossier d'export et enfilement du job de génération dans la file
// de rendu.
//
// `importedPackPendingMetaRef` est PARTAGÉE avec useWorkSession : le hook la
// lit et la remet à false après confirmation des métadonnées ; ne pas en créer de
// copie locale.
export function usePackGeneration({
  store,
  onGenerated = null,
  renderQueue,
  pathAudit,
  pathAuditPending,
  workspaceDirRef,
  mediaStorageRef,
  importedPackPendingMetaRef,
  showErrorDialog,
  showChoiceDialog,
}) {
  // Le refus appartient à la session du projet : il disparaît à sa fermeture ou au projet suivant.
  const [generationRefusal, setGenerationRefusal] = useProjectScopedState(store.workEpochRef);
  // Le refus « vérification en cours » est masqué au rendu dès la fin de l'audit, puis oublié :
  // un audit suivant ne le fait pas réapparaître.
  useEffect(() => {
    if (!pathAuditPending && generationRefusal?.whileReason) setGenerationRefusal(null);
  }, [pathAuditPending, generationRefusal, setGenerationRefusal]);
  const [packMetadataOpen, setPackMetadataOpen] = useState(false);
  // Les deux gestes de la fiche sont stables : le bouton de
  // production du graphe ouvre cette fiche, et une identité qui change à chaque
  // rendu ferait reconstruire la commande de production — donc le raccourci et
  // le bouton — à chaque battement de l'export.
  const openPackMetadata = useCallback(() => setPackMetadataOpen(true), []);
  const closePackMetadata = useCallback(() => setPackMetadataOpen(false), []);
  // Premier envoi depuis un éditeur : la même fiche, en mode « envoi » (`{ title }` proposé), au lieu
  // d'une confirmation. L'envoi attend sa réponse : `{ title, changed }` une fois la fiche appliquée,
  // `null` si elle est annulée. La fermeture par les gestionnaires d'écriture n'est pas une annulation.
  const [sendRequest, setSendRequest] = useState(null);
  const sendAnswerRef = useRef(null);
  const answerSend = useCallback((answer) => {
    const resolve = sendAnswerRef.current;
    sendAnswerRef.current = null;
    setSendRequest(null);
    setPackMetadataOpen(false);
    resolve?.(answer);
  }, []);
  const requestSend = useCallback(({ title = '' } = {}) => new Promise((resolve) => {
    sendAnswerRef.current?.(null);
    sendAnswerRef.current = resolve;
    setSendRequest({ title });
    setPackMetadataOpen(true);
  }), []);
  const cancelSend = useCallback(() => answerSend(null), [answerSend]);
  // `save` est le gestionnaire de la fiche du projet (menus ou graphe), appelé sans générer : la fiche
  // s'écrit comme depuis « Générer le pack », en une étape annulable. Un refus du graphe (`kept`) laisse
  // la fiche ouverte avec sa raison, et l'envoi attend toujours.
  const completeSend = useCallback(async (draft, save) => {
    const before = store.readProject();
    const decision = await save(draft);
    if (decision?.result && decision.result !== METADATA_SAVE_CLOSED) return decision;
    answerSend({ title: String(draft?.title ?? '').trim(), changed: store.readProject() !== before });
    return decision;
  }, [store, answerSend]);

  async function resolveDefaultExportDir() {
    // Avant le premier enregistrement, ne jamais proposer le dossier de la
    // session de cache ni un ancien choix sans rapport avec le projet courant.
    let defaultPath = store.savePath ? getLastExportDir() : undefined;
    if (!defaultPath) {
      const ws = workspaceDirRef.current || readSetting(KEYS.WORKSPACE_DIR, { defaultValue: '' });
      if (ws) {
        const exportsDir = await ensureExportsDir(ws);
        if (exportsDir) defaultPath = exportsDir;
      }
    }
    return defaultPath;
  }

  async function handleGenerate(projectOverride = null, { skipMetadata = false } = {}) {
    setGenerationRefusal(null);
    const sessionOpen = projectSessionGuard(store.workEpochRef);
    const projectForGeneration = projectOverride && !projectOverride?.preventDefault
      ? projectOverride
      : store.project;
    // Étape « métadonnées » avant de générer : on nomme/confirme le pack avant.
    // Un nom libre confirmé évite cette étape après réouverture. Dans la
    // session d'import, elle reste nécessaire pour le choix de l'UUID.
    // Le mode simple l'ouvre aussi si son nom d'export manque.
    const isPack = projectForGeneration.projectType === 'pack';
    const isSimple = projectForGeneration.projectType === 'simple';
    const needsMetadataStep = !skipMetadata && (!hasConfirmedFreeExportName(projectForGeneration) || importedPackPendingMetaRef.current) && (
      isPack
      || (isSimple && (!hasExplicitExportPackName(projectForGeneration) || importedPackPendingMetaRef.current))
    );
    if (needsMetadataStep) {
      setPackMetadataOpen(true);
      return;
    }
    if (pathAuditPending) {
      setGenerationRefusal({
        title: productionRef('production:generation.checking.title'),
        message: productionRef('production:generation.checking.message'),
        variant: 'warning',
        // Retiré dès que la vérification des médias est terminée : son motif a disparu.
        whileReason: true,
      });
      return;
    }
    const verification = await verifyMenuProduction(projectForGeneration, pathAudit);
    if (!sessionOpen()) return;
    if (verification.unverifiedPaths.length > 0) {
      setGenerationRefusal(mediaVerificationProblem());
      return;
    }
    const validationErrors = verification.errors;
    if (validationErrors.length > 0) {
      logger.warn(`generate:blocked count=${validationErrors.length}`);
      setGenerationRefusal({
        title: productionRef('production:generation.blocked.title'),
        message: productionRef('production:generation.blocked.message', { get errors() { return { messages: getGenerateErrors(projectForGeneration, verification.statusByPath), separator: '\n• ', data: true }; } }),
      });
      return;
    }
    const defaultPath = await resolveDefaultExportDir();
    const outputFolder = await openDialog({ directory: true, multiple: false, title: translateProduction('production:generation.folder.title'), defaultPath });
    if (!outputFolder) return;
    saveLastExportDir(outputFolder);
    logger.info(`generate:queued projectType=${projectForGeneration.projectType} name='${projectForGeneration.projectName}' outputFolder='${outputFolder}'`);
    // La copie sérialisée garde ses chemins d'origine jusqu'à la fin du rendu,
    // y compris pendant l'attente dans la file.
    let mediaOutput;
    try {
      mediaOutput = await captureProjectMediaJob({ ...mediaStorageRef.current, readOnly: true });
    } catch (error) {
      if (!sessionOpen()) return;
      showErrorDialog({
        title: productionRef('production:generation.blocked.title'),
        message: error,
      });
      return;
    }
    renderQueue.addJob({
      mediaOutput,
      ...(onGenerated ? { onGenerated } : {}),
      projectName: packTitleBarName(projectForGeneration.packMetadata?.title, projectForGeneration.projectName),
      savePath: store.savePath ?? null,
      projectJson: JSON.stringify(projectToRustExport(projectForGeneration)),
      outputFolder,
    });
  }

  async function handleSavePackMetadata(requestedDraft, { generate = false } = {}) {
    // La vignette catalogue n'est pas une métadonnée : elle est retirée du
    // brouillon et écrite à côté, dans les médias de la racine.
    const {
      catalogImage,
      harmonizeLoudness,
      silenceMode,
      leadingSilenceSec,
      trailingSilenceSec,
      ...draft
    } = requestedDraft ?? {};
    const catalogChanged = Object.hasOwn(requestedDraft ?? {}, 'catalogImage');
    const audioSettings = {};
    if (Object.hasOwn(requestedDraft ?? {}, 'harmonizeLoudness')) {
      audioSettings.harmonizeLoudness = harmonizeLoudness;
    }
    if (Object.hasOwn(requestedDraft ?? {}, 'silenceMode')) {
      audioSettings.silenceMode = silenceMode;
    }
    for (const [field, value] of [['leadingSilenceSec', leadingSilenceSec], ['trailingSilenceSec', trailingSilenceSec]]) {
      if (Object.hasOwn(requestedDraft ?? {}, field)) audioSettings[field] = value;
    }
    // Nouvelle révision d'un pack importé : la question est posée avant le
    // sélecteur de dossier de sortie.
    const effectiveDraft = generate && importedPackPendingMetaRef.current
      ? await askImportedUuidRevision(draft, showChoiceDialog, () => invoke('read_pack_identity_lock', { uuid: store.project.packMetadata?.uuid ?? '', officialProvenance: store.project.officialProvenance ?? 'unknown' }), importedPackPendingMetaRef.current === OWN_PACK)
      : draft;
    const nextPackMetadata = { ...(store.project.packMetadata ?? {}), ...effectiveDraft };
    const isSimple = store.project.projectType === 'simple';
    const nextTitle = String(effectiveDraft?.title ?? '').trim();
    const projectForAction = {
      ...store.project,
      packMetadata: nextPackMetadata,
      ...(isSimple && nextTitle ? { projectName: nextTitle } : {}),
      // Sans image propre, la vignette reprend l'image racine (`sameImage`).
      ...(catalogChanged ? {
        sameImage: !catalogImage,
        thumbnailImage: catalogImage || store.project.rootImage || null,
      } : {}),
      ...(Object.keys(audioSettings).length > 0 ? {
        globalOptions: { ...(store.project.globalOptions ?? {}), ...audioSettings },
      } : {}),
    };
    if (!generate) {
      store.setProject(projectForAction, { action: historyAction(HISTORY_TYPE.PACK_SHEET) });
      setPackMetadataOpen(false);
      return;
    }
    store.setProject(projectForAction, { action: historyAction(HISTORY_TYPE.PACK_SHEET) });
    setPackMetadataOpen(false);
    // L'utilisateur a confirmé les métadonnées : ne plus reforcer la modal.
    importedPackPendingMetaRef.current = false;
    // skipMetadata : on revient de la modale, on génère sans la rouvrir (évite la boucle).
    if (generate) await handleGenerate(projectForAction, { skipMetadata: true });
  }

  const packMetadata = useMemo(() => ({
    open: Boolean(packMetadataOpen),
    applyAudio(audio) {
      const project = store.readProject();
      store.setProject({ ...project, globalOptions: { ...project.globalOptions, ...audio } },
        { action: historyAction(HISTORY_TYPE.PACK_SHEET) });
    },
    openPackMetadata,
    close: closePackMetadata,
    send: sendRequest,
    requestSend,
    cancelSend,
    completeSend,
  }), [packMetadataOpen, openPackMetadata, closePackMetadata, store, sendRequest, requestSend, cancelSend, completeSend]);

  return {
    generationNotice: { refusal: refusalWhileReason(generationRefusal, pathAuditPending), onClose: () => setGenerationRefusal(null) },
    handleGenerate,
    handleSavePackMetadata,
    packMetadata,
  };
}
