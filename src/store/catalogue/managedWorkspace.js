import { KEYS, read } from '../persistentSettings.js';

/**
 * Working folder that holds the application's own packs (`packs-rapatries`):
 * the configured one, else the default one, whatever new projects use.
 */
export async function managedWorkspace(readSetting = read) {
  const configured = readSetting(KEYS.WORKSPACE_DIR);
  try {
    return configured || await (await import('../projectIO.js')).ensureWorkspaceDir();
  } catch {
    throw { code: 'STORYTELLER_WORKSPACE_UNAVAILABLE', params: {} };
  }
}
