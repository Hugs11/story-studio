// Destination du bouton principal des éditeurs : Dossier ou Lunii prête.
// Le choix vaut pour la session ; ce module ne fait aucune écriture sur un appareil.
import { readSavedPackUuid } from './projectModel/schema.js';
import { openDevices, sendRefusal } from './catalogue/luniiSend.js';

export function editorPack(project, metadata = project?.packMetadata) {
  return { uuid: readSavedPackUuid({ ...project, packMetadata: metadata }), title: metadata?.title?.trim() || project?.projectName || project?.name || '' };
}

/**
 * The pack of the open editor. The graph reads its sheet from the document (`draft`:
 * title and produced identity), saved or not, so a story already on the Lunii is
 * recognised before the first save; the fingerprint comparison still needs a saved project.
 */
export function openEditorPack(project, { advanced = false, advancedForm = null } = {}) {
  return editorPack(project, advanced ? advancedForm?.draft ?? null : project?.packMetadata);
}

export const FOLDER = 'folder';

/** Lunii a send may target now: plugged, read, and refusing no send (same rule as the Catalogue). */
export function luniiDestinations(devices = []) {
  return openDevices(devices).filter(device => !sendRefusal(device) || device.state === 'replacementPending');
}

/**
 * The destination in force. `choice` is the user's explicit choice of the session:
 * FOLDER, a device id, or null (none yet). A chosen Lunii that left falls back like no choice:
 * the active Lunii of the Catalogue if it is a destination, else the first one, else the folder.
 * Without any Lunii, nothing changes: the folder.
 */
export function editorDestination(devices = [], activeId = null, choice = null) {
  const targets = luniiDestinations(devices);
  if (!targets.length || choice === FOLDER) return { kind: FOLDER, device: null, targets };
  const defaults = targets.filter(d => !sendRefusal(d));
  const device = targets.find(d => d.id === choice) ?? defaults.find(d => d.id === activeId) ?? defaults[0] ?? targets[0];
  return { kind: 'lunii', device, targets };
}

/** The main button with a Lunii destination: send, or save then send. */
export function sendButtonMode(project, mirror = null, device = null) {
  const uuid = project?.pack?.uuid?.toLowerCase();
  const present = mirror ? mirror.state !== 'absent'
    : Boolean(uuid && device?.stories?.some(story => story.key.toLowerCase() === uuid));
  if (project?.dirty || !project?.hasSavePath) return present ? 'saveAndUpdate' : 'saveAndSend';
  if (mirror?.state === 'current') return 'current';
  return present ? 'update' : 'send';
}

let choice = null;
const listeners = new Set();
export const destinationChoice = {
  get: () => choice,
  set(value) { if (choice === value) return; choice = value; for (const listener of listeners) listener(); },
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
};
