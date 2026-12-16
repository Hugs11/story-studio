import { basename, dirname, joinPath, pathKey } from '../utils/fileUtils.js';
import { MANAGED_PROJECT_DIRS } from './workspaceDirs.js';

function hasPath(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeRelativeProjectPath(value) {
  let normalized = String(value || '').trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.startsWith('../')) normalized = normalized.slice(3);
  return normalized.replace(/^\/+/, '');
}

function managedDirMatches(segment) {
  return MANAGED_PROJECT_DIRS.some((dirName) => dirName.toLowerCase() === String(segment || '').toLowerCase());
}

export function workspaceFallbackForProjectRelativePath(relativePath, workspaceDir) {
  if (!hasPath(relativePath) || !hasPath(workspaceDir)) return null;
  if (!relativePath.startsWith('./') && !relativePath.startsWith('../')) return null;
  const normalized = normalizeRelativeProjectPath(relativePath);
  const firstSegment = normalized.split('/')[0];
  if (!managedDirMatches(firstSegment)) return null;
  return joinPath(workspaceDir, normalized);
}

export function chooseCompatibleProjectPath(relativePath, projectPath, workspaceDir, {
  projectExists = false,
  workspaceExists = false,
} = {}) {
  const workspacePath = workspaceFallbackForProjectRelativePath(relativePath, workspaceDir);
  if (!workspacePath || pathKey(workspacePath) === pathKey(projectPath)) return projectPath;
  return projectExists === false && workspaceExists === true ? workspacePath : projectPath;
}

// Catalogue (`mediaLibraryPaths`) d'un projet dont les médias ont été rangés dans son dossier après coup : une entrée
// restée `<workspace>/<catégorie>/<nom>` désigne un fichier devenu `<workspace>/<catégorie>/<dossier du projet>/<nom>`.
// Seul ce déplacement est reconnu (catégorie gérée, à la racine du workspace, même nom) ; l'appelant ne retient le
// candidat que si l'ancien chemin est absent ET le nouveau présent. Les références du projet et les sources de recettes
// n'y passent jamais (elles restent à relier, confirmées par l'auteur ou par empreinte).
export function storedFolderCandidateForLegacyPath(path, workspaceDir, folder) {
  if (!hasPath(path) || !hasPath(workspaceDir) || !hasPath(folder)) return null;
  const categoryDir = dirname(path);
  if (!managedDirMatches(basename(categoryDir)) || pathKey(dirname(categoryDir)) !== pathKey(workspaceDir)) return null;
  // Même séparateur que l'entrée d'origine (celui qui précède le nom) : pas de chemin mêlé écrit dans le .mbah.
  const separator = path.charAt(categoryDir.length) === '\\' ? '\\' : '/';
  return [categoryDir, folder, basename(path)].join(separator);
}
