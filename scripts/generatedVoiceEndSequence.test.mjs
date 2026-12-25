// Voix générée pour une étape du scénario de fin, le scénario étant modifié
// pendant la synthèse.
//
// Store, file de voix, dispatch (`useAiGeneration`) et exécuteur (`useXttsJobs`)
// intacts ; seuls l'ordonnanceur React et la réponse native sont doublés, la
// réponse étant retenue jusqu'après la modification.
//
// Attendu : au retour, seul le son de l'étape visée est posé sur l'état courant
// du scénario ; une étape supprimée entre-temps n'est ni recréée ni sonorisée.

import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useXttsStore } = await import('../src/store/xttsStore.js');
const { useAiGeneration } = await import('../src/hooks/useAiGeneration.js');
const { useXttsJobs } = await import('../src/hooks/useXttsJobs.js');
const { buildProjectIndex, findEntryById, normalizeProjectData } = await import('../src/store/projectModel.js');
const { normalizeSequenceStep } = await import('../src/store/mediaFieldUpdates.js');

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const noop = () => {};
const VOICE = '/session/voix-generees/fin.wav';
const step = (n) => normalizeSequenceStep({
  id: `etape-${n}`,
  name: `Étape ${n}`,
  controlSettings: { autoplay: n === 1, ok: true },
}, n - 1);

function project() {
  return normalizeProjectData({
    projectType: 'pack',
    projectName: 'Fin',
    rootEntries: [{
      id: 'histoire',
      type: 'story',
      name: 'Histoire',
      audio: '/medias/histoire.wav',
      afterPlaybackSequence: [step(1), step(2)],
      afterPlaybackHomeStep: normalizeSequenceStep({ id: 'accueil', name: 'Attente' }, 0),
    }],
  });
}

// Lance la voix vers `target`, applique `edit` pendant la synthèse, puis rend la
// réponse native. Retourne l'histoire telle qu'après le retour de la voix.
async function runVoice(target, edit) {
  let reply;
  const nativeReply = new Promise((resolve) => { reply = resolve; });
  const previousInvoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command) => {
    if (command === 'piper_generate_audio') return nativeReply;
    throw new Error(`commande non doublée : ${command}`);
  };
  try {
    let store; let xtts; let ai;
    const app = runner(() => {
      store = useProjectStore();
      xtts = useXttsStore();
      ai = useAiGeneration({
        store,
        mediaStorageRef: { current: { root: '/session', storage: store.project.storage, ephemeral: true } },
        sdStore: {},
        xttsStore: xtts,
        projectIndex: buildProjectIndex(store.project),
        xttsSettings: { backend: 'piper' },
        setBottomPanelOpen: noop,
        setBottomPanelTab: noop,
      });
      useXttsJobs(xtts, ai.applyGeneratedAudioToTarget, '/session');
      return store;
    });
    app.render();
    app.flush();
    store.loadProject(project());
    app.render();
    await ai.handleQueueXttsGenerate({ target, request: { text: 'Une voix.' } });
    app.render();
    app.flush(); // le job part : réponse native retenue
    app.render();
    assert.equal(xtts.jobs[0].status, 'running');
    const story = () => findEntryById(store.project, 'histoire');
    edit(store, story());
    app.render();
    reply(VOICE);
    await settle();
    app.render();
    assert.equal(xtts.jobs[0].status, 'done');
    assert.equal(xtts.jobs[0].resultPath, VOICE, 'le fichier produit reste le résultat du job');
    return story();
  } finally {
    window.__TAURI_INTERNALS__.invoke = previousInvoke;
  }
}

const sequenceTarget = (stepId) => ({ kind: 'storySequence', entryId: 'histoire', stepId, field: 'audio' });

test('une étape ajoutée pendant la synthèse est gardée, la voix rejoint son étape', async () => {
  const story = await runVoice(sequenceTarget('etape-1'), (store, current) => {
    store.updateItem('histoire', { afterPlaybackSequence: [...current.afterPlaybackSequence, step(3)] });
  });
  assert.deepEqual(story.afterPlaybackSequence.map((s) => s.id), ['etape-1', 'etape-2', 'etape-3']);
  assert.deepEqual(story.afterPlaybackSequence.map((s) => s.audio), [VOICE, null, null]);
});

test('une étape renommée ou déplacée pendant la synthèse garde ses réglages et reçoit sa voix', async () => {
  const story = await runVoice(sequenceTarget('etape-1'), (store, current) => {
    const [first, second] = current.afterPlaybackSequence;
    store.updateItem('histoire', {
      afterPlaybackSequence: [second, { ...first, name: 'Au revoir', homeNone: true }],
    });
  });
  assert.deepEqual(story.afterPlaybackSequence.map((s) => [s.id, s.name, s.audio, s.homeNone]), [
    ['etape-2', 'Étape 2', null, false],
    ['etape-1', 'Au revoir', VOICE, true],
  ]);
});

test('une étape supprimée pendant la synthèse n est ni recréée ni sonorisée', async () => {
  const story = await runVoice(sequenceTarget('etape-1'), (store, current) => {
    store.updateItem('histoire', { afterPlaybackSequence: current.afterPlaybackSequence.slice(1) });
  });
  assert.deepEqual(story.afterPlaybackSequence.map((s) => [s.id, s.audio]), [['etape-2', null]]);
});

test('la réaction au bouton Accueil garde les réglages faits pendant la synthèse', async () => {
  const story = await runVoice({ kind: 'storyHomeStep', entryId: 'histoire', field: 'audio' }, (store, current) => {
    store.updateItem('histoire', { afterPlaybackHomeStep: { ...current.afterPlaybackHomeStep, name: 'Pause', homeNone: true } });
  });
  assert.equal(story.afterPlaybackHomeStep.name, 'Pause');
  assert.equal(story.afterPlaybackHomeStep.homeNone, true);
  assert.equal(story.afterPlaybackHomeStep.audio, VOICE);
});

test('une réaction au bouton Accueil retirée pendant la synthèse n est pas recréée', async () => {
  const story = await runVoice({ kind: 'storyHomeStep', entryId: 'histoire', field: 'audio' }, (store) => {
    store.updateItem('histoire', { afterPlaybackHomeStep: null });
  });
  assert.equal(story.afterPlaybackHomeStep, null);
});

test('une réaction au bouton Accueil retirée puis recréée pendant la synthèse garde son nouveau son', async () => {
  const story = await runVoice({ kind: 'storyHomeStep', entryId: 'histoire', stepId: 'accueil', field: 'audio' }, (store) => {
    store.updateItem('histoire', { afterPlaybackHomeStep: null });
    store.updateItem('histoire', {
      afterPlaybackHomeStep: normalizeSequenceStep({ id: 'accueil-2', name: 'Attente', audio: '/medias/autre.wav' }, 0),
    });
  });
  assert.equal(story.afterPlaybackHomeStep.id, 'accueil-2');
  assert.equal(story.afterPlaybackHomeStep.audio, '/medias/autre.wav');
});

test('la réaction au bouton Accueil visée par son identifiant reçoit sa voix', async () => {
  const story = await runVoice({ kind: 'storyHomeStep', entryId: 'histoire', stepId: 'accueil', field: 'audio' }, noop);
  assert.equal(story.afterPlaybackHomeStep.audio, VOICE);
});
