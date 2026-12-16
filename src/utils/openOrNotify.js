import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import { runOpenOrNotify } from '../store/openFailureNotice.js';
import { logger } from './logger';

export function revealOrNotify(path, options) {
  return runOpenOrNotify(revealItemInDir, path, { ...options, kind: 'reveal', warn: error => logger.warn('opener:reveal-failed', error) });
}

export function openOrNotify(path, options) {
  return runOpenOrNotify(openPath, path, { ...options, kind: 'open', warn: error => logger.warn('opener:open-failed', error) });
}
