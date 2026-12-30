import { relinkMediaTags } from './missingMediaRelink.js';
import { claimProjectAccess, releaseProjectAccess, withProjectSaveAccess } from './projectSessionAccess.js';
import { FILE_REFRESH_THROTTLE_MS, readPathExistence, readPathSnapshot } from './fileMetadataCache.js';
import { translateImport as t, importPresentationError } from '../i18n/importPresentation.js';
import { isRustMessageCode, presentUserMessage, rustMessageEnvelope } from '../i18n/userMessage.js';
import { withProjectMediaOutput } from './projectMediaOutput';
import { announceSavedSubscriptions } from './mediaSubscriptionSource.js';
import { open, save } from '@tauri-apps/plugin-dialog';
import { documentDir, join } from '@tauri-apps/api/path';
import { readTextFile, writeTextFile, copyFile, mkdir, rename, remove, exists, readDir } from '@tauri-apps/plugin-fs';
import { sanitizeProjectPrefix } from '../utils/projectPrefix';
import { isFallbackProjectName, suggestProjectName } from './projectSaveName.js';
import { createAdvancedViewBridge } from './advancedGraphView/advancedViewBridge.js';
import {
  basename,
  basenameNoExt,
  dirname,
  isPathInside,
  joinPath,
  pathKey,
} from '../utils/fileUtils';
import { TEMP_IMAGES_DIR, LEGACY_TEMP_IMAGES_DIR } from '../utils/tempDirs';
import {
  decodeProjectFile,
  encodeProjectFile,
  projectFileBody,
  projectPreviewThumbnail,
  projectToRustExport,
  readMediaBindings,
  readProjectFilePreview,
  resolveMediaBindingStatuses,
  walkProjectMediaReferences,
} from './projectModel';
import {
  fromProjectRelativeMediaPath,
  mapProjectMediaPaths,
  relativizeProjectMediaPaths,
  toProjectRelativeMediaPath,
} from './projectMediaPaths';
import { BACKUP_SUFFIX, isProjectWorthAutosaving, selectStaleAutosaveBackups } from './autosaveDecision';
import { withDeclaredWrite } from './catalogueWrites.js';
import { KEYS, read as readSetting, write as writeSetting } from './persistentSettings';
import {
  EXPORTS,
  FICHIERS_IMPORTES,
  IMAGES_GENEREES,
  MANAGED_PROJECT_DIRS,
  SAUVEGARDES,
  VERSIONS_SECURITE,
  ZIPS_EXTRAITS,
} from './workspaceDirs';
import { chooseCompatibleProjectPath, storedFolderCandidateForLegacyPath, workspaceFallbackForProjectRelativePath } from './projectPathCompatibility';
import { audioRecipePaths, audioRecipeProductPaths, dropAudioRecipes, hasAudioRecipes, hasOpaqueAudioRecipes, mapAudioRecipePaths } from './audioRecipes.js';
import { mapKnownRecipeText, prepareOpaqueRecipeActivation } from './projectModel/opaqueRecipeBytes.js';
import { reconcileMediaLibraryPaths } from './mediaLibrary';
import { collectSessionBoundReferences } from './sessionMediaTriage';
import { isAudioExtension } from '../utils/mediaFormats';
import {
  imageEditMetadataPath,
  readImageEditMetadata,
  readReopenableImageEdit,
  refreshImageEditSource,
  supportsImageEditMetadata,
  withImageEditSourcePath,
  writeImageEditMetadata,
} from './imageEditMetadata';

const PROJECT_OPEN_KEYS = [KEYS.LAST_OPEN_PROJECT_DIR, KEYS.LAST_PROJECT_DIR];
const PROJECT_SAVE_KEYS = [KEYS.LAST_SAVE_PROJECT_DIR, KEYS.LAST_PROJECT_DIR];
const RECENT_PROJECT_LIMIT = 8;
const BACKUP_DIR_NAME = '.story-studio-backups';

// La copie d'un projet jamais enregistré n'est qu'un filet pour le travail
// courant. Ne jamais effacer le fichier que l'auteur vient d'enregistrer dessus.
export async function discardProjectAutosave(path, savedPath = null) {
  if (!path || (savedPath && pathKey(path) === pathKey(savedPath))) return;
  await withDeclaredWrite({ kind: 'projectSave', paths: [path] }, () => remove(path));
}
// Caracteres interdits dans un nom de fichier `.mbah` propose a l'utilisateur.
const FILENAME_FORBIDDEN_CHARS = /[<>:"/\\|?*\[\]+]/g;

function sanitizeProjectFilename(name, fallback = 'mon-projet') {
  return String(name || fallback).trim().replace(FILENAME_FORBIDDEN_CHARS, '_');
}

async function projectSaveFilename(project, currentSavePath = null) {
  let documentTitle = null;
  if (project?.authoringMode === 'advanced') {
    try {
      // Lire ce payload précis évite de nommer le fichier depuis une vue UI
      // encore associée au document précédent ou au titre avant renommage.
      const view = await createAdvancedViewBridge().readGraphView(project.authoring.payload);
      if (view?.metadata?.title?.presence === 'value') documentTitle = view.metadata.title.value;
    } catch {
      // Une lecture indisponible ne doit pas empêcher de conserver le travail.
      // Le nom local (ou celui du fichier existant) reste utilisable en repli.
    }
  }
  return sanitizeProjectFilename(suggestProjectName(project, {
    documentTitle,
    currentFileName: currentSavePath ? basenameNoExt(currentSavePath) : '',
  }));
}

function getStoredDir(keys) {
  for (const key of keys) {
    const value = readSetting(key);
    if (value) return value;
  }
  return undefined;
}

function saveProjectDir(key, filePath) {
  if (!filePath) return;
  const dir = filePath.replace(/[\\/][^\\/]+$/, '');
  if (dir) writeSetting(key, dir);
}

async function getDefaultWorkspaceDir() {
  const docs = await documentDir();
  return join(docs, 'story-studio');
}

export async function getWorkspaceDir() {
  const saved = readSetting(KEYS.WORKSPACE_DIR);
  if (saved?.trim()) return saved;
  return getDefaultWorkspaceDir();
}

function setWorkspaceDir(path) {
  if (path?.trim()) writeSetting(KEYS.WORKSPACE_DIR, path);
}

export async function ensureWorkspaceDir() {
  const dir = await getWorkspaceDir();
  setWorkspaceDir(dir);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function pickWorkspaceDir() {
  const current = await getWorkspaceDir();
  const chosen = await open({
    directory: true,
    multiple: false,
    defaultPath: current,
    title: t('native:project.workspace.title'),
  });
  if (!chosen) return null;
  setWorkspaceDir(chosen);
  await mkdir(chosen, { recursive: true });
  return chosen;
}

function projectNameFromPath(path) {
  return basenameNoExt(path).trim();
}

function withLocalProjectNameForPath(project, path, { force = false } = {}) {
  const stem = projectNameFromPath(path);
  if (!stem) return project;
  if (!force && !isFallbackProjectName(project?.projectName)) return project;
  return { ...project, projectName: stem };
}

export function getRecentProjects() {
  try {
    const raw = readSetting(KEYS.RECENT_PROJECTS);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => entry && typeof entry.path === 'string' && entry.path.trim());
  } catch {
    return [];
  }
}

export function rememberRecentProject(project, path) {
  if (!path) return [];
  const existing = getRecentProjects();
  const normalizedPath = pathKey(path);
  const nextEntry = {
    path,
    projectName: project?.projectName?.trim() || basenameNoExt(path) || t('import:project.unnamed.label'),
    name: project?.projectName?.trim() || basenameNoExt(path) || t('import:project.unnamed.label'),
    projectType: project?.projectType || 'pack',
    thumbnailImage: projectPreviewThumbnail(project),
    updatedAt: Date.now(),
  };
  const next = [
    nextEntry,
    ...existing.filter((entry) => pathKey(entry.path) !== normalizedPath),
  ].slice(0, RECENT_PROJECT_LIMIT);
  writeSetting(KEYS.RECENT_PROJECTS, JSON.stringify(next));
  return next;
}

export function forgetRecentProject(path) {
  if (!path) return getRecentProjects();
  const normalizedPath = pathKey(path);
  const next = getRecentProjects()
    .filter((entry) => pathKey(entry.path) !== normalizedPath);
  writeSetting(KEYS.RECENT_PROJECTS, JSON.stringify(next));
  return next;
}

/** Détecte si un chemin est une image temporaire produite par Story Studio */
function isTempImage(path) {
  if (typeof path !== 'string') return false;
  const normalized = pathKey(path);
  return normalized.includes(`/${TEMP_IMAGES_DIR}/`)
    || normalized.includes(`/${LEGACY_TEMP_IMAGES_DIR}/`);
}

function hasPath(path) {
  return typeof path === 'string' && path.trim().length > 0;
}

function normalizePath(path) {
  return pathKey(path)
    .replace(/\/+/g, '/')
    .replace(/\/$/, '');
}

function getProjectDir(savePath) {
  return dirname(savePath);
}

function splitFileName(fileName) {
  const match = String(fileName || '').match(/^(.*?)(\.[^.]*)?$/);
  return {
    stem: match?.[1] || 'asset',
    ext: match?.[2] || '',
  };
}

function getProjectAssetsDir(savePath) {
  const projectDir = getProjectDir(savePath);
  const projectBaseName = basenameNoExt(savePath);
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  return joinPath(projectDir, `${projectBaseName}_assets`);
}

function relativizeTagKeys(tags, mbahDir) {
  if (!tags || typeof tags !== 'object') return {};
  const result = {};
  for (const [path, tagList] of Object.entries(tags)) {
    if (Array.isArray(tagList) && tagList.length > 0) {
      result[toProjectRelativeMediaPath(path, mbahDir)] = tagList;
    }
  }
  return result;
}

async function resolveLoadedProjectPath(maybeRelativePath, mbahDir, workspaceDir, cache) {
  if (!hasPath(maybeRelativePath)) return maybeRelativePath;
  if (!maybeRelativePath.startsWith('./') && !maybeRelativePath.startsWith('../')) return maybeRelativePath;

  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const cacheKey = `${mbahDir}\n${workspaceDir}\n${maybeRelativePath}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const projectPath = fromProjectRelativeMediaPath(maybeRelativePath, mbahDir);
  const workspacePath = workspaceFallbackForProjectRelativePath(maybeRelativePath, workspaceDir);
  if (!workspacePath || normalizePath(projectPath) === normalizePath(workspacePath)) {
    cache.set(cacheKey, projectPath);
    return projectPath;
  }

  const [projectExists, workspaceExists] = await Promise.all([
    readPathExistence(projectPath),
    readPathExistence(workspacePath),
  ]);
  const resolvedPath = chooseCompatibleProjectPath(maybeRelativePath, projectPath, workspaceDir, {
    projectExists,
    workspaceExists,
  });
  cache.set(cacheKey, resolvedPath);
  return resolvedPath;
}

// Entrée du catalogue restée à l'emplacement d'avant le rangement du projet dans son dossier (voir
// `storedFolderCandidateForLegacyPath`) : sans cette reprise, « Associer à… » ou un glisser depuis la médiathèque
// écrivaient dans le projet un chemin absent, aussitôt signalé « introuvable ».
async function resolveLegacyLibraryPath(path, workspaceDir, folder) {
  const candidate = storedFolderCandidateForLegacyPath(path, workspaceDir, folder);
  if (!candidate) return path;
  const [previousExists, candidateExists] = await Promise.all([readPathExistence(path), readPathExistence(candidate)]);
  return previousExists === false && candidateExists === true ? candidate : path;
}

async function resolveLoadedProjectPaths(project, mbahDir, workspaceDir, cache) {
  const cloned = structuredClone(project);
  for (const ref of walkProjectMediaReferences(cloned, { includeRelativeZipCovers: true })) {
    ref.obj[ref.key] = await resolveLoadedProjectPath(ref.path, mbahDir, workspaceDir, cache);
  }
  return cloned;
}

async function absolutizeTagKeysWithCompatibility(tags, mbahDir, workspaceDir, cache) {
  if (!tags || typeof tags !== 'object') return {};
  const result = {};
  for (const [path, tagList] of Object.entries(tags)) {
    if (!Array.isArray(tagList) || tagList.length === 0) continue;
    const resolvedPath = await resolveLoadedProjectPath(path, mbahDir, workspaceDir, cache);
    result[resolvedPath] = tagList;
  }
  return result;
}

function isManagedProjectPath(path, savePath) {
  if (!hasPath(path) || !hasPath(savePath)) return false;
  const workspaceDir = readSetting(KEYS.WORKSPACE_DIR);
  if (isManagedWorkspacePath(path, workspaceDir)) return true;
  const projectDir = getProjectDir(savePath);
  if (isPathInside(path, projectDir)) return true;
  if (isPathInside(path, getProjectAssetsDir(savePath))) return true;
  return MANAGED_PROJECT_DIRS.some((dirName) => isPathInside(path, joinPath(projectDir, dirName)));
}

function isManagedWorkspacePath(path, workspaceDir) {
  if (!hasPath(path) || !hasPath(workspaceDir)) return false;
  return MANAGED_PROJECT_DIRS.some((dirName) => isPathInside(path, joinPath(workspaceDir, dirName)));
}

function shouldTransferProjectPath(path, savePath, statusByPath = null) {
  if (!hasPath(path) || !hasPath(savePath)) return false;
  if (statusByPath?.[path] === false) return false;
  if (isTempImage(path)) return false;
  return !isManagedProjectPath(path, savePath);
}

function* recipeMediaReferences(audioRecipes, excludedKeys) {
  for (const path of audioRecipePaths(audioRecipes)) {
    if (hasPath(path) && !excludedKeys?.has(pathKey(path))) yield { path, label: basename(path) || path };
  }
}

// Médiathèque : candidats au même titre que l'arbre ; les copies réécrivent
// `mediaLibraryPaths` et `mediaTags` chez l'appelant.
function* libraryMediaReferences(mediaLibraryPaths) {
  for (const path of mediaLibraryPaths) {
    if (hasPath(path)) yield { path, label: basename(path) || path };
  }
}

// Réutiliser les statuts du hook, y compris inconnus : ils restent candidats.
// Avant sa publication, compléter avec le cache et des lectures bornées.
export async function auditTransferLibraryPaths(mediaLibraryPaths, savePath, statusByPath = null) {
  const audited = { ...statusByPath };
  const paths = [...new Set([...libraryMediaReferences(mediaLibraryPaths)].map(({ path }) => path))]
    .filter(path => !Object.hasOwn(audited, path) && shouldTransferProjectPath(path, savePath, audited));
  let nextPathIndex = 0;
  await Promise.all(Array.from({ length: Math.min(16, paths.length) }, async () => {
    while (nextPathIndex < paths.length) {
      const path = paths[nextPathIndex++];
      const snapshot = await readPathSnapshot(path, { maxAgeMs: FILE_REFRESH_THROTTLE_MS });
      audited[path] = snapshot.exists;
    }
  }));
  return audited;
}

// Construit la liste mutable des références à transférer, sur un clone.
// Les références de l'arbre ou du graphe portent l'objet à modifier.
function collectTransferTargets(project, savePath, statusByPath, audioRecipes, excludedRecipeKeys, mediaLibraryPaths) {
  const updated = projectFileBody(project);
  const refs = [];
  for (const ref of walkProjectMediaReferences(updated)) {
    if (excludedRecipeKeys?.has(pathKey(ref.path))) continue;
    if (!shouldTransferProjectPath(ref.path, savePath, statusByPath)) continue;
    refs.push(ref);
  }
  const referenced = new Set(refs.map(({ path }) => normalizePath(path)));
  for (const ref of [...recipeMediaReferences(audioRecipes, excludedRecipeKeys), ...libraryMediaReferences(mediaLibraryPaths)]) {
    if (excludedRecipeKeys?.has(pathKey(ref.path))) continue;
    const key = normalizePath(ref.path);
    if (!referenced.has(key) && shouldTransferProjectPath(ref.path, savePath, statusByPath)) {
      refs.push(ref);
      referenced.add(key);
    }
  }
  return { updated, refs };
}

// Vue lecture-seule pour l'UI : candidates uniques (path/label/filename)
// que l'utilisateur peut accepter ou refuser de copier dans le projet.
export function collectTransferableProjectFiles(project, savePath, statusByPath = null, audioRecipes, excludedRecipeKeys, mediaLibraryPaths = []) {
  if (!hasPath(savePath)) return [];
  // Le mode Avancé passe par la même vue : une liaison média déclarée est une
  // candidate au même titre qu'une référence d'arbre, et `assetRef` n'est jamais
  // proposé au transfert — seul son `path` l'est.
  const seen = new Set();
  const candidates = [];
  for (const ref of [...walkProjectMediaReferences(projectFileBody(project)), ...recipeMediaReferences(audioRecipes, excludedRecipeKeys), ...libraryMediaReferences(mediaLibraryPaths)]) {
    if (excludedRecipeKeys?.has(pathKey(ref.path))) continue;
    if (!shouldTransferProjectPath(ref.path, savePath, statusByPath)) continue;
    const key = normalizePath(ref.path);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      path: ref.path,
      get label() { return ref.label; },
      filename: basename(ref.path) || ref.path,
    });
  }
  return candidates;
}

export async function transferProjectFilesToProject(project, savePath, copyToProject, statusByPath = null, audioRecipes, excludedRecipeKeys, mediaLibraryPaths = []) {
  const audited = await auditTransferLibraryPaths(mediaLibraryPaths, savePath, statusByPath);
  const { updated, refs } = collectTransferTargets(project, savePath, audited, audioRecipes, excludedRecipeKeys, mediaLibraryPaths);
  if (refs.length === 0) {
    return { project: updated, copiedCount: 0, copies: [], errors: [] };
  }

  const copiedPaths = new Map();
  // Copies réalisées `{ from, to }` : permet aux consommateurs de re-pointer
  // bibliothèque et tags sans re-copier les fichiers.
  const copies = [];
  const errors = [];

  for (const ref of refs) {
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
    const cacheKey = normalizePath(ref.path);
    let nextPath = copiedPaths.get(cacheKey);

    if (!nextPath) {
      try {
        nextPath = await copyToProject(ref.path, savePath);
        copiedPaths.set(cacheKey, nextPath);
        copies.push({ from: ref.path, to: nextPath });
      } catch (error) {
        errors.push({
          path: ref.path,
          get label() { return ref.label; },
          error: presentUserMessage(error).message,
          userMessage: error,
        });
        continue;
      }
    }

    if (ref.obj) ref.obj[ref.key] = nextPath;
  }

  return {
    // Une copie réussie est un fait de disque : la liaison qui la désigne passe
    // à `resolved`. Une copie échouée garde son dernier chemin connu et son
    // état ; le transfert ne retire ni ne réordonne jamais une liaison, et ne
    // requalifie rien quand il n'a rien copié.
    project: copies.length === 0
      ? updated
      : resolveMediaBindingStatuses(updated, Object.fromEntries(copies.map(({ to }) => [to, true]))),
    copiedCount: copiedPaths.size,
    copies,
    errors,
  };
}

export { projectToRustExport };

async function uniquePathInDir(dir, fileName) {
  let candidate = joinPath(dir, fileName);
  if (!(await exists(candidate))) return candidate;
  const { stem, ext } = splitFileName(fileName);
  for (let index = 1; index < 1000; index += 1) {
    candidate = joinPath(dir, `${stem}--${Date.now()}-${index}${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  throw importPresentationError('import:project.name.uniqueFailure', { name: fileName }, { code: 'IMPORT_PROJECT_NAME_CONFLICT' });
}

async function numberedPathInDir(dir, stem, ext) {
  let candidate = joinPath(dir, `${stem}${ext}`);
  if (!(await exists(candidate))) return candidate;
  for (let index = 2; index < 1000; index += 1) {
    candidate = joinPath(dir, `${stem}-${index}${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  return uniquePathInDir(dir, `${stem}${ext}`);
}

// Une version de sécurité vit dans un autre dossier que son projet : un chemin
// `./…` y désignerait un fichier relatif à ce dossier-là, absent. Chaque chemin
// relatif que la lecture (`readProjectFromPath`) résoudrait autrement depuis la
// version que depuis le projet est réécrit en absolu, tel que le projet le
// résout ; les autres (repli workspace des dossiers gérés) restent relatifs.
// Seuls les jetons de chaîne concernés changent : le reste du fichier, recettes
// opaques comprises, garde ses octets. Fichier illisible : `null`, copie brute.
async function rebaseProjectTextForBackup(text, projectDir, backupDir) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const relative = new Set();
  const collect = (path) => { if (hasPath(path) && /^\.\.?\//.test(path)) relative.add(path); };
  for (const ref of walkProjectMediaReferences(structuredClone(raw), { includeRelativeZipCovers: true })) collect(ref.path);
  if (raw.mediaTags && typeof raw.mediaTags === 'object') Object.keys(raw.mediaTags).forEach(collect);
  if (Array.isArray(raw.mediaLibraryPaths)) raw.mediaLibraryPaths.forEach(collect);
  audioRecipePaths(raw.audioRecipes).forEach(collect);
  if (relative.size === 0) return null;
  const workspaceDir = await getWorkspaceDir();
  const cache = new Map();
  const replacements = new Map();
  for (const path of relative) {
    const fromProject = await resolveLoadedProjectPath(path, projectDir, workspaceDir, cache);
    const fromBackup = await resolveLoadedProjectPath(path, backupDir, workspaceDir, cache);
    if (pathKey(fromProject) !== pathKey(fromBackup)) replacements.set(path, fromProject);
  }
  // The source of an audio edit is read at its own address, never through the workspace fallback:
  // inside its recipe, it is always written as the address it has from the project.
  const products = new Set(audioRecipeProductPaths(raw.audioRecipes).map(pathKey));
  const sources = new Map(audioRecipePaths(raw.audioRecipes)
    .filter((path) => relative.has(path) && !products.has(pathKey(path)))
    .map((path) => [path, fromProjectRelativeMediaPath(path, projectDir)]));
  if (replacements.size === 0 && sources.size === 0) return null;
  const rewrite = (part, paths) => part.replace(/"(?:[^"\\]|\\.)*"/g, (token) => {
    if (!token.startsWith('"./') && !token.startsWith('"../')) return token;
    const value = JSON.parse(token);
    return paths.has(value) ? JSON.stringify(paths.get(value)) : token;
  });
  return rewrite(mapKnownRecipeText(text, raw.audioRecipes, (recipe) => rewrite(recipe, sources)), replacements);
}

async function digestText(text) {
  // eslint-disable-next-line i18next/no-literal-string -- Web Crypto algorithm identifier.
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function isProjectBackupPath(path) {
  const dir = pathKey(dirname(path));
  const backupFolder = basename(dir) === BACKUP_DIR_NAME
    || (basename(dir) === VERSIONS_SECURITE && basename(dirname(dir)) === SAUVEGARDES);
  return backupFolder && basename(path).search(BACKUP_SUFFIX) > 0;
}

async function backupProjectFile(path, limit = 0, backupDirOverride = null) {
  const keep = Number(limit) || 0;
  if (keep <= 0 || !path || !(await exists(path))) return;
  const projectDir = getProjectDir(path);
  let baseName = basenameNoExt(path);
  if (backupDirOverride !== null) {
    // Le dossier partagé ne permet pas d'attribuer les anciennes versions à
    // un chemin précis : elles restent lisibles, hors de cette rotation.
    const pathId = (await digestText(pathKey(path))).slice(0, 16);
    baseName = `${baseName}--${pathId}`;
  }
  const backupDir = backupDirOverride ?? joinPath(projectDir, BACKUP_DIR_NAME);
  await mkdir(backupDir, { recursive: true });
  const entries = await readDir(backupDir).catch(() => []);
  const currentText = await readTextFile(path).catch(() => null);
  const backupText = currentText === null
    ? null
    : (await rebaseProjectTextForBackup(currentText, projectDir, backupDir).catch(() => null)) ?? currentText;
  // Une version identique à la plus récente n'apporte rien et chasserait une
  // version utile de la rotation — typiquement quand l'écriture qui suit
  // échoue à chaque échéance (fichier non inscriptible).
  const newest = selectStaleAutosaveBackups(entries, baseName, 0)[0];
  if (newest) {
    const newestText = await readTextFile(joinPath(backupDir, newest)).catch(() => null);
    if (backupText !== null && backupText === newestText) return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const backupPath = joinPath(backupDir, `${baseName}.${stamp}.mbah`);
  if (backupText !== null && backupText !== currentText) await writeTextFile(backupPath, backupText);
  else await copyFile(path, backupPath);

  const refreshed = await readDir(backupDir).catch(() => []);
  for (const stale of selectStaleAutosaveBackups(refreshed, baseName, keep)) {
    await remove(joinPath(backupDir, stale)).catch(() => {});
  }
}

// Only an editor load or a successful publication establishes the disk baseline.
// Background reads (catalogue, subscriptions) must never accept an external edit.
const editorFileDigests = new Map();

function rememberEditorFile(path, text) {
  editorFileDigests.set(pathKey(path), digestText(text).catch(() => null));
}

async function writeEditorProjectFile(path, contents, options) {
  await writeProjectFileAtomic(path, contents, options);
  rememberEditorFile(path, contents);
}

export async function renameProjectMediaFile(path, source, name, move) {
  const expected = await editorFileDigests.get(pathKey(path));
  if (!expected) throw { key: 'media:rename.projectUnavailable' };
  const token = await claimProjectAccess('save', path);
  let result;
  try {
    const text = await readTextFile(path).catch(() => null);
    if (text === null || await digestText(text) !== expected) throw { key: 'media:rename.projectUnavailable' };
    const raw = JSON.parse(text);
    if (hasOpaqueAudioRecipes(raw.audioRecipes)) throw { key: 'media:rename.opaqueRecipe' };
    const dir = getProjectDir(path);
    const workspace = await getWorkspaceDir();
    const cache = new Map();
    const file = basename(source);
    const extension = file.lastIndexOf('.') > 0 ? splitFileName(file).ext : '';
    const target = source.slice(0, -file.length) + name + extension;
    const related = new Set();
    let changed = false;
    const replace = (value, resolved) => {
      related.add(resolved);
      if (pathKey(resolved) !== pathKey(source)) return value;
      changed = true;
      return /^\.\.?\//.test(value) ? toProjectRelativeMediaPath(target, dir) : target;
    };
    const resolve = value => resolveLoadedProjectPath(value, dir, workspace, cache);
    for (const ref of walkProjectMediaReferences(raw, { includeRelativeZipCovers: true })) {
      ref.obj[ref.key] = replace(ref.path, await resolve(ref.path));
    }
    if (Array.isArray(raw.mediaLibraryPaths)) {
      raw.mediaLibraryPaths = await Promise.all(raw.mediaLibraryPaths.map(async value =>
        replace(value, await resolveLegacyLibraryPath(await resolve(value), workspace, raw.storage?.folder))));
    }
    if (raw.mediaTags) {
      const moves = new Map();
      const destinations = [];
      for (const value of Object.keys(raw.mediaTags)) {
        const resolved = await resolve(value);
        const replacement = replace(value, resolved);
        if (replacement !== value) moves.set(pathKey(value), replacement);
        if (pathKey(resolved) === pathKey(target)) destinations.push(value);
      }
      if (moves.size) {
        const destination = moves.values().next().value;
        for (const key of moves.keys()) moves.set(key, destination);
        for (const value of destinations) moves.set(pathKey(value), destination);
        raw.mediaTags = relinkMediaTags(raw.mediaTags, moves);
      }
    }
    if (raw.audioRecipes) {
      const products = new Set(audioRecipeProductPaths(raw.audioRecipes).map(pathKey));
      const paths = new Map();
      const displaced = new Set();
      for (const value of audioRecipePaths(raw.audioRecipes)) {
        const key = pathKey(value);
        const resolved = products.has(key) ? await resolve(value) : fromProjectRelativeMediaPath(value, dir);
        const replacement = replace(value, resolved);
        if (replacement !== value) paths.set(key, replacement);
        else if (pathKey(resolved) === pathKey(target)) displaced.add(key);
      }
      if ([...products].some(key => paths.has(key))) {
        raw.audioRecipes = dropAudioRecipes(raw.audioRecipes, displaced);
      }
      raw.audioRecipes = mapAudioRecipePaths(raw.audioRecipes, value => paths.get(pathKey(value)) ?? value);
    }
    const contents = changed ? JSON.stringify(raw, null, 2) : text;
    // Migration can expose references outside the current file schema.
    const { project } = await decodeProjectFile(contents, {
      fileName: basename(path),
      savePath: path,
      resolveMediaPaths: data => resolveLoadedProjectPaths(data, dir, workspace, cache),
    });
    for (const ref of walkProjectMediaReferences(project, { includeRelativeZipCovers: true })) {
      const resolved = await resolve(ref.path);
      related.add(resolved);
      if (pathKey(resolved) === pathKey(source) && basename(resolved) !== basename(target)) {
        throw { key: 'media:rename.saveFirst' };
      }
    }
    const publish = async temporary => {
      result = await move({ path, temporary, expected: text, target }, [...related]);
    };
    if (!changed || target === source) await publish(null);
    else {
      try {
        await writeEditorProjectFile(path, contents, { publishProjectFile: publish });
      } catch (error) {
        if (error?.key || error?.presentationRef || error?.userMessage || isRustMessageCode(rustMessageEnvelope(error)?.code)) throw error;
        // eslint-disable-next-line i18next/no-literal-string -- Registered message code translated by presentStoredError.
        throw { code: 'output-write', params: { path }, cause: error };
      }
    }
    return result;
  } finally {
    // A lease cleanup failure cannot undo an already committed rename.
    await releaseProjectAccess(token).catch(() => {});
  }
}

// Le fichier précédent n'est remplacé que par un `rename` sur un temporaire
// complet : ni l'écriture ni le remplacement ne peuvent le laisser à moitié
// réécrit. Le backup est pris avant, donc il conserve l'état valide même quand
// l'écriture échoue ensuite ; le temporaire, lui, est retiré dans les deux cas.
async function writeProjectFileAtomic(path, contents, { backupLimit = 0, backupDirOverride = null, publishProjectFile = null } = {}) {
  if (!publishProjectFile) return withProjectSaveAccess(path, () => writeProjectFileAtomic(path, contents, { backupLimit, backupDirOverride, publishProjectFile: async (temporary, finalPath) => rename(temporary, finalPath) }));
  // Unique même pour deux écritures du même fichier dans la même milliseconde :
  // un nom partagé laissait l'une renommer le contenu de l'autre.
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const tmpPath = `${path}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  // Fichier, temporaire et rotation des versions sont déclarés au catalogue
  // avant la première mutation : la surveillance les reconnaît.
  const backupDir = Number(backupLimit) > 0
    ? (backupDirOverride ?? joinPath(getProjectDir(path), BACKUP_DIR_NAME))
    : null;
  const declaration = { kind: 'projectSave', paths: [path], temporaries: [tmpPath], subtrees: [backupDir] };
  await withDeclaredWrite(declaration, async () => {
    await backupProjectFile(path, backupLimit, backupDirOverride);
    try {
      await writeTextFile(tmpPath, contents);
      await publishProjectFile(tmpPath, path);
    } catch (error) {
      await remove(tmpPath).catch(() => {});
      throw error;
    }
  });
}

/**
 * Copie les images temporaires vers {workspaceDir}/images-generees/.
 * Sans workspace fourni, l'emplacement de travail configuré (ou celui par
 * défaut) : jamais un dossier à côté du .mbah.
 * Retourne un projet serialisable avec les chemins mis à jour.
 * Chaque copie créée est consignée dans `createdCopies` (`{ from, to }`) au fil
 * de l'eau : un échec en cours de route laisse la liste exacte à retirer.
 */
async function persistTempImages(project, projectPath, workspaceDir = null, createdCopies = null, mediaStorage = null) {
  const updated = projectFileBody(project);

  // Une seule traversee : on collecte uniquement les images temporaires editables.
  // `walkProjectMediaReferences` couvre rootImage/thumbnailImage + menu.image + story.itemImage,
  // mais on filtre `scope: 'native-graph'` pour ne pas toucher aux assets graphe natif preserves,
  // et `scope: 'advanced-asset'` pour la meme raison : une liaison d'auteur n'est
  // jamais une image temporaire a deplacer vers `images-generees/`.
  const tempRefs = [];
  for (const ref of walkProjectMediaReferences(updated)) {
    if (ref.scope === 'native-graph' || ref.scope === 'advanced-asset') continue;
    if (ref.key !== 'rootImage' && ref.key !== 'thumbnailImage' && ref.key !== 'image' && ref.key !== 'itemImage') continue;
    if (!isTempImage(ref.path)) continue;
    tempRefs.push(ref);
  }

  if (tempRefs.length === 0) return updated;

  const baseDir = workspaceDir || await getWorkspaceDir();
  const prefix = mediaStorage ?? { root: baseDir, storage: project.storage, ephemeral: false };
  for (const ref of tempRefs) {
    const copied = await copyMediaToWorkspace(
      ref.path,
      baseDir,
      IMAGES_GENEREES,
      prefix,
      { artifactCopies: createdCopies },
    );
    createdCopies?.push({ from: ref.path, to: copied });
    ref.obj[ref.key] = copied;
  }

  return updated;
}

/**
 * Retire les copies de médias qu'une opération a créées puis abandonnées :
 * aucun fichier écrit ne les désigne, elles ne seraient que des fichiers en
 * trop. Seule une vraie copie est retirée — une entrée dont la destination est
 * sa source désigne un fichier déjà présent, qui n'appartient pas à
 * l'opération. `keepPaths` protège les copies que l'état en mémoire a déjà
 * reprises. Un retrait impossible est ignoré : le reliquat reste inoffensif.
 */
export async function discardMediaCopies(copies = [], { keepPaths = [] } = {}) {
  const skipped = new Set(keepPaths.filter(hasPath).map(pathKey));
  for (const copy of copies) {
    if (!hasPath(copy?.to) || pathKey(copy.to) === pathKey(copy.from ?? '')) continue;
    const key = pathKey(copy.to);
    if (skipped.has(key)) continue;
    skipped.add(key);
    await cleanupIncompleteImageArtifact(copy.to);
  }
}

// Médiathèque d'un fichier projet : tags par chemin et catalogue (sons gardés en
// réserve compris), relatifs au dossier du `.mbah`. Une seule forme pour toutes
// les écritures complètes (enregistrement, copie, consolidation).
function catalogFileFields(mediaTags, reconciledMediaLibraryPaths, dir) {
  return {
    mediaTags: relativizeTagKeys(mediaTags ?? {}, dir),
    mediaLibraryPaths: reconciledMediaLibraryPaths.map((p) => toProjectRelativeMediaPath(p, dir)),
  };
}

function recipeFileField(audioRecipes, dir) {
  if (!hasAudioRecipes(audioRecipes)) return {};
  return { audioRecipes: mapAudioRecipePaths(audioRecipes, (path) => toProjectRelativeMediaPath(path, dir)) };
}

// Une copie dans un autre dossier doit rester éditable avec l'ancien dossier
// débranché. Les chemins déjà dans la destination servent aux deux projets.
// `copyMedia(path)` est la copie média de l'application (`copy_project_media` :
// fichier, métadonnées d'édition et original de restauration, atomiques).
// Seules les dépendances situées dans un dossier de `lostDirs` (l'ancien dossier
// du projet, une session temporaire) sont copiées : ce qui serait perdu sinon.
// Un original rangé ailleurs reste en place, comme tout import ; l'empreinte
// de la recette permet de le retrouver s'il est déplacé.
export async function copyAudioRecipeDependencies(project, savePath, audioRecipes, attemptedPaths = new Set(), { copyMedia, lostDirs = [], extraCopies = [] } = {}) {
  const copies = [];
  const copied = new Map();
  const destination = getProjectDir(savePath);
  const origins = lostDirs.filter(Boolean);
  try {
    for (const path of audioRecipePaths(audioRecipes)) {
      const key = normalizePath(path);
      if (copied.has(key) || attemptedPaths.has(pathKey(path)) || isPathInside(path, destination)) continue;
      if (!origins.some((dir) => isPathInside(path, dir)) || !(await exists(path))) continue;
      // Déjà dans l'emplacement de travail : sert à tous les projets, rien à copier.
      if (isManagedProjectPath(path, savePath)) continue;
      const target = await copyMedia(path);
      copies.push({ from: path, to: target });
      copied.set(key, target);
    }
  } catch (error) {
    await discardMediaCopies([...copies, ...extraCopies]);
    throw error;
  }
  if (copies.length === 0) return { project, audioRecipes, copies };
  const relocate = (path) => copied.get(normalizePath(path)) ?? path;
  return {
    project: resolveMediaBindingStatuses(mapProjectMediaPaths(project, relocate), Object.fromEntries(copies.map(({ to }) => [to, true]))),
    audioRecipes: mapAudioRecipePaths(audioRecipes, relocate),
    copies,
  };
}

export async function saveProject(project, existingPath = null, onProgress = null, options = {}) {
  if (existingPath && !options.publishProjectFile) return withProjectSaveAccess(existingPath, () => saveProjectInner(project, existingPath, onProgress, options));
  return saveProjectInner(project, existingPath, onProgress, options);
}
async function saveProjectInner(project, existingPath, onProgress, options) {
  const { audioRecipes = {} } = options;
  let path = existingPath;

  if (!path) {
    const ws = options.workspaceDir || readSetting(KEYS.WORKSPACE_DIR) || null;
    const lastDir = getStoredDir(PROJECT_SAVE_KEYS) ?? getStoredDir(PROJECT_OPEN_KEYS);
    const workspaceAutosaveDir = ws ? joinPath(ws, SAUVEGARDES) : null;
    const defaultDir = workspaceAutosaveDir ?? lastDir;
    const suggestedName = await projectSaveFilename(project);
    const chosenPath = await save({
      filters: [{ name: t('native:project.file.filterLabel'), extensions: ['mbah'] }],
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
      defaultPath: defaultDir ? joinPath(defaultDir, `${suggestedName}.mbah`) : `${suggestedName}.mbah`,
      title: t('native:project.save.title'),
    });
    if (!chosenPath) return null;
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
    path = /\.mbah$/i.test(chosenPath) ? chosenPath : `${chosenPath}.mbah`;
  }

  if (options.autosave
    && !isProjectWorthAutosaving(project, options.mediaLibraryPaths ?? [], options.totalMediaCount ?? 0, audioRecipes)
    && Object.keys(options.mediaTags ?? {}).length === 0) {
    throw importPresentationError('import:project.autosave.empty', {}, { code: 'IMPORT_AUTOSAVE_EMPTY' });
  }

  onProgress?.({ key: 'import:project.save.progress' });
  const mbahDir = getProjectDir(path);
  const resolvedWs = options.workspaceDir || readSetting(KEYS.WORKSPACE_DIR) || null;
  const projectForPath = options.autosave
    ? project
    : withLocalProjectNameForPath(project, path);
  // Les images copiées ne valent que par le fichier qui les désigne : si
  // l'écriture échoue, elles sont retirées.
  const createdCopies = [];
  let projectWithImages;
  let reconciledMediaLibraryPaths;
  // Les écritures de secours (dossier de sauvegardes, instantané de session)
  // ne déplacent jamais les images temporaires : leur projet en mémoire n'est
  // pas republié, chaque passage en referait une copie. Une écriture vers le
  // fichier même du projet, silencieuse comprise, les copie au contraire dans
  // l'emplacement de travail (`persistTempImages: true`) : sans quoi le `.mbah`
  // désignerait le cache de l'application, purgeable, et le projet republié
  // passerait pour enregistré.
  const persistTemp = options.persistTempImages ?? !options.autosave;
  try {
    projectWithImages = persistTemp
      ? await persistTempImages(projectForPath, path, resolvedWs, createdCopies, options.mediaStorage)
      : projectFileBody(projectForPath);
    const catalogPathsForSave = persistTemp
      ? (options.mediaLibraryPaths ?? []).filter((mediaPath) => !isTempImage(mediaPath))
      : (options.mediaLibraryPaths ?? []);
    reconciledMediaLibraryPaths = reconcileMediaLibraryPaths(projectWithImages, catalogPathsForSave);
    // Tags are still keyed by media path. Keys are relativized in .mbah files
    // to survive project-folder moves; content-hash tags would be a future
    // migration if we need to track renamed files inside the workspace.
    const { mediaTags: fileMediaTags, mediaLibraryPaths: fileMediaLibraryPaths } = catalogFileFields(options.mediaTags, reconciledMediaLibraryPaths, mbahDir);
    const projectToSave = {
      ...relativizeProjectMediaPaths(projectWithImages, mbahDir),
      mediaTags: fileMediaTags,
      ...recipeFileField(audioRecipes, mbahDir),
      mediaLibraryPaths: fileMediaLibraryPaths,
    };
    const workspaceBackupDir = resolvedWs
      ? joinPath(resolvedWs, SAUVEGARDES, VERSIONS_SECURITE)
      : null;
    await writeEditorProjectFile(path, encodeProjectFile(projectToSave, { fileName: basename(path) }), {
      publishProjectFile: options.publishProjectFile ?? null,
      backupLimit: options.backupLimit ?? 0,
      backupDirOverride: options.backupDirOverride ?? workspaceBackupDir,
    });
  } catch (error) {
    await discardMediaCopies(createdCopies);
    throw error;
  }
  if (!options.autosave) {
    saveProjectDir(PROJECT_SAVE_KEYS[0], path);
  }
  // Les écritures de secours (dossier de sauvegardes, instantané de session)
  // n'annoncent rien : leur chemin n'est pas celui du projet. Une sauvegarde
  // silencieuse vers le fichier du projet, elle, l'annonce explicitement.
  if (!options.autosave || options.announceSubscriptions) announceSavedSubscriptions(path, projectWithImages);
  onProgress?.({ key: 'import:project.save.done' });
  // Return the project with absolute paths for in-memory use
  return { path, project: projectWithImages, mediaLibraryPaths: reconciledMediaLibraryPaths, audioRecipes };
}

/**
 * Écrit un projet dans un fichier **neuf**, sans jamais en écraser un : un
 * fichier déjà présent fait échouer l'écriture. Un échec en cours de route
 * retire le fichier que cette écriture a créé, et lui seul. Aucun média n'est
 * copié : les chemins sont seulement relativisés au dossier du fichier.
 * La médiathèque (tags, sons en réserve) et les recettes audio s'écrivent sous
 * la même forme que dans un enregistrement complet.
 */
export async function writeNewProjectFile(project, path, { mediaTags = {}, mediaLibraryPaths = [], audioRecipes = {} } = {}) {
  if (await exists(path)) {
    throw importPresentationError('import:project.file.exists', { name: basename(path) }, { code: 'IMPORT_PROJECT_FILE_EXISTS' });
  }
  const dir = getProjectDir(path);
  const body = projectFileBody(project);
  const catalog = catalogFileFields(
    mediaTags,
    reconcileMediaLibraryPaths(body, (mediaLibraryPaths ?? []).filter((mediaPath) => !isTempImage(mediaPath))),
    dir,
  );
  const contents = encodeProjectFile(
    {
      ...relativizeProjectMediaPaths(body, dir),
      mediaTags: catalog.mediaTags,
      ...recipeFileField(audioRecipes, dir),
      mediaLibraryPaths: catalog.mediaLibraryPaths,
    },
    { fileName: basename(path) },
  );
  await withDeclaredWrite({ kind: 'projectSave', paths: [path] }, async () => {
    try {
      await writeTextFile(path, contents, { createNew: true });
    } catch (error) {
      // Un fichier apparu entre la vérification et l'écriture n'est pas le nôtre :
      // on n'y touche pas. Toute autre panne laisse un fichier partiel, le nôtre.
      const alreadyThere = /exist/i.test(presentUserMessage(error).message);
      if (!alreadyThere) await remove(path).catch(() => {});
      throw error;
    }
  });
  return path;
}

export async function saveProjectAs(project, currentSavePath, onProgress = null, mediaTags = {}, options = {}, mediaLibraryPaths = []) {
  let { audioRecipes = {} } = options;
  const safeCurrentName = await projectSaveFilename(project, currentSavePath);
  const ws = options.workspaceDir || readSetting(KEYS.WORKSPACE_DIR) || null;
  const workspaceAutosaveDir = ws ? joinPath(ws, SAUVEGARDES) : null;
  const defaultDir = currentSavePath
    ? getProjectDir(currentSavePath)
    : (workspaceAutosaveDir ?? getStoredDir(PROJECT_SAVE_KEYS) ?? getStoredDir(PROJECT_OPEN_KEYS));
  const chosenPath = options.chosenPath || await save({
    filters: [{ name: t('native:project.file.filterLabel'), extensions: ['mbah'] }],
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
    defaultPath: defaultDir ? joinPath(defaultDir, `${safeCurrentName}.mbah`) : `${safeCurrentName}.mbah`,
    title: t('native:project.saveCopy.title'),
  });
  if (!chosenPath) return null;

  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const newPath = /\.mbah$/i.test(chosenPath) ? chosenPath : `${chosenPath}.mbah`;
  if (isProjectBackupPath(newPath)) throw importPresentationError('import:project.backup.reserved');
  const newProjectDir = getProjectDir(newPath);

  onProgress?.({ key: 'import:project.save.progress' });

  const resolvedWs = options?.workspaceDir || readSetting(KEYS.WORKSPACE_DIR) || null;
  onProgress?.({ key: 'import:project.save.takeoff' });
  const projectForPath = withLocalProjectNameForPath(project, newPath, { force: true });
  const catalogPathsForSave = mediaLibraryPaths.filter((mediaPath) => !isTempImage(mediaPath));
  // `deferWrite` : le chemin est choisi et le projet préparé, mais rien n'est
  // écrit. L'appelant écrit lui-même une fois ses médias à l'abri — un fichier
  // posé avant eux désignerait des médias qui peuvent disparaître, et un
  // fichier existant qu'on écrase ne doit pas être perdu si l'opération
  // échoue ensuite. Les images temporaires restent en place : l'écriture de
  // l'appelant les copie, et une opération abandonnée avant n'en laisse aucune
  // copie orpheline.
  if (options.deferWrite) {
    const projectBody = projectFileBody(projectForPath);
    return {
      path: newPath,
      project: projectBody,
      mediaLibraryPaths: reconcileMediaLibraryPaths(projectBody, catalogPathsForSave),
      audioRecipes,
      written: false,
    };
  }
  const createdCopies = [];
  let projectWithImages;
  let reconciledMediaLibraryPaths;
  try {
    // Les sources de recette ne sont pas copiées ici : le hook d'enregistrement
    // les copie avec la copie média de l'application, seulement si elles
    // viendraient à manquer (ancien dossier du projet, session temporaire).
    projectWithImages = await persistTempImages(projectForPath, newPath, resolvedWs, createdCopies, options.mediaStorage);
    reconciledMediaLibraryPaths = reconcileMediaLibraryPaths(projectWithImages, catalogPathsForSave);
    const catalog = catalogFileFields(mediaTags, reconciledMediaLibraryPaths, newProjectDir);
    const projectToSave = {
      ...relativizeProjectMediaPaths(projectWithImages, newProjectDir),
      mediaTags: catalog.mediaTags,
      ...recipeFileField(audioRecipes, newProjectDir),
      mediaLibraryPaths: catalog.mediaLibraryPaths,
    };
    await writeEditorProjectFile(newPath, encodeProjectFile(projectToSave, { fileName: basename(newPath) }));
  } catch (error) {
    await discardMediaCopies(createdCopies);
    throw error;
  }
  announceSavedSubscriptions(newPath, projectWithImages, currentSavePath);
  saveProjectDir(PROJECT_SAVE_KEYS[0], newPath);

  onProgress?.({ key: 'import:project.save.done' });
  return {
    path: newPath,
    project: projectWithImages,
    mediaLibraryPaths: reconciledMediaLibraryPaths,
    audioRecipes,
    written: true,
  };
}

export async function loadProject() {
  const path = await open({
    multiple: false,
    filters: [{ name: t('native:project.file.filterLabel'), extensions: ['mbah'] }],
    defaultPath: getStoredDir(PROJECT_OPEN_KEYS) ?? getStoredDir(PROJECT_SAVE_KEYS),
  });
  if (!path) return null;
  saveProjectDir(PROJECT_OPEN_KEYS[0], path);
  return loadProjectFromPath(path, { editorAccess: true });
}

export async function loadProjectFromPath(path, options = {}) {
  if (!options.editorAccess) return readProjectFromPath(path, options);
  const accessToken = await claimProjectAccess('open', path);
  try { return { ...await readProjectFromPath(path, options), accessToken }; }
  catch (error) {
    await releaseProjectAccess(accessToken).catch(() => {});
    throw error;
  }
}
async function readProjectFromPath(path, { preserveEmptyProjectName = false, includeSourceText = false } = {}) {
  const text = await readTextFile(path).catch((cause) => {
    throw importPresentationError('import:project.open.unreadable', {}, {
      cause, detail: presentUserMessage(cause).technicalDetail,
    });
  });
  const mbahDir = getProjectDir(path);
  const workspaceDir = await getWorkspaceDir();
  const compatibilityCache = new Map();
  // Le codec identifie l'enveloppe et valide le payload avant que le moindre
  // chemin ne soit résolu : un fichier refusé n'entre pas en mémoire, et rien
  // n'est réécrit sur le disque. La résolution disque, elle, reste ici.
  const { project, summary } = await decodeProjectFile(text, {
    fileName: basename(path) || path,
    savePath: path,
    preserveEmptyProjectName,
    resolveMediaPaths: (raw) => resolveLoadedProjectPaths(raw, mbahDir, workspaceDir, compatibilityCache),
  });
  // `mediaTags` et `mediaLibraryPaths` appartiennent au fichier, pas au projet
  // en mémoire : le catalogue et ses tags sont rendus à part, résolus avec le
  // repli workspace. Les laisser dans le projet dupliquerait un état que le
  // normaliseur Libre supprime déjà, aux deux modes cette fois.
  const { mediaTags: fileMediaTags, mediaLibraryPaths: fileMediaLibraryPaths, audioRecipes: fileRecipes, ...data } = project;
  const resolvedRecipePaths = new Map();
  const productKeys = new Set(audioRecipeProductPaths(fileRecipes).map(pathKey));
  for (const path of audioRecipePaths(fileRecipes)) {
    // Une source ou une sauvegarde manquante garde son adresse : un homonyme du
    // workspace n'est qu'un candidat, soumis à la confirmation par empreinte.
    const keepsAddress = !productKeys.has(pathKey(path)) && hasPath(path) && /^\.\.?\//.test(path);
    resolvedRecipePaths.set(path, keepsAddress
      ? fromProjectRelativeMediaPath(path, mbahDir)
      : await resolveLoadedProjectPath(path, mbahDir, workspaceDir, compatibilityCache));
  }
  const audioRecipes = mapAudioRecipePaths(fileRecipes, (path) => resolvedRecipePaths.get(path) ?? path);
  const mediaTags = await absolutizeTagKeysWithCompatibility(fileMediaTags, mbahDir, workspaceDir, compatibilityCache);
  const mediaLibraryPaths = Array.isArray(fileMediaLibraryPaths)
    ? await Promise.all(fileMediaLibraryPaths.map(async (p) => resolveLegacyLibraryPath(
      await resolveLoadedProjectPath(p, mbahDir, workspaceDir, compatibilityCache), workspaceDir, data.storage?.folder,
    )))
    : [];
  return {
    data,
    path,
    summary,
    ...(includeSourceText ? { sourceText: text } : {}),
    mediaTags,
    audioRecipes,
    activateProjectFile() { rememberEditorFile(path, text); },
    activateOpaqueRecipeCache: prepareOpaqueRecipeActivation(text, fileRecipes, audioRecipes),
    mediaLibraryPaths: reconcileMediaLibraryPaths(data, mediaLibraryPaths),
  };
}

// Aperçu d'un fichier projet pour une liste, sans l'ouvrir. Le codec ne lit que
// l'enveloppe : ni migration, ni normalisation, ni validation Rust du payload,
// et aucune écriture — énumérer des reprises de session ne peut donc pas générer
// une identité ni modifier un snapshot. Seul le chemin de la vignette est résolu,
// parce qu'il doit être affichable ; le reste du fichier n'est pas touché.
export async function previewProjectFromPath(path) {
  const text = await readTextFile(path);
  const preview = readProjectFilePreview(text, { fileName: basename(path) || path });
  if (!hasPath(preview.thumbnailImage)) return preview;
  return {
    ...preview,
    thumbnailImage: await resolveLoadedProjectPath(
      preview.thumbnailImage,
      getProjectDir(path),
      await getWorkspaceDir(),
      new Map(),
    ),
  };
}

export function getExtractedZipsDir(workspaceDir) {
  if (!workspaceDir) return null;
  return joinPath(workspaceDir, ZIPS_EXTRAITS);
}

export async function ensureExportsDir(workspaceDir) {
  const baseDir = workspaceDir?.trim();
  if (!baseDir) return null;
  const path = joinPath(baseDir, EXPORTS);
  try {
    await mkdir(path, { recursive: true });
    return path;
  } catch {
    return null;
  }
}

// Relève l'existence des seuls fichiers déclarés par les liaisons médias.
// Un projet Libre n'en a pas : il ressort inchangé, sans le moindre accès disque.
async function auditMediaBindingStatuses(project) {
  const statusByPath = {};
  for (const binding of readMediaBindings(project)) {
    if (!hasPath(binding?.path) || Object.hasOwn(statusByPath, binding.path)) continue;
    statusByPath[binding.path] = await readPathExistence(binding.path);
  }
  return resolveMediaBindingStatuses(project, statusByPath);
}

function mediaKindForPath(path) {
  const ext = String(path || '').toLowerCase().replace(/^.*\./, '');
  if (isAudioExtension(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'].includes(ext)) return 'images';
  if (['zip', '7z'].includes(ext)) return 'archives';
  return 'assets';
}

export async function consolidateProject(project, savePath, destinationDir, onProgress = null, audioRecipes, { mediaTags = {}, mediaLibraryPaths = [] } = {}) {
  if (!destinationDir) return null;
  // Même vue qu'au transfert : le mode Avancé copie ce que ses liaisons
  // déclarent, jamais ce que le payload d'auteur contient. Un `assetRef` reste
  // une chaîne du dialecte et n'est ni copié, ni réécrit, ni dédoublonné.
  const serializable = projectFileBody(project);
  // La médiathèque suit la copie comme à l'enregistrement : un son gardé en
  // réserve est copié avec les autres. Une entrée de réserve dont le fichier a
  // disparu n'est pas une erreur (l'enregistrement ne la signale pas non plus) :
  // elle garde son chemin.
  const libraryRefs = [...libraryMediaReferences(mediaLibraryPaths)].map((ref) => ({ ...ref, library: true }));
  const refs = [...walkProjectMediaReferences(serializable), ...recipeMediaReferences(audioRecipes), ...libraryRefs];

  await mkdir(destinationDir, { recursive: true });
  const assetsRoot = joinPath(destinationDir, 'assets');
  await mkdir(assetsRoot, { recursive: true });
  const copied = new Map();
  const images = new Map();
  const errors = [];
  const failed = new Set();
  let total = new Set(refs.map(ref => pathKey(ref.path))).size;

  async function copyAsset(path, kind) {
    const key = pathKey(path);
    if (failed.has(key)) return null;
    try {
      const targetDir = joinPath(assetsRoot, kind);
      await mkdir(targetDir, { recursive: true });
      const target = await uniquePathInDir(targetDir, basename(path));
      await copyFile(path, target);
      return target;
    } catch (error) {
      failed.add(key);
      errors.push({ path, error: presentUserMessage(error).message });
      return null;
    }
  }

  function recordCopy(from, to) {
    copied.set(pathKey(from), to);
    onProgress?.({ key: 'import:project.media.copy', params: { done: copied.size, total } });
  }

  for (const ref of refs) {
    const key = pathKey(ref.path);
    let nextPath = copied.get(key);
    if (!nextPath) {
      if (ref.library && !(await exists(ref.path).catch(() => false))) continue;
      nextPath = await copyAsset(ref.path, mediaKindForPath(ref.path));
      if (!nextPath) continue;
      recordCopy(ref.path, nextPath);
      if (supportsImageEditMetadata(ref.path)) images.set(ref.path, nextPath);
    }
    if (ref.obj) ref.obj[ref.key] = nextPath;
  }

  // Les photos d'origine viennent après les médias : celle que le projet utilise
  // aussi, ou que plusieurs images partagent, n'est copiée et comptée qu'une fois.
  for (const [from, to] of images) {
    // Photo d'origine déjà disparue : rien ne manque au pack, l'image terminée suffit.
    const metadata = await readReopenableImageEdit(from);
    if (!metadata) continue;
    try {
      await copyImageEdit(from, to, metadata, copied, async (path) => {
        const target = await copyAsset(path, 'images');
        if (!target) return null;
        total += 1;
        recordCopy(path, target);
        return target;
      }, { portable: true });
    } catch (error) {
      // Sans ses réglages, l'image terminée reste utilisable : un fichier à moitié
      // écrit, lui, bloquerait la copie native de l'image.
      const metadataPath = imageEditMetadataPath(to);
      await remove(metadataPath).catch(() => {});
      errors.push({ path: metadataPath, error: presentUserMessage(error).message });
    }
  }

  const fallbackName = savePath ? basenameNoExt(savePath) : 'projet';
  const projectName = sanitizeProjectFilename(serializable.projectName || fallbackName, 'projet') || 'projet';
  // Comme les médias, le fichier projet ne remplace jamais un fichier existant :
  // une copie consolidée puis retravaillée survit à une seconde consolidation.
  // Le nom reste lisible dans les projets récents : « -consolidee-2 », « -3 »…
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const projectPath = await numberedPathInDir(destinationDir, `${projectName.replace(/\.mbah$/i, '')}-consolidee`, '.mbah');
  // Le `status` d'une liaison est un dernier état connu, jamais un droit de
  // suppression : il est redérivé du disque après les copies, et une liaison
  // sans fichier reste liée, déclarée `missing` avec son dernier chemin connu.
  const consolidated = await auditMediaBindingStatuses(serializable);
  const relocate = (path) => copied.get(pathKey(path)) ?? path;
  const relocatedRecipes = mapAudioRecipePaths(audioRecipes, relocate);
  const relocatedTags = {};
  for (const [path, tags] of Object.entries(mediaTags ?? {})) {
    const target = relocate(path);
    relocatedTags[target] = Array.isArray(relocatedTags[target]) && Array.isArray(tags)
      ? [...new Set([...relocatedTags[target], ...tags])]
      : tags;
  }
  const relocatedLibrary = reconcileMediaLibraryPaths(consolidated, mediaLibraryPaths.filter(hasPath).map(relocate));
  const catalog = catalogFileFields(relocatedTags, relocatedLibrary, destinationDir);
  const projectToSave = {
    ...relativizeProjectMediaPaths(consolidated, destinationDir),
    mediaTags: catalog.mediaTags,
    ...recipeFileField(relocatedRecipes, destinationDir),
    mediaLibraryPaths: catalog.mediaLibraryPaths,
  };
  await writeProjectFileAtomic(projectPath, encodeProjectFile(projectToSave, { fileName: basename(projectPath) }));
  return { path: projectPath, project: consolidated, copiedCount: copied.size, errors };
}

// Dépendances du projet qui vivent encore dans le dossier de session **et**
// existent sur le disque. Ce sont exactement les fichiers qu'un nettoyage de
// session détruirait : tant qu'il en reste un, le projet enregistré n'est pas
// autonome et la promotion ne doit pas supprimer la session. Une référence dont
// le fichier a déjà disparu n'en est pas une — un média manquant n'a jamais
// empêché un enregistrement, et le nettoyage ne lui retire rien.
export async function collectLiveSessionDependencies(project, sessionDir, audioRecipes) {
  const bound = collectSessionBoundReferences({ project, sessionDir, audioRecipes });
  const live = [];
  for (const dependency of bound) {
    if (await exists(dependency.path).catch(() => false)) live.push(dependency);
  }
  return live;
}

export function isAlreadyManagedFile(path, workspaceDir, savePath) {
  if (!hasPath(path)) return false;
  const ws = workspaceDir || readSetting(KEYS.WORKSPACE_DIR, { defaultValue: '' });
  if (ws && isManagedWorkspacePath(path, ws)) return true;
  if (hasPath(savePath)) return isManagedProjectPath(path, savePath);
  return false;
}

export async function autoSaveNewProject(project, workspaceDir, options = {}) {
  if (!workspaceDir) return null;
  const autosaveDir = joinPath(workspaceDir, SAUVEGARDES);
  await mkdir(autosaveDir, { recursive: true });

  const safeName = sanitizeProjectFilename(project.projectName, 'nouveau-projet')
    .replace(/\s+/g, '-')
    .toLowerCase() || 'nouveau-projet';
  const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, 'h').replace(/-(\d{2})$/, 'm$1');
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const filename = `${safeName}_${stamp}.mbah`;
  const path = joinPath(autosaveDir, filename);
  const backupDirOverride = joinPath(autosaveDir, VERSIONS_SECURITE);

  return saveProject(project, path, null, {
    autosave: true,
    backupLimit: options.backupLimit ?? 0,
    backupDirOverride,
    mediaTags: options.mediaTags ?? {},
    audioRecipes: options.audioRecipes,
    mediaLibraryPaths: options.mediaLibraryPaths ?? [],
    totalMediaCount: options.totalMediaCount ?? 0,
  });
}

export async function autoSaveEphemeralProject(project, sessionWorkspaceDir, snapshotPath, options = {}) {
  if (!sessionWorkspaceDir || !snapshotPath) return null;
  return saveProject(project, snapshotPath, null, {
    autosave: true,
    backupLimit: 0,
    backupDirOverride: null,
    mediaTags: options.mediaTags ?? {},
    audioRecipes: options.audioRecipes,
    mediaLibraryPaths: options.mediaLibraryPaths ?? [],
    totalMediaCount: options.totalMediaCount ?? 0,
    workspaceDir: sessionWorkspaceDir,
  });
}

async function copyPlainMediaToWorkspace(sourcePath, baseDir, category, projectName) {
  const safeCategory = MANAGED_PROJECT_DIRS.includes(category) ? category : FICHIERS_IMPORTES;
  const targetDir = joinPath(baseDir, safeCategory);
  await mkdir(targetDir, { recursive: true });
  if (isManagedWorkspacePath(sourcePath, baseDir)) return { path: sourcePath, copied: false };
  const prefix = sanitizeProjectPrefix(projectName);
  const originalName = basename(sourcePath);
  // eslint-disable-next-line i18next/no-literal-string -- Format I/O : chemin technique stable, pas un libellé UI.
  const targetName = prefix ? `${prefix}__${originalName}` : originalName;
  const dest = await uniquePathInDir(targetDir, targetName);
  await copyFile(sourcePath, dest);
  return { path: dest, copied: true };
}

async function cleanupIncompleteImageArtifact(imagePath, dependencyPath = null) {
  const metadataPath = imageEditMetadataPath(imagePath);
  await Promise.all([
    remove(imagePath).catch(() => {}),
    metadataPath ? remove(metadataPath).catch(() => {}) : Promise.resolve(),
    dependencyPath ? remove(dependencyPath).catch(() => {}) : Promise.resolve(),
  ]);
  if (metadataPath) await remove(dirname(metadataPath)).catch(() => {});
}

// Réécrit les réglages de l'image `from` à côté de sa copie `to`, en désignant la
// copie de la photo d'origine. `copySource` copie cette photo si aucune copie n'en
// est connue ; sans copie possible, `to` reste sans réglages.
async function copyImageEdit(from, to, metadata, knownCopies, copySource, { portable = false } = {}) {
  const target = pathKey(metadata.sourcePath) === pathKey(from)
    ? to
    : knownCopies?.get(pathKey(metadata.sourcePath)) || await copySource(metadata.sourcePath);
  if (target) await writeImageEditMetadata(to, withImageEditSourcePath(metadata, target), { strict: true, portable });
}

// Copie atomiquement le média édité, son sidecar et la source nécessaire à une
// réédition. Le sidecar est réécrit vers la copie durable de cette source.
export async function copyMediaToWorkspace(
  sourcePath,
  workspaceDir,
  category = FICHIERS_IMPORTES,
  projectName = '',
  { artifactCopies = null, knownCopies = null, mediaOutput = null } = {},
) {
  if (!hasPath(sourcePath)) return sourcePath;
  const capturedCopy = knownCopies?.get(pathKey(sourcePath));
  if (capturedCopy) return capturedCopy;
  if (projectName && typeof projectName === 'object') {
    const context = { ...projectName, root: workspaceDir || projectName.root || await getWorkspaceDir() };
    // La copie native ne suit que `sourcePath` : après le déplacement d'un dossier
    // consolidé, il est périmé et les réglages seraient abandonnés.
    await refreshImageEditSource(sourcePath);
    const copy = async (output) => {
      const args = await output.arguments();
      const { invoke } = await import('@tauri-apps/api/core');
      const result = await invoke('copy_project_media', {
        sourcePath, root: args.workspaceDir, category,
        projectDestination: args.projectDestination,
        sessionRoot: projectName.sessionRoot ?? null,
      });
      for (const copy of result.copies) {
        knownCopies?.set(pathKey(copy.from), copy.to);
        if (pathKey(copy.from) !== pathKey(sourcePath)) artifactCopies?.push(copy);
      }
      return result.path;
    };
    return mediaOutput ? copy(mediaOutput) : withProjectMediaOutput(context, copy);
  }
  const baseDir = workspaceDir || await getWorkspaceDir();
  if (isManagedWorkspacePath(sourcePath, baseDir)) return sourcePath;
  const cachedMain = knownCopies?.get(pathKey(sourcePath));
  if (cachedMain) return cachedMain;

  const imageCopy = await copyPlainMediaToWorkspace(sourcePath, baseDir, category, projectName);
  if (!supportsImageEditMetadata(sourcePath)) {
    knownCopies?.set(pathKey(sourcePath), imageCopy.path);
    return imageCopy.path;
  }
  let copiedDependency = null;
  try {
    const sourceMetadataPath = imageEditMetadataPath(sourcePath);
    if (!sourceMetadataPath || !(await exists(sourceMetadataPath))) {
      knownCopies?.set(pathKey(sourcePath), imageCopy.path);
      return imageCopy.path;
    }
    const metadata = await readImageEditMetadata(sourcePath, { strict: true });
    await copyImageEdit(sourcePath, imageCopy.path, metadata, knownCopies, async (path) => {
      const copy = await copyPlainMediaToWorkspace(path, baseDir, FICHIERS_IMPORTES, projectName);
      if (copy.copied) copiedDependency = { from: path, to: copy.path };
      return copy.path;
    });
    knownCopies?.set(pathKey(sourcePath), imageCopy.path);
    if (copiedDependency) {
      knownCopies?.set(pathKey(copiedDependency.from), copiedDependency.to);
      artifactCopies?.push(copiedDependency);
    }
    return imageCopy.path;
  } catch (error) {
    await cleanupIncompleteImageArtifact(imageCopy.path, copiedDependency?.to);
    throw error;
  }
}
