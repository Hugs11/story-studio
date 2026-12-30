// Data kept beside the project (tags, media library, audio edits) is passed by hand to every
// write, and a forgotten field is written as empty, without any error. This list fails as soon
// as opening a project returns a new one. Before extending it, carry the new field through:
// - the four writes of `projectIO.js`: save, save as, consolidation, graph copy;
// - their callers: manual and automatic saves, session recovery, preferences, graph copy;
// - unsaved work detection (`createWorkSnapshot`);
// and add it, with a real value, to the tests of these paths.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { loadProjectFromPath, saveProject } = await import('../src/store/projectIO.js');
const { normalizeWorkProject } = await import('../src/store/projectWorkState.js');

const PROJECT = ['data', 'path', 'summary'];
// activateProjectFile registers the disk baseline on open and carries no project data.
const BESIDE_THE_PROJECT = ['activateOpaqueRecipeCache', 'activateProjectFile', 'audioRecipes', 'mediaLibraryPaths', 'mediaTags'];

test('opening a project returns no data beside it that the writes do not know', async (t) => {
  const disk = await createDiskHarness();
  t.after(() => disk.dispose());
  const path = disk.dir('documents', 'P.mbah');
  await saveProject(normalizeWorkProject({ projectType: 'pack', projectName: 'P', rootEntries: [] }), path);
  assert.deepEqual(Object.keys(await loadProjectFromPath(path)).sort(), [...PROJECT, ...BESIDE_THE_PROJECT].sort());
});
