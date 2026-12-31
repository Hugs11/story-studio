import { HomeText } from '../i18n/useHomeTranslation.js';
import { translateHome as t } from '../i18n/homePresentation.js';
import { ensureProjectStorage } from './projectStorage.js';
import { createElement, useState, useCallback, useRef } from 'react';
import {
  appendEntry,
  appendEntries,
  clearMediaReferences,
  cutPasteEntries,
  deepCloneEntry,
  createMenuEntry,
  createStoryEntry,
  createZipEntry,
  DEFAULT_PACK_METADATA,
  findEntryById,
  findEntryPath,
  findParentMenuId,
  followNewFolder,
  importedStoryPlayback,
  insertEntryAfter,
  moveEntriesNextTo,
  moveEntriesToContainer,
  MENU_CYCLE_CODE,
  MENU_CYCLE_TITLE_REF,
  MENU_CYCLE_MESSAGE_REF,
  MENU_CYCLE_PASTE_MESSAGE,
  MENU_CYCLE_PASTE_MESSAGE_REF,
  MENU_CYCLE_PASTE_TITLE,
  MENU_CYCLE_PASTE_TITLE_REF,
  MENU_DEPTH_LIMIT_CODE,
  MENU_DEPTH_LIMIT_REACHED_MESSAGE,
  MENU_DEPTH_LIMIT_REACHED_REF,
  MENU_DEPTH_LIMIT_TITLE,
  MENU_DEPTH_LIMIT_TITLE_REF,
  makeId,
  normalizeProjectData,
  canDeleteEntry,
  editorSelectionId,
  removeEntries,
  reorderMenuVisibleChildren,
  reorderRootVisibleEntries,
  reorderTopLevelMenus,
  replaceEntryWithEntries,
  replaceStoriesWithAssembledStory,
  updateEntry,
  updateProjectRootEntries,
  updateValidEntries,
  validateMenuDepthMove,
  validateMenuDepthPlacement,
} from './projectModel';
import {
  followSystemChange,
  isPristineWork,
  normalizeWorkProject,
  pushWorkHistory,
  redoWorkHistory,
  relocateWorkHistory,
  undoWorkHistory,
  workBaseline,
  workProjectDepthDiagnostic,
} from './projectWorkState';
import { normalizeNavigationTarget } from './navigationTargets';
import { logger } from '../utils/logger';
import { basenameNoExt, pathKey } from '../utils/fileUtils';
import { nameFromPath, normalizeImportedTitle, sanitizeImportedEntries, sanitizeImportedName } from './importedNames';
import { dropAudioRecipes } from './audioRecipes';
import { HISTORY_TYPE, createHistoryLabels, historyAction } from './historyActions';
import { commitAssignAudio, commitAudioReplacements, commitReplaceEverywhere } from './audioProjectActions';
import { withMediaTag, withoutMediaTag } from './mediaTags';
import { hasConfirmedFreeExportName } from './projectHelpers';
import {
  attachStoryEndToGlobalProject,
  removeGlobalEndMessageProject,
  updateGlobalEndMessageProject,
  updateGlobalEndPlaybackProject,
} from './endMessageMutations';

export { sanitizeImportedEntries, sanitizeImportedName };

const ENTRY_NAVIGATION_FIELDS = [
  'returnAfterPlay',
  'returnOnHome',
  'titleReturnOnHome',
  'afterPlaybackPromptOkTarget',
  'afterPlaybackPromptHomeTarget',
];

const DEFAULT_PROJECT = normalizeProjectData({
  version: 1,
  projectName: '',
  packMetadata: DEFAULT_PACK_METADATA,
  rootName: 'Menu racine',
  endNodeName: 'Message de fin',
  projectType: null, // null = non choisi, 'simple' | 'pack'
  rootAudio: null,
  rootImage: null,
  thumbnailImage: null,
  sameImage: false,
  autoGenerateRootImage: false,
  nightModeAudio: null,
  nightModeReturn: null,
  nightModeHomeReturn: null,
  nativeGraph: null,
  globalOptions: {
    silenceMode: 'normalize',
    harmonizeLoudness: true,
    autoNext: false,
    nightMode: false,
    endMessageAutoplay: false,
    aiImageGen: false,
  },
  rootEntries: [],
});

export { DEFAULT_PROJECT };

function rewritePromotedRootTarget(target, promotedMenuId) {
  const normalized = normalizeNavigationTarget(target);
  if (!normalized) return null;
  return normalized === `menu:${promotedMenuId}` ? 'root' : normalized;
}

function rewritePromotedEntryNavigation(entry, promotedMenuId) {
  if (!entry || typeof entry !== 'object') return entry;
  const next = { ...entry };
  for (const field of ENTRY_NAVIGATION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(next, field)) {
      next[field] = rewritePromotedRootTarget(next[field], promotedMenuId);
    }
  }
  if (Array.isArray(next.afterPlaybackSequence)) {
    next.afterPlaybackSequence = next.afterPlaybackSequence.map((step) => ({
      ...step,
      okTarget: rewritePromotedRootTarget(step?.okTarget, promotedMenuId),
      homeTarget: rewritePromotedRootTarget(step?.homeTarget, promotedMenuId),
    }));
  }
  if (next.type === 'menu') {
    next.children = (next.children ?? []).map((child) => rewritePromotedEntryNavigation(child, promotedMenuId));
  }
  return next;
}

function applyPromotedMenuDefaultsToChild(child, promotedMenu) {
  const next = rewritePromotedEntryNavigation(child, promotedMenu.id);
  if (next.type === 'story' && !next.returnAfterPlay && promotedMenu.returnAfterPlay) {
    next.returnAfterPlay = rewritePromotedRootTarget(promotedMenu.returnAfterPlay, promotedMenu.id);
  }
  return next;
}

function entryNameIn(project, id) {
  const name = findEntryById(project, id)?.name;
  return typeof name === 'string' ? name : '';
}

export function useProjectStore(importedPackPendingMetaRef) {
  const [project, setProjectRaw] = useState(() => ensureProjectStorage({ ...DEFAULT_PROJECT, rootName: t('home:project.creation.rootName'), endNodeName: t('home:project.creation.endName') }));
  const projectMutationRef = useRef(project);
  // Le choix du mode, pas le rendu de l’accueil, capture les noms proposés.
  const creationNamesPendingRef = useRef(true);
  const selectionRef = useRef({ id: 'root', revision: 0 });
  const [selectedId, setSelectedIdRaw] = useState('root');
  const [backupPath, setBackupPath] = useState(null);
  const [savePath, setSavePathRaw] = useState(null); // chemin du .mbah sauvegardé
  const historyRef = useRef([]);
  const redoRef = useRef([]);
  const historyGroupRef = useRef(null);
  // Le geste qui a produit chaque étape, noté hors de l'historique (voir historyActions.js).
  const historyLabelsRef = useRef(null);
  historyLabelsRef.current ??= createHistoryLabels();
  const setSelectedId = useCallback((requestedId, { fromVoice = false } = {}) => {
    const id = editorSelectionId(projectMutationRef.current, requestedId);
    historyGroupRef.current = null;
    if (selectionRef.current.id !== id) selectionRef.current = { id, revision: selectionRef.current.revision + (fromVoice ? 0 : 1) };
    setSelectedIdRaw(id);
  }, []);
  const setSavePath = useCallback((path, backup = null) => {
    setBackupPath(backup);
    historyGroupRef.current = null;
    setSavePathRaw(path);
  }, []);
  // Compteur de remplacements du travail courant : il change quand le projet est
  // réinitialisé ou remplacé, jamais quand il est simplement muté. C'est ce qui
  // distingue « le résultat est périmé » de « il ne concerne plus ce travail ».
  const workEpochRef = useRef(0);
  // État de départ d'un travail neuf (voir `workBaseline`) ; `null` hors de
  // ce cas, et à chaque remplacement du travail.
  const pristineRef = useRef(null);
  const [mutationError, setMutationError] = useState(null);
  projectMutationRef.current = project;
  // canUndo / canRedo sont des derives purs des refs : on les recalcule au
  // rendu au lieu de les stocker en state. Toute mutation des refs est suivie
  // d'un setProjectRaw qui declenche un nouveau rendu, donc les valeurs restent
  // synchronisees sans setState-dans-setState (anti-pattern React).
  const canUndo = historyRef.current.length > 0;
  const canRedo = redoRef.current.length > 0;

  // Tags médias — state séparé (hors undo), persisté dans le .mbah
  const [mediaTags, setMediaTagsState] = useState({});
  const mediaTagsMutationRef = useRef(mediaTags);
  const setMediaTagsRaw = useCallback((updater) => {
    const next = typeof updater === 'function' ? updater(mediaTagsMutationRef.current) : updater;
    mediaTagsMutationRef.current = next;
    setMediaTagsState(next);
  }, []);
  const readMediaTags = useCallback(() => mediaTagsMutationRef.current, []);
  const [audioRecipes, setAudioRecipesState] = useState({});
  const audioRecipesRef = useRef(audioRecipes);
  const setAudioRecipes = useCallback((recipes = {}) => {
    audioRecipesRef.current = recipes;
    setAudioRecipesState(audioRecipesRef.current);
  }, []);
  const readAudioRecipes = useCallback(() => audioRecipesRef.current, []);

  // Toute modification passe par ici pour alimenter l'historique
  const setProject = useCallback((updater, { historyGroup = null, action = null } = {}) => {
    const current = projectMutationRef.current;
    const next = normalizeWorkProject(
      typeof updater === 'function' ? updater(current) : updater,
    );
    // Ces refs sont mutées hors de l'updater React : StrictMode peut rejouer un
    // updater pour en vérifier la pureté, ce qui dupliquerait sinon une étape.
    // Les piles contiennent l'état AVANT le geste : les frappes suivantes
    // gardent ce premier état, avec une nouvelle identité pour readHistoryMark.
    historyRef.current = historyGroup && historyGroup === historyGroupRef.current
      ? [...historyRef.current]
      : pushWorkHistory(historyRef.current, current);
    // Un groupe de frappes garde l'état d'avant le groupe en haut de pile : la note
    // y est reposée à chaque frappe, pour que l'annonce reflète l'état final du groupe.
    if (historyGroup && historyGroup === historyGroupRef.current) historyLabelsRef.current.left(historyRef.current.at(-1), action);
    else historyLabelsRef.current.left(current, action);
    historyGroupRef.current = historyGroup;
    redoRef.current = [];
    projectMutationRef.current = next;
    setProjectRaw(next);
    setMutationError(null);
  }, []);

  const reportMissingAudioTarget = useCallback(({ recordingKept = false } = {}) => setMutationError({
    titleRef: { key: 'tree:audio.target.title' },
    messageRef: recordingKept ? { key: 'tree:audio.target.recordingKept' } : { key: 'tree:audio.target.removed' },
  }), []);

  const clearMutationError = useCallback(() => setMutationError(null), []);

  const rejectMenuDepthMutation = useCallback((diagnostic) => {
    const rejection = {
      ...diagnostic,
      code: MENU_DEPTH_LIMIT_CODE,
      title: MENU_DEPTH_LIMIT_TITLE,
      message: MENU_DEPTH_LIMIT_REACHED_MESSAGE,
      titleRef: MENU_DEPTH_LIMIT_TITLE_REF,
      messageRef: MENU_DEPTH_LIMIT_REACHED_REF,
    };
    setMutationError(rejection);
    return rejection;
  }, []);

  const commitDepthMutation = useCallback((diagnostic, buildNextProject, action = null) => {
    if (!diagnostic.allowed) return rejectMenuDepthMutation(diagnostic);
    const current = projectMutationRef.current;
    const next = buildNextProject(current);
    const finalDiagnostic = workProjectDepthDiagnostic(next);
    if (!finalDiagnostic.allowed) return rejectMenuDepthMutation(finalDiagnostic);
    // `setProject` doit encore voir `current` pour l'empiler dans l'historique.
    // Installer `next` dans la ref ici créait une étape fantôme contenant deux
    // fois l'état final : le premier Annuler après ajout/collage ne faisait rien.
    setProject(next, { action });
    return { ...finalDiagnostic, project: next };
  }, [rejectMenuDepthMutation, setProject]);

  const setProjectWithDepthGuard = useCallback((updater, action = null) => {
    const current = projectMutationRef.current;
    const next = typeof updater === 'function' ? updater(current) : updater;
    const diagnostic = workProjectDepthDiagnostic(next);
    return commitDepthMutation(diagnostic, () => next, action);
  }, [commitDepthMutation]);

  const undo = useCallback(() => {
    historyGroupRef.current = null;
    const step = undoWorkHistory({
      history: historyRef.current,
      redo: redoRef.current,
      current: projectMutationRef.current,
    });
    if (!step) return null;
    const action = historyLabelsRef.current.undo(step.project, projectMutationRef.current);
    historyRef.current = step.history;
    redoRef.current = step.redo;
    projectMutationRef.current = step.project;
    setProjectRaw(step.project);
    setMutationError(null);
    return { direction: 'undo', action };
  }, []);

  const redo = useCallback(() => {
    historyGroupRef.current = null;
    const step = redoWorkHistory({
      history: historyRef.current,
      redo: redoRef.current,
      current: projectMutationRef.current,
    });
    if (!step) return null;
    const action = historyLabelsRef.current.redo(step.project, projectMutationRef.current);
    historyRef.current = step.history;
    redoRef.current = step.redo;
    projectMutationRef.current = step.project;
    setProjectRaw(step.project);
    setMutationError(null);
    return { direction: 'redo', action };
  }, []);

  // Repère opaque de l'historique : la pile d'undo est remplacée (jamais
  // mutée) à chaque étape, undo, redo, relocalisation ou remplacement du
  // travail. Deux lectures égales disent qu'aucune étape n'a bougé entre-temps.
  const readHistoryMark = useCallback(() => historyRef.current, []);

  // Une sauvegarde qui déplace des médias (promotion d'une session) repointe le
  // projet courant hors historique : les piles doivent suivre, sinon annuler
  // restaurerait des chemins supprimés avec la session. Voir `relocateWorkHistory`.
  const relocateHistory = useCallback((relocate) => {
    historyGroupRef.current = null;
    const next = relocateWorkHistory({
      history: historyRef.current,
      redo: redoRef.current,
      relocate: (project) => {
        const moved = relocate(project);
        if (moved) historyLabelsRef.current.carry(project, moved);
        return moved;
      },
    });
    historyRef.current = next.history;
    redoRef.current = next.redo;
  }, []);

  // ── Projet ──────────────────────────────────────────────────────────────────

  const resetProject = useCallback(() => {
    historyGroupRef.current = null;
    creationNamesPendingRef.current = true;
    workEpochRef.current += 1;
    if (importedPackPendingMetaRef) importedPackPendingMetaRef.current = false;
    setMutationError(null);
    historyRef.current = [];
    redoRef.current = [];
    pristineRef.current = null;
    const fresh = ensureProjectStorage({ ...DEFAULT_PROJECT, rootName: t('home:project.creation.rootName'), endNodeName: t('home:project.creation.endName') });
    setProjectRaw(fresh);
    projectMutationRef.current = fresh;
    setSelectedId('root');
    setSavePath(null);
    setMediaTagsRaw({});
    setAudioRecipes({});
  }, [setAudioRecipes, importedPackPendingMetaRef]);

  // Installation d'un projet acquis ou relu. L'historique est vidé : une identité
  // générée à l'initialisation ne peut donc pas disparaître au premier undo, et
  // rien d'antérieur à ce projet ne reste atteignable.
  const loadProject = useCallback((data) => {
    const diagnostic = workProjectDepthDiagnostic(data);
    if (!diagnostic.allowed) return rejectMenuDepthMutation(diagnostic);
    historyGroupRef.current = null;
    workEpochRef.current += 1;
    if (importedPackPendingMetaRef) importedPackPendingMetaRef.current = false;
    setBackupPath(null);
    setMutationError(null);
    historyRef.current = [];
    redoRef.current = [];
    pristineRef.current = null;
    const normalized = normalizeWorkProject(ensureProjectStorage(data));
    creationNamesPendingRef.current = false;
    projectMutationRef.current = normalized;
    setProjectRaw(normalized);
    setSelectedId('root');
    return { ...diagnostic, project: normalized };
  }, [rejectMenuDepthMutation, importedPackPendingMetaRef]);

  const setMediaTags = useCallback((tags) => {
    setMediaTagsRaw(tags && typeof tags === 'object' ? tags : {});
  }, []);

  // Le même fichier peut arriver ici sous plusieurs formes de chemin, et une
  // carte héritée peut déjà en porter deux. La politique d'alias — quelle clé
  // est réemployée, ce qui est fusionné, ce qui est retiré — vit dans
  // `mediaTags.js`, avec la lecture : c'est la seule façon que le panneau, la
  // vignette et le retrait disent la même chose.
  const addMediaTag = useCallback((path, tag) => {
    setMediaTagsRaw(prev => withMediaTag(prev, path, tag));
  }, []);

  const removeMediaTag = useCallback((path, tag) => {
    setMediaTagsRaw(prev => withoutMediaTag(prev, path, tag));
  }, []);

  const deleteMediaTag = useCallback((tag) => {
    setMediaTagsRaw(prev => {
      const next = {};
      for (const [p, tags] of Object.entries(prev)) {
        const filtered = tags.filter(t => t !== tag);
        if (filtered.length > 0) next[p] = filtered;
      }
      return next;
    });
  }, []);

  const deleteMediaTagsForPath = useCallback((path) => {
    if (!path) return;
    setAudioRecipes(dropAudioRecipes(readAudioRecipes(), new Set([pathKey(path)])));
    setMediaTagsRaw(prev => {
      const key = pathKey(path);
      let changed = false;
      const next = {};
      for (const [tagPath, tags] of Object.entries(prev)) {
        if (pathKey(tagPath) === key) {
          changed = true;
        } else {
          next[tagPath] = tags;
        }
      }
      return changed ? next : prev;
    });
  }, [readAudioRecipes, setAudioRecipes]);

  const syncProjectWithoutHistory = useCallback((data, { markModified = false } = {}) => {
    const diagnostic = workProjectDepthDiagnostic(data);
    if (!diagnostic.allowed) return rejectMenuDepthMutation(diagnostic);
    historyGroupRef.current = null;
    const next = normalizeWorkProject(data);
    pristineRef.current = markModified ? null : followSystemChange(pristineRef.current, projectMutationRef.current, next);
    projectMutationRef.current = next;
    setProjectRaw((current) => {
      return JSON.stringify(next) === JSON.stringify(current) ? current : next;
    });
    return diagnostic;
  }, [rejectMenuDepthMutation]);

  // Posé par les seules entrées qui n'ont rien à perdre : nouveau projet et
  // pack ouvert pour modification (le pack d'origine reste sur le disque).
  const markPristine = useCallback(() => {
    pristineRef.current = workBaseline(projectMutationRef.current);
  }, []);

  const isPristine = useCallback(
    () => isPristineWork(pristineRef.current, projectMutationRef.current),
    [],
  );

  // Le projet tel qu'il est maintenant, sans attendre le rendu : une relecture
  // faite juste après une publication (garde de départ) doit voir le projet
  // que cette publication vient d'installer.
  const readProject = useCallback(() => projectMutationRef.current, []);

  const setProjectType = useCallback((type) => {
    const acquired = projectMutationRef.current;
    const current = creationNamesPendingRef.current
      ? { ...acquired, rootName: t('home:project.creation.rootName'), endNodeName: t('home:project.creation.endName') }
      : acquired;
    creationNamesPendingRef.current = false;
    const project = current.packMetadata?.uuid
      ? current
      : {
          ...current,
          packMetadata: {
            ...(current.packMetadata ?? DEFAULT_PACK_METADATA),
            uuid: makeId(),
          },
        };
    const next = type === 'simple'
      ? updateProjectRootEntries(
          { ...project, projectType: type },
          [project.rootEntries.find((entry) => entry.type === 'story')
            ?? project.rootEntries.find((entry) => entry.type === 'menu')?.children?.find((entry) => entry.type === 'story')
            ?? createStoryEntry({ name: '' })],
        )
      : updateProjectRootEntries({ ...project, projectType: type }, project.rootEntries ?? []);
    // Le choix du type fait partie de l'acquisition du nouveau travail. Il ne
    // constitue pas une édition auteur et ne doit donc jamais être annulable.
    syncProjectWithoutHistory(next);
    logger.info(`project:set-type type=${type}`);
  }, [syncProjectWithoutHistory]);

  const updateStoryAudio = useCallback((audio) => {
    setProject(p => {
      const simpleStoryId = p.rootEntries?.[0]?.id;
      if (!simpleStoryId) return p;
      return updateEntry(p, simpleStoryId, { audio });
    }, { action: historyAction(HISTORY_TYPE.STORY_AUDIO) });
  }, [setProject]);

  const updateProjectName = useCallback((name) => {
    setProject(p => ({ ...p, projectName: name }), { action: historyAction(HISTORY_TYPE.PROJECT_RENAME, { name }) });
  }, [setProject]);

  const updatePackMetadata = useCallback((fields) => {
    setProject(p => ({
      ...p,
      packMetadata: {
        ...(p.packMetadata ?? DEFAULT_PACK_METADATA),
        ...(fields ?? {}),
      },
    }), { action: historyAction(HISTORY_TYPE.PACK_METADATA) });
  }, [setProject]);

  const updateRootMedia = useCallback((field, value) => {
    setProject(p => {
      const next = { ...p, ...(typeof field === 'object' ? field : { [field]: value }) };
      return next;
    }, { action: historyAction(HISTORY_TYPE.ROOT_MEDIA) });
  }, [setProject]);

  const updateGlobalOption = useCallback((key, value) => {
    setProject(p => ({ ...p, globalOptions: { ...p.globalOptions, [key]: value } }), { action: historyAction(HISTORY_TYPE.GLOBAL_OPTION) });
  }, [setProject]);

  // Une modification du message global et de ses projections liees est une
  // mutation unique : undo restaure donc toujours un etat coherent.
  const updateGlobalEndMessage = useCallback((fields) => {
    setProject((project) => updateGlobalEndMessageProject(project, fields), { action: historyAction(HISTORY_TYPE.END_MESSAGE_EDIT) });
  }, [setProject]);

  const updateGlobalEndPlayback = useCallback((autoplay) => {
    setProject((project) => updateGlobalEndPlaybackProject(project, autoplay), { action: historyAction(HISTORY_TYPE.END_MESSAGE_PLAYBACK) });
  }, [setProject]);

  const addGlobalEndMessage = useCallback(() => {
    setProject((project) => ({
      ...project,
      globalOptions: {
        ...project.globalOptions,
        endNode: true,
        endMessageAutoplay: false,
      },
    }), { action: historyAction(HISTORY_TYPE.END_MESSAGE_ADD) });
  }, [setProject]);

  const attachStoryEndToGlobal = useCallback((storyId) => {
    setProject((project) => attachStoryEndToGlobalProject(project, storyId), { action: historyAction(HISTORY_TYPE.END_MESSAGE_ATTACH) });
  }, [setProject]);

  const removeGlobalEndMessage = useCallback(() => {
    setProject(removeGlobalEndMessageProject, { action: historyAction(HISTORY_TYPE.END_MESSAGE_REMOVE) });
    setSelectedId('root');
  }, [setProject]);

  // ── Menus ─────────────────────────────────────────────────────────────────

  const addMenu = useCallback((parentMenuId = null) => {
    const newMenu = createMenuEntry({ name: t('home:project.creation.folderName') });
    const current = projectMutationRef.current;
    const diagnostic = validateMenuDepthPlacement(current, parentMenuId, [newMenu]);
    const outcome = commitDepthMutation(
      diagnostic,
      (value) => appendEntry(value, parentMenuId, newMenu),
      historyAction(HISTORY_TYPE.MENU_ADD),
    );
    if (!outcome.allowed) return null;
    setSelectedId(newMenu.id);
    return newMenu.id;
  }, [commitDepthMutation]);

  const updateMenu = useCallback((menuId, fields, options = {}) => {
    // eslint-disable-next-line i18next/no-literal-string -- Clé interne de regroupement de l'historique, jamais affichée.
    const historyGroup = Object.keys(fields).length === 1 && 'name' in fields ? `name:${menuId}` : null;
    const action = historyGroup
      ? historyAction(HISTORY_TYPE.ENTRY_RENAME, { name: fields.name })
      : historyAction(HISTORY_TYPE.MENU_UPDATE, { name: entryNameIn(projectMutationRef.current, menuId) });
    setProject(p => updateEntry(p, menuId, fields), {
      historyGroup,
      action,
      ...options,
    });
  }, [setProject]);

  const deleteEntries = useCallback((ids, type) => {
    const current = projectMutationRef.current;
    const targets = ids.filter(id => canDeleteEntry(current, id));
    if (!targets.length) return;
    const details = type === HISTORY_TYPE.ENTRIES_DELETE
      ? { count: targets.length }
      : { name: entryNameIn(current, targets[0]) };
    setProject(removeEntries(current, targets), { action: historyAction(type, details) });
    setSelectedId('root');
  }, [setProject]);

  const deleteMenu = useCallback((menuId) => {
    deleteEntries([menuId], HISTORY_TYPE.MENU_DELETE);
  }, [deleteEntries]);

  const promoteMenuToRoot = useCallback((menuId) => {
    const promotedMenuName = entryNameIn(projectMutationRef.current, menuId);
    setProject(p => {
      const menu = (p.rootEntries ?? []).find(e => e.id === menuId);
      if (!menu) return p;
      const rest = (p.rootEntries ?? []).filter(e => e.id !== menuId);
      const promotedChildren = (menu.children ?? []).map((child) => applyPromotedMenuDefaultsToChild(child, menu));
      const promotedRest = rest.map((entry) => rewritePromotedEntryNavigation(entry, menu.id));
      const promoted = [...promotedChildren, ...promotedRest];
      const promotedName = typeof menu.name === 'string' ? menu.name.trim() : '';
      const next = {
        ...p,
        ...(promotedName && p.projectType === 'pack'
          // Le titre suit le dossier promu ; un nom libre déjà choisi reste le nom du ZIP.
          ? { packMetadata: { ...(p.packMetadata ?? DEFAULT_PACK_METADATA), title: promotedName, ...(hasConfirmedFreeExportName(p) ? {} : { namingMode: 'convention' }) } }
          : {}),
        rootAudio: menu.audio ?? p.rootAudio,
        rootImage: menu.image ?? p.rootImage,
        thumbnailImage: p.thumbnailImage ?? menu.image ?? p.rootImage,
        sameImage: p.sameImage || (!p.thumbnailImage && !!(menu.image ?? p.rootImage)),
        nightModeReturn: rewritePromotedRootTarget(p.nightModeReturn, menu.id),
        nightModeHomeReturn: rewritePromotedRootTarget(p.nightModeHomeReturn, menu.id),
        nativeGraph: menu.nativeGraph ?? p.nativeGraph ?? null,
      };
      return updateProjectRootEntries(
        next,
        promoted
      );
    }, { action: historyAction(HISTORY_TYPE.MENU_PROMOTE, { name: promotedMenuName }) });
    setSelectedId('root');
  }, [setProject]);

  const demoteRootToMenu = useCallback(() => {
    const current = projectMutationRef.current;
    const candidateMenu = { type: 'menu', children: current.rootEntries ?? [] };
    const diagnostic = validateMenuDepthPlacement(current, null, [candidateMenu]);
    const outcome = commitDepthMutation(diagnostic, (p) => {
      const currentEntries = p.rootEntries ?? [];
      if (!currentEntries.length) return p;
      const newMenu = createMenuEntry({
        name: p.rootName || p.packMetadata?.title || p.projectName || t('home:project.creation.packName'),
        audio: p.rootAudio ?? null,
        image: p.rootImage ?? null,
        children: currentEntries,
      });
      return {
        ...p,
        rootAudio: null,
        rootImage: null,
        thumbnailImage: null,
        sameImage: false,
        rootEntries: followNewFolder(p, currentEntries.map((entry) => entry.id), [newMenu]).rootEntries,
      };
    }, historyAction(HISTORY_TYPE.ROOT_DEMOTE));
    if (!outcome.allowed) return outcome;
    setSelectedId('root');
    return outcome;
  }, [commitDepthMutation]);

  // ── Items ─────────────────────────────────────────────────────────────────

  const addStory = useCallback((menuId, audioPath, options = {}) => {
    const current = projectMutationRef.current;
    if (current.projectType === 'simple' && !menuId) {
      // Un projet simple n'a qu'une histoire, la seule lue par l'éditeur, la
      // validation et le moteur : un son déposé à la racine devient son
      // « Audio du récit », jamais une seconde histoire cachée.
      const simpleStory = current.rootEntries?.[0];
      if (!simpleStory || !audioPath) return null;
      if (simpleStory.audio) {
        setMutationError({
          title: createElement(HomeText, { messageKey: 'home:project.audio.errorTitle' }),
          message: { key: 'home:project.audio.alreadySet', params: {} },
        });
        return null;
      }
      setProject(p => updateEntry(p, simpleStory.id, { audio: audioPath }), { action: historyAction(HISTORY_TYPE.STORY_AUDIO) });
      return null;
    }
    const autoName = nameFromPath(audioPath);
    const explicitName = typeof options.name === 'string' ? options.name.trim() : '';
    const hasImportedAudio = !!audioPath;
    const newStory = createStoryEntry({
      name: explicitName || autoName || t('home:project.creation.storyName'),
      audio: audioPath || null,
      ...(hasImportedAudio
        ? importedStoryPlayback(!menuId)
        : {}),
    });
    setProject(p => appendEntries(p, menuId, [newStory], options.anchor), { action: historyAction(HISTORY_TYPE.STORY_ADD, { name: newStory.name }) });
    if (options.selectionRevision === undefined || options.selectionRevision === selectionRef.current.revision) {
      setSelectedId(newStory.id, { fromVoice: options.selectionRevision !== undefined });
    }
    return newStory.id;
  }, [setProject]);

  const addZip = useCallback((menuId, zipPath, preferredName = null, coverImage = null, coverAudio = null, packIdentity = {}) => {
    if (projectMutationRef.current.projectType === 'simple') {
      // Un projet simple n'a qu'une histoire : un pack ajouté serait une
      // seconde entrée racine, ni affichée ni générée.
      setMutationError({
        title: createElement(HomeText, { messageKey: 'home:project.simple.errorTitle' }),
        message: { key: 'home:project.simple.zipRefused', params: {} },
      });
      return null;
    }
    const name = normalizeImportedTitle(preferredName)
      || sanitizeImportedName(basenameNoExt(zipPath), t('home:project.creation.importedZip'));
    const newZip = createZipEntry({ name, zipPath: zipPath || null, coverImage, coverAudio, ...packIdentity });
    setProject(p => appendEntry(p, menuId, newZip), { action: historyAction(HISTORY_TYPE.ZIP_ADD, { name: newZip.name }) });
    setSelectedId(newZip.id);
    return newZip.id;
  }, [setProject]);

  const updateItem = useCallback((itemId, fields, options = {}) => {
    // eslint-disable-next-line i18next/no-literal-string -- Clé interne de regroupement de l'historique, jamais affichée.
    const historyGroup = Object.keys(fields).length === 1 && 'name' in fields ? `name:${itemId}` : null;
    const action = historyGroup
      ? historyAction(HISTORY_TYPE.ENTRY_RENAME, { name: fields.name })
      : historyAction(HISTORY_TYPE.ITEM_UPDATE, { name: entryNameIn(projectMutationRef.current, itemId) });
    setProject(p => updateEntry(p, itemId, fields), {
      historyGroup,
      action,
      ...options,
    });
  }, [setProject]);

  const bulkUpdateItems = useCallback((ids, getFields) => {
    setProject(p => updateValidEntries(p, ids, getFields).project, {
      action: historyAction(HISTORY_TYPE.ITEMS_UPDATE, { count: ids.length }),
    });
  }, [setProject]);

  // Même geste groupé, avec refus : `getFields(entry)` revalide chaque entrée du projet vivant et rend
  // les champs à écrire, ou rien. Seules les entrées retenues comptent ; aucune : ni changement ni étape.
  const updateValidItems = useCallback((ids, getFields) => {
    const { project: next, updatedIds } = updateValidEntries(projectMutationRef.current, ids, getFields);
    if (updatedIds.length > 0) {
      setProject(next, { action: historyAction(HISTORY_TYPE.ITEMS_UPDATE, { count: updatedIds.length }) });
    }
    return updatedIds;
  }, [setProject]);

  const bulkDeleteItems = useCallback((ids) => {
    deleteEntries(ids, HISTORY_TYPE.ENTRIES_DELETE);
  }, [deleteEntries]);

  const deleteItem = useCallback((itemId) => {
    deleteEntries([itemId], HISTORY_TYPE.ENTRY_DELETE);
  }, [deleteEntries]);

  const replaceStoriesWithAssembly = useCallback((options) => {
    // Projet vivant, pas celui du dernier rendu : un rendu long laisse l'arbre se modifier (et la surface
    // qui a lancé l'appel peut être démontée).
    const outcome = replaceStoriesWithAssembledStory(projectMutationRef.current, options);
    if (!outcome.ok) return outcome;
    setProject(outcome.project, { action: historyAction(HISTORY_TYPE.STORIES_ASSEMBLE) });
    setSelectedId(outcome.retainedId);
    return outcome;
  }, [setProject]);

  // Remplace un ZIP par des entrées éditables (story/menu) issues de l'extraction
  const replaceZipWithEntries = useCallback((menuId, itemId, entries) => {
    const current = projectMutationRef.current;
    const diagnostic = validateMenuDepthPlacement(current, menuId, entries);
    const outcome = commitDepthMutation(
      diagnostic,
      (value) => replaceEntryWithEntries(value, menuId, itemId, entries),
      historyAction(HISTORY_TYPE.ZIP_EXTRACT),
    );
    if (!outcome.allowed) return outcome;
    setSelectedId('root');
    return outcome;
  }, [commitDepthMutation]);

  const pasteEntriesToMenu = useCallback((targetMenuId, entries) => {
    const current = projectMutationRef.current;
    const diagnostic = validateMenuDepthPlacement(current, targetMenuId, entries);
    return commitDepthMutation(
      diagnostic,
      (value) => appendEntries(value, targetMenuId, entries),
      historyAction(HISTORY_TYPE.ENTRIES_PASTE, { count: entries.length }),
    );
  }, [commitDepthMutation]);

  const cutPasteEntriesToMenu = useCallback((sourceIds, targetMenuId) => {
    const current = projectMutationRef.current;
    const targetPath = targetMenuId == null ? [] : (findEntryPath(current, targetMenuId) ?? []);
    // Le collage n'a pas de survol pour prévenir : le refus est dit, comme
    // celui de profondeur, et l'appelant garde la coupe pour un autre essai.
    if (targetPath.some((entry) => sourceIds.includes(entry.id))) {
      const rejection = {
        allowed: false,
        code: MENU_CYCLE_CODE,
        title: MENU_CYCLE_PASTE_TITLE,
        message: MENU_CYCLE_PASTE_MESSAGE,
        titleRef: MENU_CYCLE_PASTE_TITLE_REF,
        messageRef: MENU_CYCLE_PASTE_MESSAGE_REF,
      };
      setMutationError(rejection);
      return rejection;
    }
    const diagnostic = validateMenuDepthMove(current, sourceIds, targetMenuId);
    return commitDepthMutation(
      diagnostic,
      (value) => cutPasteEntries(value, sourceIds, targetMenuId),
      historyAction(HISTORY_TYPE.ENTRIES_MOVE, { count: sourceIds.length }),
    );
  }, [commitDepthMutation]);

  const duplicateEntry = useCallback((nodeId) => {
    const current = projectMutationRef.current;
    const entry = findEntryById(current, nodeId);
    if (!entry) return { allowed: false, code: 'entry_missing' };
    const parentMenuId = findParentMenuId(current, nodeId);
    // La duplication d'un Dossier conserve réellement tout son sous-arbre ; la
    // garde de placement est donc calculée sur cette copie complète.
    const clone = deepCloneEntry(entry);
    const diagnostic = validateMenuDepthPlacement(current, parentMenuId, [clone]);
    return commitDepthMutation(
      diagnostic,
      (value) => insertEntryAfter(value, nodeId, clone),
      historyAction(HISTORY_TYPE.ENTRY_DUPLICATE, { name: entry.name }),
    );
  }, [commitDepthMutation]);

  const removeMediaReferences = useCallback((path) => {
    setProject(p => clearMediaReferences(p, path), { action: historyAction(HISTORY_TYPE.MEDIA_UNLINK) });
  }, [setProject]);

  // Atelier audio : une étape d'historique chacun (`audioProjectActions.js`), recettes hors historique.
  const replaceAudioEverywhere = useCallback(
    (fromPath, toPath) => commitReplaceEverywhere({ read: () => projectMutationRef.current, setProject }, fromPath, toPath),
    [setProject],
  );
  const replaceTrimmedSounds = useCallback(
    replacements => commitAudioReplacements({ read: () => projectMutationRef.current, setProject }, replacements),
    [setProject],
  );
  const assignAudioToField = useCallback(
    (target, path) => commitAssignAudio({ read: () => projectMutationRef.current, setProject }, target, path),
    [setProject],
  );

  const reorderMenuItems = useCallback((menuId, newItems) => {
    setProject(p => reorderMenuVisibleChildren(p, menuId, newItems), { action: historyAction(HISTORY_TYPE.ENTRIES_REORDER) });
  }, [setProject]);

  const reorderRootItems = useCallback((newItems) => {
    setProject(p => reorderRootVisibleEntries(p, newItems), { action: historyAction(HISTORY_TYPE.ENTRIES_REORDER) });
  }, [setProject]);

  const reorderMenus = useCallback((newMenus) => {
    setProject(p => reorderTopLevelMenus(p, newMenus), { action: historyAction(HISTORY_TYPE.ENTRIES_REORDER) });
  }, [setProject]);

  const moveItemToMenu = useCallback((itemIdOrIds, fromMenuId, toMenuId, anchorId = null, insertPosition = 'inside') => {
    const itemIds = Array.isArray(itemIdOrIds) ? itemIdOrIds : [itemIdOrIds];
    if (itemIds.length === 0) return { allowed: false, code: 'empty_selection' };
    const current = projectMutationRef.current;
    const targetPath = toMenuId == null ? [] : (findEntryPath(current, toMenuId) ?? []);
    if (targetPath.some((entry) => itemIds.includes(entry.id))) {
      const rejection = { allowed: false, code: MENU_CYCLE_CODE };
      setMutationError({ ...rejection, titleRef: MENU_CYCLE_TITLE_REF, messageRef: MENU_CYCLE_MESSAGE_REF });
      return rejection;
    }
    const diagnostic = validateMenuDepthMove(current, itemIds, toMenuId);
    // Avant/après une ancre, pour un élément comme pour une sélection ; une
    // ancre comprise dans la sélection n'a plus de place : fin du dossier.
    if (anchorId && insertPosition !== 'inside' && !itemIds.includes(anchorId)) {
      return commitDepthMutation(
        diagnostic,
        (value) => moveEntriesNextTo(value, itemIds, anchorId, insertPosition),
        historyAction(HISTORY_TYPE.ENTRIES_MOVE, { count: itemIds.length }),
      );
    }
    return commitDepthMutation(
      diagnostic,
      (value) => moveEntriesToContainer(value, itemIds, toMenuId),
      historyAction(HISTORY_TYPE.ENTRIES_MOVE, { count: itemIds.length }),
    );
  }, [commitDepthMutation]);

  // ── Sélection ─────────────────────────────────────────────────────────────

  const getSelectedNode = useCallback(() => {
    if (selectedId === 'root') {
      const simpleStory = project.rootEntries?.find((entry) => entry.type === 'story') ?? null;
      return { type: 'root', ...project, storyAudio: simpleStory?.audio ?? null };
    }
    const entry = findEntryById(project, selectedId);
    if (!entry) return null;
    if (entry.type === 'menu') {
      return {
        type: 'menu',
        ...entry,
        items: (entry.children ?? []).filter((child) => child.type !== 'menu'),
      };
    }
    return entry;
  }, [selectedId, project]);

  const getParentMenuId = useCallback((itemId) => {
    return findParentMenuId(project, itemId);
  }, [project]);

  return {
    project, setProject, setProjectWithDepthGuard, loadProject, resetProject, syncProjectWithoutHistory,
    markPristine, isPristine, readProject,
    workEpochRef,
    mutationError, clearMutationError, reportMissingAudioTarget,
    savePath, setSavePath, backupPath,
    selectedId, setSelectedId, selectionRef,
    canUndo, undo, canRedo, redo, relocateHistory, readHistoryMark,
    setProjectType, updateStoryAudio,
    updateProjectName, updatePackMetadata, updateRootMedia, updateGlobalOption, updateGlobalEndMessage, updateGlobalEndPlayback, addGlobalEndMessage, attachStoryEndToGlobal, removeGlobalEndMessage,
    addMenu, updateMenu, deleteMenu, promoteMenuToRoot, demoteRootToMenu,
    addStory, addZip, updateItem, bulkUpdateItems, updateValidItems, bulkDeleteItems, deleteItem, replaceZipWithEntries,
    replaceStoriesWithAssembly,
    pasteEntriesToMenu, cutPasteEntriesToMenu, duplicateEntry,
    removeMediaReferences, replaceAudioEverywhere, replaceTrimmedSounds, assignAudioToField,
    reorderMenuItems, reorderRootItems, reorderMenus, moveItemToMenu,
    getSelectedNode, getParentMenuId,
    audioRecipes, readAudioRecipes, setAudioRecipes,
    mediaTags, readMediaTags, setMediaTags, addMediaTag, removeMediaTag, deleteMediaTag, deleteMediaTagsForPath,
  };
}
