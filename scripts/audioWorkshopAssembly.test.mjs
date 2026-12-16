import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
registerHooks({ load(url, context, next) {
  if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
  return next(url, context);
} });
const { useAudioWorkshopLauncher } = await import('../src/components/AudioWorkshop/useAudioWorkshopLauncher.js');
const { useFieldMontage } = await import('../src/components/AudioWorkshop/useFieldMontage.js');
const { reopenFallbackMessage } = await import('../src/components/AudioWorkshop/workshopErrors.js');
const { publishMontageSound } = await import('../src/components/AudioWorkshop/montagePublish.js');
const { newMontageName } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { assembleWorkshopSelection } = await import('../src/components/AudioWorkshop/workshopAssembly.js');
const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

const missing = 'AUDIO_WORKSHOP_FILE_NOT_FOUND';
for (const [label, codes, expected] of [
  ['une source absente', [null, missing], 'Le montage ne peut pas être rouvert : la source « B.wav » est introuvable. Le son actuel sert de point de départ.'],
  ['deux sources absentes', [missing, missing], 'Le montage ne peut pas être rouvert. Sources introuvables : A.wav, B.wav. Le son actuel sert de point de départ.'],
  ['accès refusé', [null, 'AUDIO_WORKSHOP_ACCESS_DENIED'], 'Le montage ne peut pas être rouvert. Le son actuel sert de point de départ.'],
]) {
  test('réouverture du champ : ' + label, async () => {
    const file = 'C:/w/F.flac';
    const recipe = JSON.parse(read('scripts/fixtures/audio-recipe-v1.json'));
    const paths = ['/sons/A.wav', 'C:\\sons\\B.wav'];
    recipe.sources = paths.map((path, i) => ({ ...recipe.sources[0], path, id: String(i) }));
    const calls = [];
    const disk = await createDiskHarness({ commands: {
      audio_source_request: () => crypto.randomUUID(),
      audio_source_cancel: () => true,
      audio_workshop_check_source: ({ source }) => {
        calls.push(source.path);
        const code = codes[paths.indexOf(source.path)];
        if (code) throw { code: 'AUDIO_WORKSHOP_CHECK_FAILED', params: {}, detail: JSON.stringify({ code, params: {} }) };
        return { status: 'ready' };
      },
      audio_workshop_inspect_source: ({ id, path }) => {
        calls.push(path);
        return { id, path, length: 44100 };
      },
      audio_workshop_apply_gesture: ({ recipe, gesture }) => ({ recipe: { ...recipe, sources: [gesture.source] } }),
    } });
    const hook = runner(() => useFieldMontage({ file, readAudioRecipes: () => ({ [file]: recipe }) }));
    try {
      hook.render(); hook.flush();
      for (let i = 0; i < 20 && hook.render().status === 'loading'; i++) await new Promise(resolve => setImmediate(resolve));
      const montage = hook.render();
      assert.deepEqual(calls, [...paths, file]);
      assert.equal(montage.status, 'ready');
      assert.deepEqual(montage.recipe.sources.map(source => source.path), [file]);
      assert.equal(reopenFallbackMessage(montage.fallbackReason), expected);
    } finally { hook.unmount(); await disk.dispose(); }
  });
}

const items = [
  { id: 'b', path: 'C:/w/Partie 2.wav', name: 'Partie 2.wav', kind: 'audio', exists: true },
  { id: 'a', path: 'C:/w/Partie 1.wav', name: 'Partie 1.wav', kind: 'audio', exists: true },
];

test('Assembler ouvre le montage sans source, conserve le nom historique et les demandes contextuelles', () => {
  const invalidations = [];
  const hook = runner(() => useAudioWorkshopLauncher({
    setCreationNotice() {}, setPendingSelectPaths() {}, setActivePopover() {},
    onInvalidateMediaToolRequest: (...args) => invalidations.push(args), getMeta() { throw Error('pas de duree approchée'); },
  }));
  try {
    hook.render().openAssemblyWorkshop(items);
    let session = hook.render().session;
    assert.equal(session.item, null);
    assert.equal(session.request, null);
    assert.equal(session.initialItems, items);
    assert.equal(session.initialName, 'Partie_assemble');
    assert.equal(invalidations.length, 1);
    const request = { requestId: 'r', storyNames: ['Hayate Pt.1', 'Hayate Pt.2'] };
    hook.render().openAssemblyWorkshop(items, { request });
    session = hook.render().session;
    assert.equal(session.initialName, 'Hayate');
    assert.equal(session.request, request);
    assert.equal(invalidations.length, 1);
    hook.render().openNewWorkshop();
    assert.deepEqual(hook.render().session, { item: null, request: null });
    assert.equal(newMontageName((key, { date }) => 'Montage ' + date, new Date(2026, 10, 28, 10, 4)), 'Montage 2026-11-28 10h04');
  } finally { hook.unmount(); }
});

test('la sélection assemblée suit le tri affiché, jamais l’ordre de clic', () => {
  const explorer = read('src/components/MediaExplorer/MediaExplorerImpl.jsx');
  assert.match(explorer, /const selectedAudioItems = sortedVisible\.filter\(/);
  assert.match(explorer, /workshop\.openAssemblyWorkshop\(selectedAudioItems, \{ projectName \}\)/);
  assert.match(explorer, /initialItems=\{workshop\.session\.initialItems\}/);
  assert.doesNotMatch(read('src/components/MediaExplorer/MediaExplorerContent.jsx'), /visible\.map\(/, 'la grille affiche le meme tri que la liste');
});

test('le hook pose les sources exactes à la suite sur piste 1, puis publie un nouveau son et sa recette', async () => {
  const gestures = []; const inspections = [];
  const disk = await createDiskHarness({ commands: {
    audio_source_request: () => crypto.randomUUID(),
    audio_source_cancel: () => true,
    audio_workshop_inspect_source: ({ id, path }) => {
      inspections.push(path);
      return { id, path, length: path === items[0].path ? 44101 : 22051 };
    },
    audio_workshop_apply_gesture: ({ recipe, gesture }) => {
      gestures.push(gesture);
      assert.equal(gesture.track, 'track-1');
      assert.deepEqual(gesture.placement, { kind: 'append' });
      assert.equal(gesture.sourceIn, 0);
      assert.equal(gesture.sourceOut, gesture.source.length);
      return { recipe: { ...recipe, length: recipe.length + gesture.source.length,
        sources: [...recipe.sources, gesture.source],
        tracks: [{ ...recipe.tracks[0], blocks: [...recipe.tracks[0].blocks, {
          id: gesture.id, sourceId: gesture.source.id, in: 0, out: gesture.sourceOut, at: recipe.length,
        }] }],
      } };
    },
    audio_waveform_peaks: () => { throw new Error('pics hors de ce test'); },
  } });
  const hook = runner(() => useFieldMontage({ file: null, blank: true, initialItems: items }));
  try {
    hook.render(); hook.flush();
    for (let i = 0; i < 20 && hook.render().status === 'loading'; i++) await new Promise(resolve => setImmediate(resolve));
    const montage = hook.render();
    assert.equal(montage.status, 'ready');
    assert.deepEqual(inspections, items.map(item => item.path));
    assert.equal(gestures.length, 2);
    assert.deepEqual(montage.recipe.tracks[0].blocks.map(b => [b.at, b.out]), [[0, 44101], [44101, 22051]]);
    assert.equal(montage.recipe.length, 66152);
    assert.equal(montage.modified, true, 'fermer sans produire demande de confirmer');
    const calls = []; const registered = [];
    await publishMontageSound({
      recipe: montage.recipe, sources: montage.sources, name: 'Hayate', fallbackName: 'Montage', project: 'p',
      runWithOutput: async (_, run) => run({ arguments: async () => ({ workspaceDir: 'C:/w' }) }),
      newRequestId: () => 'publication', register: result => registered.push(result),
      invoke: async (command, args) => { calls.push({ command, args }); return { output: 'C:/w/Hayate.flac' }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'audio_workshop_publish');
    assert.equal(calls[0].args.kind, 'extract');
    assert.equal(calls[0].args.outputStem, 'Hayate');
    assert.deepEqual(registered, [{ output: 'C:/w/Hayate.flac', recipe: montage.recipe }]);
    const workshop = read('src/components/AudioWorkshop/AudioWorkshop.jsx');
    assert.match(workshop, /initialName \|\| newMontageName\(t\)/);
    assert.match(workshop, /t\('workshop:foot\.saveNew'\)/);
  } finally { hook.unmount(); await disk.dispose(); }
});

test('un fichier répété réutilise une source et pose deux blocs', async () => {
  const inspections = [];
  const recipe = await assembleWorkshopSelection([items[0], items[0]], {
    inspect: async (id, path) => {
      inspections.push(path);
      return { id, path, length: 44101 };
    },
    apply: async (recipe, gesture) => {
      const existing = recipe.sources.find(source => source.path === gesture.source.path);
      assert.ok(!existing || existing.id === gesture.source.id, 'le moteur refuse deux sources du même fichier');
      return { recipe: { ...recipe,
        length: recipe.length + gesture.source.length,
        sources: existing ? recipe.sources : [...recipe.sources, gesture.source],
        tracks: [{ ...recipe.tracks[0], blocks: [...recipe.tracks[0].blocks, {
          id: gesture.id, sourceId: gesture.source.id, in: 0, out: gesture.sourceOut, at: recipe.length,
        }] }],
      } };
    },
  });
  assert.deepEqual(inspections, [items[0].path]);
  assert.equal(recipe.sources.length, 1);
  assert.deepEqual(recipe.tracks[0].blocks.map(block => [block.id, block.sourceId, block.at, block.out]), [
    ['block-1', recipe.sources[0].id, 0, 44101],
    ['block-2', recipe.sources[0].id, 44101, 44101],
  ]);
});

test('retrait de la commande et de la fenêtre sans repli', () => {
  for (const path of ['src-tauri/src/lib.rs', 'src-tauri/src/commands/files.rs', 'src-tauri/src/services/project_files/audio/pipeline.rs']) {
    assert.doesNotMatch(read(path), /concat_audio_files/);
  }
  assert.doesNotMatch(read('src/components/MediaExplorer/MediaExplorerImpl.jsx'), /AudioAssemblyModal|assemblyOpen|assemblyItems|assemblyRequest/);
  for (const lang of ['fr', 'en', 'it', '_meta']) assert.doesNotMatch(read('src/locales/' + lang + '/media.json'), /"assembly\./);
});

