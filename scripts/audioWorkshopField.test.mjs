// Éditer un champ son dans l'atelier (recette d'une coupe / d'un rognage, publication depuis un
// champ, réouverture d'une recette, aiguillage, forme d'onde de la ligne de temps).
import test from 'node:test';
import assert from 'node:assert/strict';
import { TIMELINE_RATE } from '../src/audio/positionClock.js';
import { assignSlotMedia } from '../src/components/AdvancedWorkspace/mediaSlotAssign.js';
import { ensureFieldAssigned, FIELD_ASSIGN_REFUSED_CODE, publishFieldRecipe } from '../src/components/AudioWorkshop/fieldPublish.js';
import {
  confirmSavedPublications, holdPublication, resetWaitingPublications, savedProjectReferences, waitingPublications,
} from '../src/components/AudioWorkshop/pendingPublications.js';
import { recoverWorkshopPublications, recoveryArguments } from '../src/components/AudioWorkshop/workshopRecover.js';
import {
  fieldOriginKind, fieldPlaceGesture, findFieldRecipe, rangeGesture, recipeSourceMap, timelineLanes, timelinePeaks,
} from '../src/components/AudioWorkshop/fieldMontage.js';
import { emptyWorkshopRecipe, resolveSourceRange } from '../src/components/AudioWorkshop/workshopRecipe.js';

const FILE = 'C:/work/medias/fichiers-importes/histoire.mp3';
const SHA = 'a'.repeat(64);
const LENGTH = 10 * TIMELINE_RATE;
const SOURCE = {
  id: 'source-1', path: FILE, stream: 0, nativeRate: TIMELINE_RATE, channels: 2, nativeLength: LENGTH, length: LENGTH,
  identity: { sha256: SHA, quickKey: { size: 12, modifiedMs: null, createdMs: null, edgesSha256: SHA } },
  decode: { ffmpeg: { version: 't', sha256: SHA }, decoder: 'mp3', profile: 'v1', positionMarkers: [null, null, null, null] },
};
const recipeOf = (blocks, length) => ({
  ...emptyWorkshopRecipe(), length, sources: [SOURCE],
  tracks: [{ id: 'track-1', gainDb: 0, followTime: true, blocks }],
});

// Moteur simulé et ordre des appels de la publication d'un champ.
function harness({ publish, confirm, assign, rollBack } = {}) {
  const log = [];
  const invoke = async (name, args) => {
    log.push(`invoke:${name}`);
    if (name === 'audio_workshop_publish') {
      if (publish) return publish(args);
      return { publicationId: 'pub-1', output: 'C:/work/medias/fichiers-importes/histoire-2.flac', sha256: SHA, frames: 5 };
    }
    if (name === 'audio_workshop_confirm_assigned') { if (confirm) return confirm(args); return null; }
    if (name === 'audio_workshop_roll_back') { if (rollBack) return rollBack(args); return null; }
    throw new Error(`commande inattendue ${name}`);
  };
  const deps = {
    invoke,
    runWithOutput: async (context, run) => { log.push('output'); return run({ arguments: async () => ({ workspaceDir: 'C:/work' }) }); },
    outputContext: { root: 'C:/work', ephemeral: true },
    assign: async (args) => { log.push('assign'); return assign ? assign(args) : undefined; },
    newRequestId: () => 'req-1',
  };
  return { deps, log };
}
const base = (extra = {}) => ({
  recipe: recipeOf([{ id: 'b1', sourceId: 'source-1', in: 0, out: 5 * TIMELINE_RATE, at: 0 }], 5 * TIMELINE_RATE),
  sources: { 'source-1': FILE },
  previousField: FILE,
  sharedField: false,
  outputStem: 'histoire',
  project: 'C:/p.mbah',
  ...extra,
});

test('publication depuis un champ : publish puis affectation, aucune sauvegarde forcée ni confirm (en attente)', async () => {
  const h = harness();
  let published;
  const inner = h.deps.invoke;
  h.deps.invoke = async (name, args) => { if (name === 'audio_workshop_publish') published = args; return inner(name, args); };
  const result = await publishFieldRecipe({ ...h.deps, ...base({ sharedField: true }) });
  assert.deepEqual(h.log, ['output', 'invoke:audio_workshop_publish', 'assign']);
  assert.deepEqual(published.kind, { validation: { previousField: FILE, sharedField: true } });
  assert.equal(published.requestId, 'req-1');
  assert.deepEqual(published.sources, { 'source-1': FILE });
  assert.equal(published.outputStem, 'histoire');
  assert.equal(published.workspaceDir, 'C:/work');
  assert.equal(result.status, 'pending');
  assert.equal(result.publicationId, 'pub-1');
  assert.equal(result.project, 'C:/p.mbah');
  assert.equal(result.output, 'C:/work/medias/fichiers-importes/histoire-2.flac');
});

test('publication depuis un champ : l’affectation reçoit la sortie et la recette produite', async () => {
  const h = harness();
  let seen;
  h.deps.assign = async (args) => { seen = args; };
  const input = base();
  await publishFieldRecipe({ ...h.deps, ...input });
  assert.equal(seen.output, 'C:/work/medias/fichiers-importes/histoire-2.flac');
  assert.equal(seen.recipe, input.recipe);
});

test('affectation refusée : roll_back, jamais de confirm, l’erreur remonte', async () => {
  const h = harness({ assign: () => { throw new Error('affectation refusée'); } });
  await assert.rejects(publishFieldRecipe({ ...h.deps, ...base() }), /affectation refusée/);
  assert.deepEqual(h.log, ['output', 'invoke:audio_workshop_publish', 'assign', 'invoke:audio_workshop_roll_back']);
});

test('échec de publish : rien n’est affecté ni sauvegardé', async () => {
  const h = harness({ publish: () => { throw { code: 'AUDIO_WORKSHOP_PUBLISH_FAILED' }; } });
  await assert.rejects(publishFieldRecipe({ ...h.deps, ...base() }));
  assert.deepEqual(h.log, ['output', 'invoke:audio_workshop_publish']);
});

test('une recette vide n’est pas publiée', async () => {
  const h = harness();
  await assert.rejects(publishFieldRecipe({ ...h.deps, ...base({ recipe: recipeOf([], 0) }) }));
  assert.deepEqual(h.log, []);
});

test('couper la plage et rogner : gestes du moteur, bornes en trames', () => {
  const range = resolveSourceRange({ markIn: 2, markOut: 4, length: LENGTH });
  assert.deepEqual(rangeGesture('cut', range), { kind: 'cutRange', start: 2 * TIMELINE_RATE, stop: 4 * TIMELINE_RATE });
  assert.deepEqual(rangeGesture('keep', range), { kind: 'extract', start: 2 * TIMELINE_RATE, stop: 4 * TIMELINE_RATE });
  assert.equal(rangeGesture('cut', { ok: false, reason: 'invalid' }), null);
  const whole = resolveSourceRange({ markIn: null, markOut: null, length: LENGTH });
  assert.deepEqual(rangeGesture('keep', whole), { kind: 'extract', start: 0, stop: LENGTH });
});

test('geste de départ : le son du champ posé à la suite sur la piste 1', () => {
  const gesture = fieldPlaceGesture(SOURCE);
  assert.equal(gesture.kind, 'place');
  assert.equal(gesture.track, 'track-1');
  assert.equal(gesture.sourceIn, 0);
  assert.equal(gesture.sourceOut, LENGTH);
  assert.deepEqual(gesture.placement, { kind: 'append' });
});

test('« Éditer » rouvre la recette du son produit (clé de chemin souple), sinon rien', () => {
  const recipe = recipeOf([{ id: 'b1', sourceId: 'source-1', in: 0, out: LENGTH, at: 0 }], LENGTH);
  const table = { [FILE]: recipe };
  assert.equal(findFieldRecipe(table, FILE), recipe);
  assert.equal(findFieldRecipe(table, FILE.replaceAll('/', '\\')), recipe);
  assert.equal(findFieldRecipe(table, 'C:/autre.flac'), null);
  assert.equal(findFieldRecipe({ [FILE]: { version: 99 } }, FILE), null);
  assert.equal(findFieldRecipe(undefined, FILE), null);
  assert.deepEqual(recipeSourceMap(recipe), { 'source-1': FILE });
});

test('forme d’onde de la ligne de temps : pics de la source recollés selon les blocs', () => {
  const peaks = { windowSeconds: 1, count: 4, windows: Int16Array.from([-100, 100, -200, 200, -300, 300, -400, 400]) };
  // Bloc a : source 1 s -> 3 s en tête ; bloc b : source 3 s -> 4 s à 2 s.
  const recipe = recipeOf([
    { id: 'a', sourceId: 'source-1', in: 1 * TIMELINE_RATE, out: 3 * TIMELINE_RATE, at: 0 },
    { id: 'b', sourceId: 'source-1', in: 3 * TIMELINE_RATE, out: 4 * TIMELINE_RATE, at: 2 * TIMELINE_RATE },
  ], 3 * TIMELINE_RATE);
  const built = timelinePeaks(recipe, { 'source-1': peaks });
  assert.equal(built.count, 3);
  assert.equal(built.windowSeconds, 1);
  assert.deepEqual([...built.windows], [-200, 200, -300, 300, -400, 400]);
  assert.equal(built.duration, 3);
  assert.equal(timelinePeaks(recipe, {}), null);
});

// ---- Publication en attente (confirmée à l'enregistrement), affectation refusée, reprise.

const OUT = 'C:/work/medias/fichiers-importes/histoire-2.flac';

test('publication : projet jamais enregistré, Valider ne sauvegarde rien et ne confirme rien ; la confirmation attend le premier enregistrement', async () => {
  resetWaitingPublications();
  const h = harness();
  const published = await publishFieldRecipe({ ...h.deps, ...base({ project: 'C:/work' }) });
  assert.equal(published.status, 'pending');
  assert.ok(!h.log.includes('save') && !h.log.includes('invoke:audio_workshop_confirm_assigned'));
  holdPublication(published);
  const calls = [];
  const invoke = async (name, args) => { calls.push([name, args]); };
  // Enregistrement écrit avant l'affectation : il ne désigne pas la sortie, rien n'est confirmé.
  let outcome = await confirmSavedPublications({ invoke, saved: { audioRecipes: {}, project: { rootEntries: [] }, mediaLibraryPaths: [] } });
  assert.deepEqual(outcome.confirmed, []);
  assert.equal(waitingPublications().length, 1);
  // Premier enregistrement qui contient la sortie (clé de recette, chemin souple) : confirmé une seule fois.
  const saved = { audioRecipes: { [OUT.replaceAll('/', '\\')]: {} }, project: { rootEntries: [] }, mediaLibraryPaths: [] };
  outcome = await confirmSavedPublications({ invoke, saved });
  assert.deepEqual(outcome.confirmed, ['pub-1']);
  assert.deepEqual(calls, [['audio_workshop_confirm_assigned', { publicationId: 'pub-1' }]]);
  assert.equal(waitingPublications().length, 0);
  assert.deepEqual((await confirmSavedPublications({ invoke, saved })).confirmed, []);
});

test('publication : une confirmation refusée par le moteur est signalée sans lever, la publication n’est pas rejouée', async () => {
  resetWaitingPublications();
  holdPublication({ publicationId: 'pub-9', output: OUT, project: 'C:/p.mbah' });
  const failures = [];
  const outcome = await confirmSavedPublications({
    invoke: async () => { throw new Error('inconnue'); },
    saved: { audioRecipes: { [OUT]: {} } },
    onFailure: (entry) => failures.push(entry.publicationId),
  });
  assert.deepEqual(failures, ['pub-9']);
  assert.equal(outcome.failed.length, 1);
  assert.equal(waitingPublications().length, 0);
  holdPublication({ publicationId: null, output: OUT, project: 'x' });
  assert.equal(waitingPublications().length, 0);
});

test('publication : le projet écrit désigne la sortie par recette ou médiathèque, au chemin près', () => {
  const entry = { output: OUT };
  assert.equal(savedProjectReferences(entry, { audioRecipes: { [OUT]: {} } }), true);
  assert.equal(savedProjectReferences(entry, { mediaLibraryPaths: [OUT] }), true);
  assert.equal(savedProjectReferences(entry, { audioRecipes: { 'D:/range/histoire-2.flac': {} } }), true);
  assert.equal(savedProjectReferences(entry, { audioRecipes: { 'C:/autre.flac': {} }, mediaLibraryPaths: [] }), false);
  assert.equal(savedProjectReferences(entry, {}), false);
});

test('affectation : une affectation rendue « refusée » sans exception fait roll_back, jamais de confirm', async () => {
  for (const status of ['refused', 'stale', 'held', 'busy']) {
    const h = harness({ assign: (args) => ensureFieldAssigned({ status, args }) });
    await assert.rejects(
      publishFieldRecipe({ ...h.deps, ...base() }),
      (error) => error.code === FIELD_ASSIGN_REFUSED_CODE && error.held === (status === 'held'),
    );
    assert.deepEqual(h.log, ['output', 'invoke:audio_workshop_publish', 'assign', 'invoke:audio_workshop_roll_back']);
  }
});

test('affectation : seules les issues appliquées ou sans statut (éditeurs de menus) valent une affectation', () => {
  for (const ok of [undefined, null, { status: 'applied' }, 'x']) assert.doesNotThrow(() => ensureFieldAssigned(ok));
});

test('couper la plage et rogner exigent les deux marques, sans quoi aucun geste', () => {
  const half = resolveSourceRange({ markIn: 2, markOut: null, length: LENGTH });
  assert.equal(rangeGesture('cut', half, { markIn: 2, markOut: null }), null);
  assert.equal(rangeGesture('keep', half, { markIn: 2, markOut: null }), null);
  const none = resolveSourceRange({ markIn: null, markOut: null, length: LENGTH });
  assert.equal(rangeGesture('cut', none, { markIn: null, markOut: null }), null);
  const both = resolveSourceRange({ markIn: 2, markOut: 4, length: LENGTH });
  assert.deepEqual(rangeGesture('cut', both, { markIn: 2, markOut: 4 }), { kind: 'cutRange', start: 2 * TIMELINE_RATE, stop: 4 * TIMELINE_RATE });
});

test('reprise à l’ouverture : arguments (clé du projet, références, matière des recettes, dossiers) et commande', async () => {
  const recipe = recipeOf([{ id: 'b1', sourceId: 'source-1', in: 0, out: LENGTH, at: 0 }], LENGTH);
  const loaded = {
    path: 'C:\\projets\\a.mbah',
    data: { rootEntries: [] },
    audioRecipes: { [OUT]: recipe },
    mediaLibraryPaths: [FILE, './relatif.mp3'],
  };
  const args = recoveryArguments(loaded);
  assert.equal(args.project, 'C:/projets/a.mbah');
  assert.deepEqual(args.assigned, [OUT, FILE]);
  assert.deepEqual(args.dependedOn, [FILE]);
  assert.deepEqual(args.mediaDirs, ['C:/work/medias/fichiers-importes']);
  const calls = [];
  const reports = await recoverWorkshopPublications({
    invoke: async (name, a) => { calls.push([name, a]); return [{ state: 'rolledBack', output: OUT }]; }, loaded,
  });
  assert.equal(calls[0][0], 'audio_workshop_recover');
  assert.deepEqual(reports, [{ state: 'rolledBack', output: OUT }]);
  // Projet sans chemin : rien à trancher ; échec du moteur : l'ouverture n'est pas empêchée.
  assert.deepEqual(await recoverWorkshopPublications({ invoke: async () => { throw new Error('x'); }, loaded: { data: {} } }), []);
  const errors = [];
  assert.deepEqual(await recoverWorkshopPublications({ invoke: async () => { throw new Error('x'); }, loaded, onError: (e) => errors.push(e) }), []);
  assert.equal(errors.length, 1);
});

test('ligne de temps : pistes et blocs numérotés pour la gouttière et les bandeaux ; destination du champ', () => {
  const recipe = recipeOf([
    { id: 'b', sourceId: 'source-1', in: 3 * TIMELINE_RATE, out: 4 * TIMELINE_RATE, at: 2 * TIMELINE_RATE },
    { id: 'a', sourceId: 'source-1', in: 1 * TIMELINE_RATE, out: 3 * TIMELINE_RATE, at: 0 },
  ], 3 * TIMELINE_RATE);
  const [lane] = timelineLanes(recipe);
  assert.equal(lane.n, 1);
  assert.deepEqual(lane.blocks.map((b) => [b.id, b.n, b.start, b.duration]), [['a', 1, 0, 2], ['b', 2, 2, 1]]);
  assert.equal(fieldOriginKind('tree:story.narrative.label'), 'recit');
  assert.equal(fieldOriginKind('tree:story.selection.audio'), 'selection');
  assert.equal(fieldOriginKind(undefined), 'other');
});

test('affectation : un graphe occupé ou verrouillé rend « held », jamais un succès ; la validation fait roll_back', async () => {
  const applied = { status: 'applied' };
  const onAssignMedia = async () => applied;
  assert.deepEqual(await assignSlotMedia({ path: 'C:/m/a.flac', disabled: true, onAssignMedia, stageUuid: 's', field: 'audio' }), { status: 'held' });
  assert.deepEqual(await assignSlotMedia({ path: 'C:/m/a.flac', disabled: false, onAssignMedia: null, stageUuid: 's', field: 'audio' }), { status: 'refused' });
  assert.equal(await assignSlotMedia({ path: 'C:/m/a.flac', disabled: false, onAssignMedia, stageUuid: 's', field: 'audio' }), applied);
  const h = harness({ assign: async () => ensureFieldAssigned(await assignSlotMedia({ path: 'x', disabled: true, onAssignMedia, stageUuid: 's', field: 'audio' })) });
  await assert.rejects(publishFieldRecipe({ ...h.deps, ...base() }), (error) => error.code === FIELD_ASSIGN_REFUSED_CODE && error.held === true);
  assert.deepEqual(h.log, ['output', 'invoke:audio_workshop_publish', 'assign', 'invoke:audio_workshop_roll_back']);
});
