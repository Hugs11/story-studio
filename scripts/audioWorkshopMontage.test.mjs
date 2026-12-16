// Atelier audio : publication d'un montage sans champ (extrait du montage, nouveau son), « Rouvrir le
// montage » (grisé depuis un champ, actif depuis la médiathèque), sources d'une recette protégées de « Non utilisés »,
// et annuler / rétablir de l'arbre qui retrouvent le champ ET sa recette (F5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { publishMontageSound, recipeToPublish } from '../src/components/AudioWorkshop/montagePublish.js';
import { mediaRowMenu, reopenState } from '../src/components/AudioWorkshop/workshopMenus.js';

import { workshopMediaItems } from '../src/components/AudioWorkshop/workshopTimeline.js';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';

import { emptyWorkshopRecipe, newMontageName } from '../src/components/AudioWorkshop/workshopRecipe.js';

const t = (key, params = {}) => `${key}${Object.keys(params).length ? JSON.stringify(params) : ''}`;
const SHA = 'a'.repeat(64);

test('nouveau montage : nom propose traduit, date et heure locales de fichier, sans source initiale', () => {
  const calls = [];
  const name = newMontageName((key, params) => { calls.push({ key, params }); return `Montage ${params.date}`; }, new Date(2026, 10, 28, 14, 45, 6, 789));
  assert.equal(name, 'Montage 2026-11-28 14h45');
  assert.deepEqual(calls, [{ key: 'workshop:foot.name.newMontage', params: { date: '2026-11-28 14h45' } }]);
  assert.doesNotMatch(name, /[<>:"/\\|?*]/);
});
function recipeFor(sourcePath, length = 44100) {
  const recipe = emptyWorkshopRecipe();
  recipe.length = length;
  recipe.sources = [{
    id: 'source-1', path: sourcePath, stream: 0, nativeRate: 44100, channels: 2, nativeLength: length, length,
    identity: { sha256: SHA, quickKey: { size: 10, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
    decode: { ffmpeg: { version: '7', sha256: SHA }, decoder: 'mp3', profile: 'v1', positionMarkers: [null, null, null, null] },
  }];
  recipe.tracks[0].blocks = [{ id: 'b1', sourceId: 'source-1', in: 0, out: length, at: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, crossfadeIn: 0 }];
  return recipe;
}

test('extrait du montage : la plage passe par le geste extract du moteur, sans plage tout le montage', async () => {
  const recipe = recipeFor('C:/m/a.mp3', 88200);
  const calls = [];
  const query = async (gesture) => { calls.push(gesture); return { recipe: { ...recipe, length: 44100 } }; };
  assert.equal(await recipeToPublish(query, recipe, null), recipe);
  assert.equal(await recipeToPublish(query, recipe, { ok: false }), recipe);
  const cut = await recipeToPublish(query, recipe, { ok: true, inFrame: 1000, outFrame: 45100 });
  assert.equal(cut.length, 44100);
  assert.deepEqual(calls, [{ kind: 'extract', start: 1000, stop: 45100 }]);
});

test('publication sans champ : kind extract (rien à confirmer), nom nettoyé, recette enregistrée avec le fichier', async () => {
  const recipe = recipeFor('C:/m/a.mp3');
  const sent = [];
  const registered = [];
  const out = await publishMontageSound({
    invoke: async (command, args) => { sent.push({ command, args }); return { output: 'C:/w/Mon son.flac', publicationId: null }; },
    runWithOutput: async (context, run) => run({ arguments: async () => ({ workspaceDir: context.root }) }),
    outputContext: { root: 'C:/w' },
    newRequestId: () => 'req-1',
    recipe, sources: { 'source-1': 'C:/m/a.mp3' }, name: '  Mon son ', fallbackName: 'repli', project: 'p',
    register: (applied) => registered.push(applied),
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].command, 'audio_workshop_publish');
  assert.equal(sent[0].args.kind, 'extract');
  assert.equal(sent[0].args.requestId, 'req-1');
  assert.equal(sent[0].args.workspaceDir, 'C:/w');
  assert.match(sent[0].args.outputStem, /^Mon son$/);
  assert.deepEqual(registered, [{ output: 'C:/w/Mon son.flac', recipe }]);
  assert.equal(out.output, 'C:/w/Mon son.flac');
  await assert.rejects(
    () => publishMontageSound({ invoke: async () => ({}), runWithOutput: async () => ({}), outputContext: {}, newRequestId: () => 'x', recipe: emptyWorkshopRecipe(), sources: {}, name: 'a', fallbackName: 'b', project: 'p' }),
    RangeError,
    'un montage vide ne se publie pas',
  );
});

test('Rouvrir le montage : grisé depuis un champ avec le chemin, actif depuis la médiathèque, absent sans recette', () => {
  const used = reopenState({ t, hasRecipe: true, fromField: true, usageLabel: 'Récit de Hayate' });
  assert.deepEqual([used.visible, used.disabled], [true, true]);
  assert.match(used.tip, /source\.reopen\.lockedUsed.*Récit de Hayate/);
  const unused = reopenState({ t, hasRecipe: true, fromField: true });
  assert.equal(unused.tip, 'workshop:source.reopen.locked');
  const library = reopenState({ t, hasRecipe: true, fromField: false, usageLabel: 'Récit de Hayate' });
  assert.deepEqual([library.visible, library.disabled], [true, false]);
  assert.equal(reopenState({ t, hasRecipe: false, fromField: false }).visible, false);
  const calls = [];
  const items = mediaRowMenu({ t, reopen: used, onOpen: () => calls.push('open'), onReopen: () => calls.push('reopen') });
  assert.deepEqual(items.map((item) => [item.action, !!item.disabled]), [['openSource', false], ['reopen', true]]);
  assert.equal(items[1].sub, used.tip, 'la raison du grisé est dite dans le menu');
  assert.equal(mediaRowMenu({ t, reopen: { visible: false }, onOpen() {}, onReopen() {} }).length, 1);
});

test("sources d'une recette : protégées pour un montage employé ou en médiathèque, libérées après retrait de la recette", () => {
  const recipes = { 'C:/w/montage.flac': recipeFor('C:/m/source.mp3') };
  const listed = (project, audioRecipes = recipes) => collectMediaLibrary({
    project, extraPaths: ['C:/m/source.mp3', 'C:/m/libre.mp3', 'C:/w/montage.flac'],
    audioRecipes,
  });
  const unusedNames = (items) => workshopMediaItems(items, { filter: 'unused' }).map((item) => item.name);
  // Produit employé (récit racine) : sa source est protégée, la source libre ne l'est pas.
  const used = listed({ rootAudio: 'C:/w/montage.flac', rootEntries: [] });
  assert.equal(used.find((item) => item.name === 'source.mp3').recipeSource, true);
  assert.equal(used.find((item) => item.name === 'libre.mp3').recipeSource, undefined);
  assert.deepEqual(unusedNames(used), ['libre.mp3'], "la source du montage n'est pas proposée comme inutilisée");
  // Le montage resté en médiathèque protège encore sa source.
  const later = listed({ rootEntries: [] });
  assert.equal(later.find((item) => item.name === 'source.mp3').recipeSource, true);
  assert.deepEqual(later.find((item) => item.name === 'source.mp3').recipeProducts, ['C:/w/montage.flac']);
  assert.deepEqual(unusedNames(later).sort(), ['libre.mp3', 'montage.flac']);
  const removed = listed({ rootEntries: [] }, {});
  assert.equal(removed.find((item) => item.name === 'source.mp3').recipeSource, undefined);
  assert.deepEqual(unusedNames(removed).sort(), ['libre.mp3', 'montage.flac', 'source.mp3']);
  // Aucun son employé ne disparaît pour autant : le produit employé reste listé et employé.
  assert.equal(used.find((item) => item.name === 'montage.flac').inProject, true);
});
