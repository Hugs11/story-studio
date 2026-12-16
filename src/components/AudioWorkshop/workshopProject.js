// Identifiant du projet transmis à `audio_workshop_publish` (étiquette du journal, filtre de la reprise).
// Une seule forme pour la publication et pour `audio_workshop_recover` : chemin du `.mbah` s'il existe,
// sinon dossier de session ; séparateurs normalisés, casse intacte (chemins POSIX sensibles à la casse).
export function workshopProjectKey({ savePath, workspaceDir } = {}) {
  const raw = String(savePath || workspaceDir || '').trim();
  return raw.replaceAll('\\', '/');
}
