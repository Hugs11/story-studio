import { hasAudioRecipes } from './audioRecipes.js';
// Pure decision helpers for the autosave loop.
// The React hook useAutosave() consumes these directly so the branching is
// covered by Node-side tests without spinning up the Tauri/React runtime.

import { visitProjectEntries } from './projectModel/index.js';
import { isAdvancedProject } from './projectModel/envelope.js';
import { hasProjectTree } from './projectWorkState.js';

export const AUTOSAVE_ACTIONS = Object.freeze({
  SKIP_BUSY: 'skip-busy',
  SKIP_UNCHANGED: 'skip-unchanged',
  SKIP_EMPTY: 'skip-empty',
  SKIP_NO_TARGET: 'skip-no-target',
  SAVE_EXPLICIT: 'save-explicit',
  AUTOSAVE_EPHEMERAL: 'autosave-ephemeral',
  AUTOSAVE_EXISTING: 'autosave-existing',
  AUTOSAVE_NEW: 'autosave-new',
});

export function decideAutosaveAction({
  isSaving = false,
  currentSnapshot,
  savedSnapshot,
  isDirty = false,
  savePath = null,
  workspaceDir = null,
  autoSavePath = null,
  sessionMode = 'project',
  ephemeralSnapshotPath = null,
  lastEphemeralSnapshot = null,
  lastExplicitAutosave = null,
} = {}) {
  if (isSaving) return { kind: AUTOSAVE_ACTIONS.SKIP_BUSY };
  if (currentSnapshot === savedSnapshot) return { kind: AUTOSAVE_ACTIONS.SKIP_UNCHANGED };
  if (sessionMode === 'ephemeral' && currentSnapshot === lastEphemeralSnapshot) {
    return { kind: AUTOSAVE_ACTIONS.SKIP_UNCHANGED };
  }
  if (!isDirty) return { kind: AUTOSAVE_ACTIONS.SKIP_EMPTY };
  // Un projet enregistré dont la session éphémère n'a pas pu être promue
  // (dépendances encore dans le dossier de session, transfert incomplet) :
  // l'écriture silencieuse de son fichier le déclarerait enregistré alors que
  // ses médias vivent dans un dossier voué au nettoyage. L'instantané de
  // session, lui, ne déclare rien ; le prochain enregistrement manuel tranche.
  if (savePath && sessionMode !== 'ephemeral') {
    // Le même travail a déjà été traité pour ce fichier par une échéance
    // précédente — écrit sans être déclaré enregistré (transfert différé), ou
    // refusé par le disque — et rien n'a été enregistré depuis : le réécrire
    // ne ferait que pousser les versions de sécurité utiles, ou répéter le
    // même échec. Un enregistrement manuel entre-temps change `savedSnapshot`
    // et rend la main à l'échéance.
    if (lastExplicitAutosave
      && lastExplicitAutosave.path === savePath
      && lastExplicitAutosave.snapshot === currentSnapshot
      && lastExplicitAutosave.savedSnapshot === savedSnapshot) {
      return { kind: AUTOSAVE_ACTIONS.SKIP_UNCHANGED };
    }
    return { kind: AUTOSAVE_ACTIONS.SAVE_EXPLICIT, path: savePath };
  }
  if (sessionMode === 'ephemeral') {
    if (!workspaceDir || !ephemeralSnapshotPath) return { kind: AUTOSAVE_ACTIONS.SKIP_NO_TARGET };
    return { kind: AUTOSAVE_ACTIONS.AUTOSAVE_EPHEMERAL, path: ephemeralSnapshotPath, workspaceDir };
  }
  if (!workspaceDir) return { kind: AUTOSAVE_ACTIONS.SKIP_NO_TARGET };
  if (autoSavePath) return { kind: AUTOSAVE_ACTIONS.AUTOSAVE_EXISTING, path: autoSavePath };
  return { kind: AUTOSAVE_ACTIONS.AUTOSAVE_NEW, workspaceDir };
}

function hasPath(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const STORY_CONTROL_DEFAULTS = Object.freeze({
  autoplay: false,
  wheel: false,
  pause: true,
  ok: false,
  home: true,
});

const STORY_PROMPT_CONTROL_DEFAULTS = Object.freeze({
  autoplay: true,
  wheel: false,
  pause: false,
  ok: true,
  home: true,
});

function controlsMatchDefaults(settings, defaults) {
  const controls = settings ?? {};
  return Object.entries(defaults).every(([key, value]) => (controls[key] ?? value) === value);
}

function hasObjectContent(value) {
  return !!value && typeof value === 'object' && Object.keys(value).length > 0;
}

function hasUserStorySettings(entry) {
  return !!entry.treeColor
    || !!entry.nativeStageId
    || !!entry.nativeReference
    || !!entry.autoGenerateImage
    || hasObjectContent(entry.individualOptions)
    || !controlsMatchDefaults(entry.controlSettings, STORY_CONTROL_DEFAULTS)
    || !controlsMatchDefaults(entry.afterPlaybackPromptControlSettings, STORY_PROMPT_CONTROL_DEFAULTS)
    || hasPath(entry.afterPlaybackPromptAudio)
    || !!entry.afterPlaybackPromptOkTarget
    || !!entry.afterPlaybackPromptHomeTarget
    || !!entry.afterPlaybackPromptHomeNone
    || (Array.isArray(entry.afterPlaybackSequence) && entry.afterPlaybackSequence.length > 0)
    || !!entry.afterPlaybackHomeStep
    || !!entry.returnAfterPlay
    || !!entry.returnOnHome
    || !!entry.returnOnHomeNone
    || !!entry.titleReturnOnHome
    || !!entry.titleReturnOnHomeNone
    || !!entry.titleControlSettings;
}

// L'histoire pré-créée du mode simple (nom vide, aucun média) n'est pas un
// contenu utilisateur : sans ce filtre, une session simple vierge écrivait
// immédiatement un snapshot de récupération, proposé ensuite comme « projet
// récupérable » alors que rien n'a été saisi.
function isPristinePlaceholderStory(entry) {
  return entry?.type === 'story'
    && !String(entry.name ?? '').trim()
    && !hasPath(entry.audio)
    && !hasPath(entry.itemAudio)
    && !hasPath(entry.itemImage)
    && !hasUserStorySettings(entry);
}

export function isProjectWorthAutosaving(project, mediaLibraryPaths = [], totalMediaCount = 0, audioRecipes = {}) {
  if (!project) return false;
  if (hasAudioRecipes(audioRecipes)) return true;
  // Un projet avancé porte son document d'auteur depuis l'acquisition : il n'a
  // ni arbre, ni médias racine, ni titre obligatoire à inventorier, et l'absence
  // des trois ne le rend pas vide. Le juger sur l'inventaire Libre reviendrait à
  // refuser tout snapshot à un graphe ou un contexte édité — c'est la même
  // lecture que `isProjectDirty`, qui décide de la sauvegarde explicite.
  if (isAdvancedProject(project)) return true;
  // Check media presence before projectType so imported folders/AI media trigger autosave
  if (mediaLibraryPaths.length > 0) return true;
  if (totalMediaCount > 0) return true;
  // L'avancé est déjà sorti plus haut : ce qui reste sans arbre est un accueil
  // sans projet, et l'inventaire Libre qui suit n'aurait rien à parcourir.
  if (!hasProjectTree(project)) return false;
  // Un nom saisi est déjà un contenu utilisateur (en mode simple, le champ
  // « Nom de l'histoire » écrit projectName, pas le nom de l'entrée story).
  if (String(project.projectName ?? '').trim() || String(project.packMetadata?.title ?? '').trim()) return true;
  if (hasPath(project.rootAudio) || hasPath(project.rootImage) || hasPath(project.thumbnailImage) || hasPath(project.nightModeAudio)) return true;
  let meaningfulCount = 0;
  visitProjectEntries(project, (entry) => {
    if (isPristinePlaceholderStory(entry)) return;
    meaningfulCount += 1;
  });
  return meaningfulCount > 0;
}

export const BACKUP_SUFFIX = /\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.mbah$/;

// Given a directory listing of backup files for the same baseName, returns the
// filenames that must be removed so that only `keep` most recent stay.
// Filenames sort lexicographically — backupProjectFile() always names them
// `<base>.<ISO-timestamp>.mbah`, so a plain sort yields chronological order.
export function selectStaleAutosaveBackups(entries, baseName, keep) {
  const keepCount = Math.max(0, Number(keep) || 0);
  const candidates = (entries ?? [])
    .filter((entry) => entry?.isFile && typeof entry.name === 'string')
    .filter((entry) => entry.name.startsWith(`${baseName}.`)
      && entry.name.search(BACKUP_SUFFIX) === baseName.length)
    .map((entry) => entry.name)
    .sort()
    .reverse();
  return candidates.slice(keepCount);
}
