import { joinPath } from '../utils/fileUtils.js';
import { PROJECT_MEDIA_CATEGORIES } from './projectStorage.js';
import { importPresentationError } from '../i18n/importPresentation.js';

async function invokeTauri(command, args) {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(command, args);
}
const active = new Map();
const locks = new Map();
const finalized = new Map();
const jobOutputs = new Map();

export function isProjectMediaOutputBusy(workId) { return active.has(workId); }
export function hasProjectMediaReaders(workId) { return active.get(workId)?.readers > 0; }
export function hasProjectMediaWriters(workId) { return active.get(workId)?.writers > 0; }

export function whenProjectMediaIdle(workId) {
  const usage = active.get(workId);
  if (!usage) return Promise.resolve();
  usage.idle ??= new Promise(resolve => { usage.resolve = resolve; });
  return usage.idle;
}

export function lockProjectMediaStorage(workId, { allowActive = false } = {}) {
  if ((!allowActive && isProjectMediaOutputBusy(workId)) || locks.has(workId)) return null;
  const token = {};
  locks.set(workId, token);
  const release = () => { if (locks.get(workId) === token) locks.delete(workId); };
  release.token = token;
  return release;
}
export function publishProjectMediaStorage(storage) { finalized.set(storage.workId, storage); }

function reserveMedia(workId, context) {
  if (workId && locks.has(workId) && locks.get(workId) !== context?.saveToken) throw importPresentationError('media:output.project.locked', {}, { code: 'MEDIA_OUTPUT_PROJECT_LOCKED' });
  const reader = context.readOnly;
  const usage = active.get(workId) ?? { readers: 0, writers: 0 };
  if (workId) {
    if (reader) usage.readers++;
    else usage.writers++;
    active.set(workId, usage);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (!workId) return;
    if (reader) usage.readers--;
    else usage.writers--;
    if (!usage.readers && !usage.writers) {
      active.delete(workId);
      usage.resolve?.();
    }
  };
}

// Graph exports read existing sources without needing an output workspace.
export function captureGraphMediaJob(storage) {
  const outputId = crypto.randomUUID();
  const workId = storage.workId;
  jobOutputs.set(outputId, { release: reserveMedia(workId, { readOnly: true }) });
  return { outputId, workId };
}

// Acquire before the first await; callers hold this reservation for the entire
// write, including queued jobs. The root and work identity never follow renders.
export function beginProjectMediaOutput(context, { invokeCommand = invokeTauri } = {}) {
  const root = String(context?.root ?? '').trim();
  const storage = finalized.get(context?.storage?.workId) ?? context?.storage;
  const workId = storage?.workId;
  const ephemeral = context?.ephemeral;
  // Refus codés : message résolu dans la langue active à la lecture.
  if (!root) throw importPresentationError('media:output.workspace.missing', {}, { code: 'MEDIA_OUTPUT_WORKSPACE_MISSING' });
  const release = reserveMedia(workId, context);
  const directories = new Map();
  let validated = null;
  return {
    async directory(category) {
      if (!PROJECT_MEDIA_CATEGORIES.includes(category)) throw importPresentationError('media:output.category.invalid', {}, { code: 'MEDIA_OUTPUT_CATEGORY_INVALID' });
      if (!directories.has(category)) directories.set(category, !ephemeral && storage
        ? invokeCommand('resolve_project_folder', { root, folder: storage.folder, workId, create: true, category })
          .then((folder) => ({ folder, workId }))
        : Promise.resolve(null));
      const projectDestination = await directories.get(category);
      return joinPath(root, category, ...(projectDestination ? [projectDestination.folder] : []));
    },
    async arguments() {
      if (!ephemeral && storage) {
        // Validate the workspace before queueing a job. Without a category,
        // resolution creates no project media folders.
        validated ??= invokeCommand('resolve_project_folder', { root, folder: storage.folder, workId, create: true });
        await validated;
      }
      return { workspaceDir: root, projectDestination: !ephemeral && storage ? { folder: storage.folder, workId } : null };
    },
    release,
  };
}

export async function withProjectMediaOutput(context, run, options) {
  const output = beginProjectMediaOutput(context, options);
  try { return await run(output); } finally { output.release(); }
}

export async function captureProjectMediaJob(context) {
  const output = beginProjectMediaOutput(context);
  try {
    const args = await output.arguments();
    const outputId = crypto.randomUUID();
    jobOutputs.set(outputId, output);
    return { ...args, outputId, workId: context?.storage?.workId };
  } catch (error) { output.release(); throw error; }
}
export function releaseProjectMediaJob(job) {
  const id = job?.mediaOutput?.outputId;
  jobOutputs.get(id)?.release(); jobOutputs.delete(id);
}
