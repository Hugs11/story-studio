import { TIMELINE_RATE } from '../audio/positionClock.js';
import { framesToSeconds } from '../components/AudioWorkshop/workshopRecipe.js';
import { publishExtract, sourceStem, WORKSHOP_SOURCE_ID } from '../components/AudioWorkshop/workshopExtract.js';
import { translateMedia } from '../i18n/mediaPresentation.js';
import { sanitizeImportedName } from './importedNames.js';

export function parseTrimSeconds(value) {
  const text = value.trim().replace(',', '.');
  const seconds = /^\d+(\.\d+)?$/.test(text) ? Number(text) : null;
  return Number.isSafeInteger(Math.round(seconds * TIMELINE_RATE)) ? seconds : null;
}

export function trimRange(length, start, end) {
  if (start == null || end == null || length == null) return null;
  const inFrame = Math.round(start * TIMELINE_RATE);
  const outFrame = length - Math.round(end * TIMELINE_RATE);
  return { inFrame, outFrame, short: outFrame - inFrame < 5 * TIMELINE_RATE };
}

export function trimPreview({ inFrame, outFrame }, last) {
  const start = framesToSeconds(inFrame);
  const end = framesToSeconds(outFrame);
  return last ? [Math.max(start, end - 8), end] : [start, Math.min(end, start + 8)];
}

// Chaque analyse décode le son en entier, quatre à la fois.
export async function inspectTrimSources(rows, inspect, signal, progress) {
  const results = [...rows];
  let next = 0;
  let done = 0;
  async function read(path) {
    try {
      return { source: await inspect(WORKSHOP_SOURCE_ID, path, 0, { signal }), error: null };
    } catch (error) {
      return { source: null, error };
    }
  }
  async function work() {
    while (next < rows.length && !signal.aborted) {
      const index = next++;
      const file = rows[index].product ? { error: null } : await read(rows[index].path);
      if (signal.aborted) return;
      results[index] = { ...rows[index], ...file };
      progress?.([...results], ++done);
    }
  }
  await Promise.all(Array.from({ length: 4 }, work));
  return results;
}

const changed = { key: 'workshop:trim.changed' };

// `null` : arrêté avant tout remplacement. Une fois commencés, les remplacements vont au bout.
export async function trimSounds(rows, {
  env, invoke, runWithOutput, signal, onProgress,
}) {
  const products = new Map();
  const failures = [];
  for (const [index, row] of rows.entries()) {
    if (signal.aborted) return null;
    if (row.range?.short) continue;
    onProgress(index + 1);
    try {
      if (!env.isSameProject()) throw changed;
      // Un geste refusé se relance avec l'extrait déjà publié.
      if (row.product) {
        products.set(row.path, row.product);
        continue;
      }
      if (!row.source) throw row.error;
      if (!env.workspaceDir) throw { key: 'workshop:error.workspace.missing' };
      const { path, recipe } = await publishExtract({
        source: row.source, sourcePath: row.path, range: row.range,
        // Un titre comme « Où est le loup ? » ne fait pas un nom de fichier.
        requested: sanitizeImportedName(sourceStem(row.name), translateMedia('media:story.unnamed'), { preserveHyphens: true }),
        env, requestId: crypto.randomUUID(), invoke, runWithOutput, signal,
      });
      if (!env.isSameProject()) throw changed;
      env.addAudioRecipe(path, recipe);
      env.onMediaCreated(path, { projectEpoch: env.projectEpoch });
      env.onMediaCreated(row.path, { projectEpoch: env.projectEpoch });
      products.set(row.path, path);
    } catch (error) {
      failures.push({ ...row, error });
    }
  }

  if (signal.aborted) return null;
  if (!products.size) return failures;
  const refused = env.isSameProject() ? await env.replaceTrimmedSounds(products, env.isSameProject) : new Set(products.keys());
  for (const row of rows) {
    if (refused.has(row.path)) failures.push({
      ...row, product: products.get(row.path),
      error: env.isSameProject() ? { key: 'workshop:trim.refused' } : changed,
    });
  }
  return failures;
}
