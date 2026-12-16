// Native claims guard editor access against pending catalogue publications.
import { isTauri } from '@tauri-apps/api/core';
import { catalogueFilesApi } from './catalogue/catalogueFilesApi.js';
let active = null;
let revision = 0;
let publishedToken = null;
let publishedSaved = false;
const listeners = new Set();
export function subscribeProjectAccess(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function projectAccessRevision() { return revision; }

function publishAccess(token, saved) {
  if (publishedToken === token && publishedSaved === saved) return;
  publishedToken = token;
  publishedSaved = saved;
  revision++;
  for (const listener of listeners) listener();
}

let modified = true;
let pendingState = Promise.resolve();
export function setActiveProjectModified(value) { modified = value; }
export async function syncActiveProjectAccess() {
  const token = active;
  const action = modified ? 'modified' : 'saved';
  if (!token) return;
  pendingState = pendingState.catch(() => {}).then(() => catalogueFilesApi.projectAccess(action, null, token));
  await pendingState;
  if (active === token) publishAccess(token, action === 'saved');
}
/** The editor holds a lease on a saved project, in the saved state the lease last received. */
export function activeProjectAccessSaved() { return Boolean(active) && !modified; }
/** A mirror designation is checked against the live lease; it creates no send selection. */
export function activeProjectMirrorAccess(editorPath) {
  return active && editorPath ? { token: active, editorPath } : null;
}
/**
 * « Projet ouvert » selection for a Lunii send: an opaque id that the engine binds to the
 * saved file and the content of that save (never a path). Refused without a saved lease.
 */
export async function openProjectSendSelection(savePath) {
  await syncActiveProjectAccess();
  const token = active;
  if (!token) throw { code: 'STORYTELLER_PROJECT_SAVE_REQUIRED', params: {} };
  return (await catalogueFilesApi.projectAccess('sendSelection', savePath, token)).selection;
}
export async function releaseActiveProjectAccess() {
  const token = active;
  active = null;
  publishAccess(null, false);
  if (token) await catalogueFilesApi.projectAccess('release', null, token);
}
export async function installProjectAccess(token, project = null, accept = () => true) {
  try {
    if (token && project?.storage?.workId) await catalogueFilesApi.projectAccess('bind', null, token, project.storage.workId);
  } catch (error) {
    await releaseProjectAccess(token).catch(() => {});
    throw error;
  }
  if (!accept()) { await releaseProjectAccess(token); return; }
  const previous = active;
  active = token ?? null;
  // A clean lease is published once, after its saved state reaches the engine.
  if (!active || modified) publishAccess(active, false);
  if (previous && previous !== token) await catalogueFilesApi.projectAccess('release', null, previous);
  // Native claims start modified, so only a clean editor needs an update here.
  // Its work-state effect may have run before this claim was installed; publish
  // the saved state now so an already queued send can use it.
  if (!modified) await syncActiveProjectAccess();
}
export async function claimProjectAccess(kind, path) {
  if (!isTauri()) return null;
  try { return (await catalogueFilesApi.projectAccess(kind, path)).token; }
  catch (error) {
    // Admission is latched until restart. No catalogue writer or file operation
    // can run in this process. Writer-lock contention is rejected by the boot gate.
    if (error?.code === 'CATALOG_STORE_UNAVAILABLE') return null;
    throw error;
  }
}
export async function withProjectSaveAccess(path, save) {
  const token = await claimProjectAccess('save', path);
  try { return await save(); }
  finally { if (token) await catalogueFilesApi.projectAccess('release', null, token); }
}

export async function releaseProjectAccess(token) { if (token) await catalogueFilesApi.projectAccess('release', null, token); }
