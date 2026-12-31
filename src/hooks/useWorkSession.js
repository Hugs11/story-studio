import { installProjectAccess, releaseActiveProjectAccess, releaseProjectAccess, setActiveProjectModified, syncActiveProjectAccess } from '../store/projectSessionAccess.js';
import { presentStoredError, presentUserMessage } from '../i18n/userMessage.js';
import { useCommonTranslation } from '../i18n/commonPresentation.js';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { exists, remove } from '@tauri-apps/plugin-fs';
import { hasOpaqueAudioRecipes } from '../store/audioRecipes.js';
import {
  autoSaveEphemeralProject,
  collectLiveSessionDependencies,
  discardProjectAutosave,
  ensureWorkspaceDir,
  getWorkspaceDir,
  loadProjectFromPath,
  previewProjectFromPath,
} from '../store/projectIO';
import { isProjectWorthAutosaving } from '../store/autosaveDecision';
import { createWorkSnapshot, hasUnsavedWork } from '../store/projectHelpers';
import { collectSessionBoundReferences } from '../store/sessionMediaTriage';
import {
  acceptEphemeralSnapshotSeed,
  beginEphemeralSnapshotSeed,
  createEphemeralSnapshotSeedState,
  enqueueEphemeralSnapshotWrite,
  finishEphemeralSnapshotSeed,
  resetEphemeralSnapshotSeedState,
} from '../store/ephemeralSnapshotSeed';
import { logger } from '../utils/logger';
import { pathKey } from '../utils/fileUtils';
import { hasProjectMediaWriters, isProjectMediaOutputBusy, whenProjectMediaIdle } from '../store/projectMediaOutput';

const SESSION_RECOVERY_FILE = '.session-recovery.mbah';
// Un projet enregistré dépend de fichiers que l'inventaire ne sait pas lire :
// le dossier de session reste, protégé de la purge des 24 h. Le repère est posé
// côté Rust (la portée fs ne couvre pas les fichiers cachés sous Unix), qui
// vérifie aussi que le dossier est bien une session.
async function retainSessionFolder(dir) {
  if (!dir) return;
  try {
    await invoke('retain_session_workspace', { path: dir });
  } catch (error) {
    logger.error('session:retain-error', error);
  }
}

function joinLocalPath(dir, fileName) {
  if (!dir) return '';
  const trimmed = String(dir).replace(/[\\/]+$/, '');
  const sep = String(dir).includes('\\') ? '\\' : '/';
  return `${trimmed}${sep}${fileName}`;
}

// Machine à sessions de travail (persistance différée) : possède les états
// `sessionMode`/`sessionWorkspaceDir`, les refs éphémères, le snapshot anti-crash,
// les reprises après crash et toutes les transitions du cycle de vie (préparer,
// promouvoir, abandonner, nettoyer). Invariant central : seul ce hook décide qui
// nettoie le dossier de session éphémère, quand, et dans quel ordre.
export function useWorkSession({
  store,
  sdStore,
  xttsStore,
  showErrorDialog,
  showChoiceDialog,
  useWorkspaceForNewProjects,
  configuredWorkspaceDir,
  setConfiguredWorkspaceDir,
  setWorkspaceDirState,
  workspaceDirRef,
  savedSnapshotRef,
  autoSavePathRef,
  autoSaveSnapshotRef,
  setAutoSavedPath,
  setMediaLibraryPaths,
  mediaLibraryCountRef,
  mediaLibraryPaths,
  mediaTags,
  audioRecipes,
  currentWorkSnapshot,
  saveWriteReporterRef,
  importedPackPendingMetaRef,
}) {
  const { t } = useCommonTranslation();
  useEffect(() => () => { void releaseActiveProjectAccess().catch(() => {}); }, []);
  const [sessionMode, setSessionMode] = useState(null); // null | 'ephemeral' | 'project'
  const [sessionWorkspaceDir, setSessionWorkspaceDir] = useState('');
  const [sessionRecoveries, setSessionRecoveries] = useState([]);
  const sessionModeRef = useRef(null);
  // Miroir ref de sessionWorkspaceDir : les nettoyages appelés depuis des fermetures
  // montées une seule fois (garde de fermeture de fenêtre) doivent lire la valeur
  // courante, pas celle du rendu où la fermeture a été créée.
  const sessionWorkspaceDirRef = useRef('');
  const pendingCleanups = useRef(new Map());
  const ephemeralSnapshotPathRef = useRef(null);
  const ephemeralSnapshotSeedStateRef = useRef(createEphemeralSnapshotSeedState());
  // Jeton d'identité de la session de travail courante. Il change à **chaque**
  // transition, si bien qu'une opération longue partie d'une session peut
  // constater à son retour qu'elle n'y est plus : c'est la condition pour
  // qu'un enregistrement lancé dans la session A ne promeuve, ne trie ni ne
  // supprime jamais le dossier de la session B devenue courante entre-temps.
  const sessionTicketRef = useRef({});
  const recoveryNeeded = hasUnsavedWork({
    project: store.project,
    mediaLibraryPaths,
    mediaTags,
    audioRecipes,
    savedSnapshot: savedSnapshotRef.current,
    pristine: store.isPristine(),
  });
  setActiveProjectModified(recoveryNeeded);
  useEffect(() => {
    void syncActiveProjectAccess().catch(error => logger.warn('project:access-sync-failed', error));
  }, [recoveryNeeded, store.savePath]);
  // La tick périodique relit aussi ce critère avant toute écriture en file.
  ephemeralSnapshotSeedStateRef.current.recoveryNeeded = recoveryNeeded;

  // Toute transition de session passe par ici : le jeton et l'état du filet
  // anti-crash sont périmés ensemble, jamais l'un sans l'autre.
  // La promotion d'une session après son premier enregistrement garde le bail
  // que cet enregistrement vient d'installer : c'est le même projet, désormais
  // sur disque (sans lui, l'éditeur n'en tient plus aucun jusqu'à réouverture).
  function beginSessionTransition(seed = undefined, { keepProjectAccess = false } = {}) {
    if (!keepProjectAccess) void releaseActiveProjectAccess().catch(() => {});
    sessionTicketRef.current = {};
    if (seed) resetEphemeralSnapshotSeedState(ephemeralSnapshotSeedStateRef.current, seed);
    else resetEphemeralSnapshotSeedState(ephemeralSnapshotSeedStateRef.current);
  }

  // Ce que vaut la session à l'instant où une opération longue démarre. Les
  // appelants gardent ce ticket et le représentent à l'arrivée.
  function captureWorkSession() {
    return {
      ticket: sessionTicketRef.current,
      mode: sessionModeRef.current,
      dir: sessionWorkspaceDirRef.current,
    };
  }

  // Vrai seulement si la session courante est **exactement** celle capturée :
  // même jeton, même mode, même dossier.
  function isWorkSessionCurrent(session) {
    return !!session
      && session.ticket === sessionTicketRef.current
      && session.mode === sessionModeRef.current
      && session.dir === sessionWorkspaceDirRef.current;
  }

  // Reprises après crash : snapshots orphelins proposés comme projets sur l'accueil.
  // Les énumérer n'est qu'une lecture : l'aperçu s'arrête à l'enveloppe, donc
  // aucun snapshot n'est migré, normalisé, validé par Rust ni réécrit tant que
  // l'utilisateur n'a pas choisi de reprendre — c'est `handleRecoverSession` qui
  // ouvre réellement le fichier, par le même chemin qu'une ouverture explicite.
  useEffect(() => {
    let cancelled = false;
    async function loadRecoveries() {
      try {
        const recoveries = await invoke('list_session_recoveries');
        if (!Array.isArray(recoveries) || recoveries.length === 0) {
          if (!cancelled) setSessionRecoveries([]);
          return;
        }
        const enriched = await Promise.all(recoveries.map(async (recovery) => {
          try {
            const preview = await previewProjectFromPath(recovery.snapshotPath);
            return {
              ...recovery,
              get projectName() { return preview.projectName || t('common:session.recovery.fallback'); },
              projectType: preview.projectType || 'pack',
              thumbnailImage: preview.thumbnailImage,
            };
          } catch {
            return {
              ...recovery,
              get projectName() { return t('common:session.recovery.fallback'); },
              // Snapshot illisible : son éditeur est inconnu, l'accueil n'en affiche aucun.
              projectType: null,
              thumbnailImage: null,
            };
          }
        }));
        if (!cancelled) setSessionRecoveries(enriched);
      } catch {
        if (!cancelled) setSessionRecoveries([]);
      }
    }
    loadRecoveries();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    sessionModeRef.current = sessionMode;
    sessionWorkspaceDirRef.current = sessionWorkspaceDir;
    ephemeralSnapshotPathRef.current = sessionMode === 'ephemeral' && sessionWorkspaceDir
      ? joinLocalPath(sessionWorkspaceDir, SESSION_RECOVERY_FILE)
      : null;
  }, [sessionMode, sessionWorkspaceDir]);

  // Filet anti-crash : sérialise immédiatement chaque nouvelle signature de
  // travail (projet + catalogue + tags), sans attendre la tick d'autosave.
  useEffect(() => {
    if (sessionMode !== 'ephemeral') return;
    const snapshotPath = joinLocalPath(sessionWorkspaceDir, SESSION_RECOVERY_FILE);
    if (!snapshotPath) return;
    const sessionToken = ephemeralSnapshotSeedStateRef.current.sessionToken;
    const workEpoch = store.workEpochRef.current;
    if (!recoveryNeeded) {
      // Une annulation ou une sauvegarde peut rendre le travail intact après
      // une écriture : supprimer la reprise dans la même file que les snapshots.
      enqueueEphemeralSnapshotWrite(ephemeralSnapshotSeedStateRef.current, async () => {
        const state = ephemeralSnapshotSeedStateRef.current;
        if (state.sessionToken !== sessionToken || state.recoveryNeeded
          || ephemeralSnapshotPathRef.current !== snapshotPath) return;
        try {
          if (await exists(snapshotPath)) await remove(snapshotPath);
          if (state.sessionToken === sessionToken) {
            state.seeded = false;
            state.savedSnapshot = null;
          }
        } catch (error) {
          logger.error('session:remove-snapshot-error', error);
        }
      });
      return;
    }
    // Même critère que saveProject(autosave) : n'écrire que si le projet a un
    // contenu réel (sinon saveProject jette « projet vide »).
    const capturedRecipes = store.readAudioRecipes();
    if (!isProjectWorthAutosaving(store.project, mediaLibraryPaths, mediaLibraryCountRef.current, capturedRecipes)
      && Object.keys(mediaTags ?? {}).length === 0) return;
    const capturedProject = store.project;
    const capturedPaths = mediaLibraryPaths;
    const capturedTags = mediaTags;
    enqueueEphemeralSnapshotWrite(ephemeralSnapshotSeedStateRef.current, async () => {
      const state = ephemeralSnapshotSeedStateRef.current;
      const stillCurrent = () => state.sessionToken === sessionToken
        && store.workEpochRef.current === workEpoch
        && sessionModeRef.current === 'ephemeral'
        && ephemeralSnapshotPathRef.current === snapshotPath;
      if (!stillCurrent()) return;
      const write = beginEphemeralSnapshotSeed(state, {
        sessionMode: 'ephemeral',
        path: snapshotPath,
        snapshot: currentWorkSnapshot,
      });
      if (!write) return;
      try {
        const result = await autoSaveEphemeralProject(capturedProject, sessionWorkspaceDir, write.path, {
          mediaTags: capturedTags,
          audioRecipes: capturedRecipes,
          mediaLibraryPaths: capturedPaths,
          totalMediaCount: mediaLibraryCountRef.current,
        });
        if (!result?.path || !stillCurrent()) return;
        acceptEphemeralSnapshotSeed(state, write, {
          sessionMode: sessionModeRef.current,
          path: ephemeralSnapshotPathRef.current,
        });
        saveWriteReporterRef?.current?.reportSaved(workEpoch, { recovery: true, flash: false });
      } catch (error) {
        logger.error('session:seed-snapshot-error', error);
        if (stillCurrent()) saveWriteReporterRef?.current?.reportFailure(workEpoch, 'auto', error, write.path, { recovery: true });
      } finally {
        finishEphemeralSnapshotSeed(state, write);
      }
    });
  }, [currentWorkSnapshot, mediaLibraryPaths, mediaTags, recoveryNeeded, sessionMode, sessionWorkspaceDir, store.project, store.readAudioRecipes, store.workEpochRef, saveWriteReporterRef]);

  // Prépare une session de travail (éphémère par défaut, ou workspace réel si
  // l'option correspondante est active), fixe le type de projet et renvoie le dossier cible
  // d'écriture. Partagé par « Retour à l’accueil » et les funnels d'entrée éditeur.
  //
  // `applyProjectType: false` laisse le projet courant intact : l'Éditeur avancé
  // n'a pas de type hiérarchique à poser, et en poser un ferait clignoter
  // l'espace de travail Libre le temps que le pack soit acquis. Le projet est
  // alors installé en une fois par `loadProject`, qui fait avancer l'époque.
  async function prepareNewWorkSession(type, { applyProjectType = true, forceEphemeral = false } = {}) {
    beginSessionTransition();
    let workspaceDir;
    if (useWorkspaceForNewProjects && !forceEphemeral) {
      const realWorkspace = configuredWorkspaceDir || await ensureWorkspaceDir();
      if (!configuredWorkspaceDir) setConfiguredWorkspaceDir(realWorkspace);
      sessionModeRef.current = 'project';
      sessionWorkspaceDirRef.current = '';
      setSessionMode('project');
      setSessionWorkspaceDir('');
      setWorkspaceDirState(realWorkspace);
      workspaceDirRef.current = realWorkspace;
      workspaceDir = realWorkspace;
    } else {
      const sessionDir = await invoke('create_session_workspace');
      pendingCleanups.current.delete(pathKey(sessionDir));
      // Les miroirs ref d'abord : une opération partie de la session
      // précédente doit voir la nouvelle session dès cette ligne, sans
      // attendre le rendu qui synchronise les états.
      sessionModeRef.current = 'ephemeral';
      sessionWorkspaceDirRef.current = sessionDir;
      setSessionMode('ephemeral');
      setSessionWorkspaceDir(sessionDir);
      setWorkspaceDirState(sessionDir);
      workspaceDirRef.current = sessionDir;
      workspaceDir = sessionDir;
    }
    autoSavePathRef.current = null;
    autoSaveSnapshotRef.current = null;
    setAutoSavedPath(null);
    importedPackPendingMetaRef.current = false;
    store.setSavePath(null);
    if (applyProjectType) store.setProjectType(type);
    logger.info(`session:start mode=${sessionModeRef.current} type=${type}`);
    return workspaceDir;
  }

  async function cleanupWhenIdle(dir, workId, { promoted = false } = {}) {
    const key = pathKey(dir);
    const pending = pendingCleanups.current;
    const ticket = {};
    pending.set(key, ticket);
    const removeFolder = async (deferred) => {
      if (pending.get(key) !== ticket) return;
      pending.delete(key);
      if ((promoted || deferred) && pathKey(sessionWorkspaceDirRef.current) === key) return;
      await invoke('cleanup_session_workspace', { path: dir }).catch(error => {
        logger.warn('session:cleanup-error', error);
      });
    };

    // A snapshot started during dependency checks can outlive promotion.
    if (promoted) await ephemeralSnapshotSeedStateRef.current.writeChain.catch(() => {});
    if (!isProjectMediaOutputBusy(workId)) return removeFolder(false);

    async function finish() {
      do {
        await whenProjectMediaIdle(workId);
        await ephemeralSnapshotSeedStateRef.current.writeChain.catch(() => {});
      } while (pending.get(key) === ticket && isProjectMediaOutputBusy(workId));
      await removeFolder(true);
    }
    void finish();
  }

  // Nettoie le filet du travail volontairement quitté : copie automatique ou
  // dossier de session éphémère. Awaitable ;
  // les appelants fire-and-forget peuvent l'appeler sans await, l'échec est loggé ici.
  async function cleanupEphemeralSession(openedPath = null) {
    const session = captureWorkSession();
    const autoSavePath = autoSavePathRef.current;
    await discardProjectAutosave(autoSavePath, openedPath).catch(error => logger.warn('autosave:cleanup-error', error));
    if (autoSavePathRef.current === autoSavePath) autoSavePathRef.current = null;
    if (!isWorkSessionCurrent(session) || session.mode !== 'ephemeral' || !session.dir) return;
    // Une recette que ce build ne sait pas lire peut dépendre de fichiers de la
    // session : le dossier est conservé, seul son nettoyage est sauté.
    if (hasOpaqueAudioRecipes(store.readAudioRecipes())) {
      await retainSessionFolder(sessionWorkspaceDirRef.current);
      return;
    }
    await cleanupWhenIdle(session.dir, (store.readProject?.() ?? store.project).storage?.workId);
  }

  // Retour à l'accueil : ferme la session sans toucher au
  // store ni au dossier (le nettoyage éventuel est un appel séparé).
  function resetWorkSession() {
    beginSessionTransition();
    sessionModeRef.current = null;
    sessionWorkspaceDirRef.current = '';
    setSessionMode(null);
    setSessionWorkspaceDir('');
    setWorkspaceDirState(configuredWorkspaceDir);
  }

  // Échec d'un atterrissage de funnel : nettoie la session tout juste créée
  // (jamais le workspace réel), vide le projet et revient à l'accueil.
  function abandonWorkSession(sessionDir) {
    beginSessionTransition();
    if (sessionModeRef.current === 'ephemeral' && sessionDir) {
      invoke('cleanup_session_workspace', { path: sessionDir }).catch(() => {});
    }
    store.resetProject();
    sessionModeRef.current = null;
    sessionWorkspaceDirRef.current = '';
    setSessionMode(null);
    setSessionWorkspaceDir('');
    setWorkspaceDirState(configuredWorkspaceDir);
    workspaceDirRef.current = configuredWorkspaceDir;
  }

  // Transaction d'atterrissage de funnel : prépare la session, exécute l'import
  // (`importFn(workspaceDir)`), et en cas d'échec logge puis abandonne la session
  // avant de relancer l'erreur — le funnel affiche alors son écran d'erreur et
  // l'accueil est revenu dans un état propre.
  async function runFunnelLanding(type, importFn, {
    errorLog = 'funnel:land-error',
    applyProjectType = true,
    forceEphemeral = false,
  } = {}) {
    const workspaceDir = await prepareNewWorkSession(type, { applyProjectType, forceEphemeral });
    const session = captureWorkSession();
    try {
      return await importFn(workspaceDir, { mode: sessionModeRef.current, isCurrent: () => isWorkSessionCurrent(session) });
    } catch (error) {
      logger.error(errorLog, error);
      if (isWorkSessionCurrent(session)) abandonWorkSession(workspaceDir);
      throw error;
    }
  }

  // Promotion « Enregistrer comme projet » : seule transition qui supprime la
  // session éphémère en cours. La session et le travail enregistré doivent être
  // encore courants, les transferts réussis et les dépendances sorties du dossier.
  // Tant que ces conditions ne sont pas réunies, conserver aussi le mode
  // éphémère et son filet de récupération.
  async function promoteSessionToProject({
    session = null,
    isPublicationCurrent = null,
    project = null,
    audioRecipes: savedAudioRecipes = {},
    workspaceDir = null,
    cleanupSession = true,
  } = {}) {
    // Une promotion appartient à la session d'où elle est partie. Si une autre
    // session est devenue courante entre-temps, ce résultat ne la concerne pas :
    // ni son mode, ni son dossier, ni ses médias ne lui appartiennent. Sans ce
    // refus, un Save As lent lisait le dossier de la session courante tout en
    // cherchant ses dépendances dans le projet d'une autre, et supprimait des
    // fichiers encore référencés.
    const canPromote = () => isWorkSessionCurrent(session)
      && isPublicationCurrent?.() === true;
    if (!canPromote()) {
      logger.warn(`session:promotion-refused dir='${session?.dir}' current='${sessionWorkspaceDirRef.current}'`);
      return;
    }
    const sessionDir = sessionWorkspaceDirRef.current;
    const wasEphemeral = sessionModeRef.current === 'ephemeral' && !!sessionDir;
    if (wasEphemeral) {
      if (cleanupSession === false) return;
      // Une écriture déjà engagée doit finir avant la suppression de son dossier.
      // Une mutation pendant cette attente périme également la promotion.
      await ephemeralSnapshotSeedStateRef.current.writeChain.catch(() => {});
      const pending = await collectLiveSessionDependencies(project, sessionDir, savedAudioRecipes);
      if (hasOpaqueAudioRecipes(savedAudioRecipes) || pending.length > 0 || !canPromote()) {
        logger.warn(`session:cleanup-skipped dependencies=${pending.length} dir='${sessionDir}'`);
        if (hasOpaqueAudioRecipes(savedAudioRecipes)) await retainSessionFolder(sessionDir);
        return;
      }
      if (hasProjectMediaWriters(project?.storage?.workId)) {
        // Writers can still change the saved document or its media dependencies.
        void whenProjectMediaIdle(project.storage.workId).then(() => {
          if (!canPromote()) return;
          return promoteSessionToProject({
            session, isPublicationCurrent, project, audioRecipes: savedAudioRecipes, workspaceDir, cleanupSession,
          });
        }).catch(error => logger.warn('session:cleanup-error', error));
        return;
      }
    }
    beginSessionTransition(undefined, { keepProjectAccess: true });
    // Aucun await entre le dernier contrôle et la bascule : passé cette ligne,
    // les snapshots encore en file sont invalidés par le jeton de transition.
    // Une étape d'historique qui désigne encore un fichier de session (un média
    // retiré avant la sauvegarde, donc ni copié ni trié) ne sera plus lisible
    // après le nettoyage : elle n'est plus restaurable.
    if (wasEphemeral) {
      store.relocateHistory((step) => (
        collectSessionBoundReferences({ project: step, sessionDir }).length > 0 ? null : step
      ));
    }
    sessionModeRef.current = 'project';
    sessionWorkspaceDirRef.current = '';
    setSessionMode('project');
    setSessionWorkspaceDir('');
    if (workspaceDir) {
      setConfiguredWorkspaceDir(workspaceDir);
      setWorkspaceDirState(workspaceDir);
      workspaceDirRef.current = workspaceDir;
    } else {
      // Le dossier du projet n'est pas un nouveau workspace configuré. Quand
      // l'option workspace est désactivée, sortir de la session restaure donc
      // la préférence existante sans la remplacer par le dossier du `.mbah`.
      setWorkspaceDirState(configuredWorkspaceDir);
      workspaceDirRef.current = configuredWorkspaceDir;
    }
    if (!wasEphemeral) return;
    await cleanupWhenIdle(sessionDir, project?.storage?.workId, { promoted: true });
  }

  // Passage en mode projet après chargement d'un `.mbah` existant (pas de
  // promotion : la session précédente a été nettoyée avant remplacement).
  async function enterProjectMode() {
    beginSessionTransition();
    sessionModeRef.current = 'project';
    sessionWorkspaceDirRef.current = '';
    const realWorkspace = configuredWorkspaceDir || await getWorkspaceDir();
    setSessionMode('project');
    setSessionWorkspaceDir('');
    setWorkspaceDirState(realWorkspace);
  }

  async function handleRecoverSession(recovery) {
    if (!recovery?.snapshotPath || !recovery?.sessionDir) return;
    pendingCleanups.current.delete(pathKey(recovery.sessionDir));
    const previous = captureWorkSession();
    let claimed = null;
    try {
      const result = await loadProjectFromPath(recovery.snapshotPath, {
        preserveEmptyProjectName: true,
        editorAccess: true,
      });
      claimed = result.accessToken;
      if (isWorkSessionCurrent(previous) && previous.mode && pathKey(previous.dir) !== pathKey(recovery.sessionDir)) {
        await cleanupEphemeralSession(recovery.snapshotPath);
      }
      if (!isWorkSessionCurrent(previous)) {
        await releaseProjectAccess(claimed).catch(() => {});
        return;
      }
      store.loadProject(result.data);
      result.activateProjectFile();
      result.activateOpaqueRecipeCache?.();
      store.setMediaTags(result.mediaTags ?? {});
      store.setAudioRecipes(result.audioRecipes);
      store.setSavePath(null);
      setMediaLibraryPaths(result.mediaLibraryPaths ?? []);
      savedSnapshotRef.current = null;
      autoSavePathRef.current = null;
      autoSaveSnapshotRef.current = null;
      setAutoSavedPath(null);
      sessionModeRef.current = 'ephemeral';
      sessionWorkspaceDirRef.current = recovery.sessionDir;
      setSessionMode('ephemeral');
      setSessionWorkspaceDir(recovery.sessionDir);
      setWorkspaceDirState(recovery.sessionDir);
      workspaceDirRef.current = recovery.sessionDir;
      // Snapshot déjà sur disque : la signature unifiée évite une réécriture immédiate.
      beginSessionTransition({
        seeded: true,
        savedSnapshot: createWorkSnapshot(
          result.data,
          result.mediaLibraryPaths ?? [],
          result.mediaTags ?? {},
          result.audioRecipes,
        ),
      });
      sdStore.clearDone();
      xttsStore.clearDone();
      setSessionRecoveries((prev) => prev.filter((item) => item.sessionDir !== recovery.sessionDir));
      await installProjectAccess(result.accessToken, result.data);
      logger.info(`session:recovered path='${recovery.snapshotPath}'`);
      return true;
    } catch (error) {
      await releaseProjectAccess(claimed).catch(() => {});
      logger.error('session:recover-error', error);
      showErrorDialog({
        get title() { return t('common:session.recovery.errorTitle'); },
        get message() { return t('common:session.recovery.errorMessage', { error: presentStoredError(error) }); },
        technicalDetail: presentUserMessage(error).technicalDetail,
      });
    }
  }

  async function handleIgnoreSessionRecovery(recovery) {
    if (!recovery?.sessionDir) return;
    // Ignorer supprime définitivement l'instantané et les médias de session :
    // l'auteur le confirme d'abord.
    const choice = await showChoiceDialog({
      get title() { return t('common:session.recovery.ignoreTitle'); },
      get message() { return t('common:session.recovery.ignoreMessage'); },
      variant: 'warning',
      cancelValue: 'cancel',
      actions: [
        { value: 'cancel', get label() { return t('common:dialog.cancel.label'); }, autoFocus: true },
        { value: 'delete', get label() { return t('common:dialog.delete.label'); }, kind: 'danger-outline' },
      ],
    });
    if (choice !== 'delete') return;
    try {
      await invoke('cleanup_session_workspace', { path: recovery.sessionDir });
    } catch (error) {
      logger.warn('session:ignore-cleanup-error', error);
    }
    setSessionRecoveries((prev) => prev.filter((item) => item.sessionDir !== recovery.sessionDir));
  }

  return {
    sessionMode,
    sessionWorkspaceDir,
    sessionRecoveries,
    sessionModeRef,
    ephemeralSnapshotPathRef,
    ephemeralSnapshotSeedStateRef,
    captureWorkSession,
    isWorkSessionCurrent,
    prepareNewWorkSession,
    cleanupEphemeralSession,
    resetWorkSession,
    abandonWorkSession,
    runFunnelLanding,
    promoteSessionToProject,
    enterProjectMode,
    handleRecoverSession,
    handleIgnoreSessionRecovery,
  };
}
