import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_DIR } from './config.mjs';

/**
 * Outils fournis au dépôt : suivis par Git à la racine de `src-tauri/tools`
 * sous Windows, préparés par `scripts/prepare-platform-tools.mjs` dans le
 * dossier de la plateforme ailleurs, où 7-Zip s'appelle `7zz`.
 */
export function bundledToolCandidates(name, { platform = process.platform, arch = process.arch, repoDir = REPO_DIR } = {}) {
  const tools = join(repoDir, 'src-tauri', 'tools');
  if (platform === 'win32') return [join(tools, `${name}.exe`)];
  const folder = `${platform === 'darwin' ? 'macos' : 'linux'}-${arch === 'arm64' ? 'aarch64' : 'x86_64'}`;
  return [join(tools, name), join(tools, folder, name === '7z' ? '7zz' : name)];
}

// Même résolution que le banc de release, sans imposer un suffixe Windows
// aux clones POSIX. Les outils fournis au dépôt ont priorité.
export function mediaTool(name, { exists = existsSync, env = process.env, ...host } = {}) {
  return bundledToolCandidates(name, host).find(path => exists(path))
    ?? (env[name === 'ffmpeg' ? 'STORY_STUDIO_FFMPEG_PATH' : 'STORY_STUDIO_7Z_PATH'] || name);
}
