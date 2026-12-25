import test from 'node:test';
import { translateTree } from '../src/i18n/treePresentation.js';
import { applyGeneratedAudioToTarget } from '../src/store/generatedAudioTarget.js';
import assert from 'node:assert/strict';

import {
  canShowTextImageBatchAction,
  chooseTitleBatch,
  titleAudioTarget,
  titleImageUpdate,
  getStoryEndModeTargetIds,
  getTextImageBatchTargets,
  storyEndModeUpdate,
} from '../src/components/editors/multiEditorBatchTargets.js';
import { rootTitle } from '../src/store/packMetadataModel.js';
import { projectRootNode } from '../src/store/projectModel/operations.js';
import { summarizeEffectiveStoryEnds } from '../src/store/generatedNavigation.js';

test('Images-titres : Menu racine, histoires et dossiers avec image, le reste laissé de côté', () => {
  const nodes = [
    { id: 'root', type: 'root' },
    { id: 'story-a', type: 'story' },
    { id: 'menu-a', type: 'menu', autoBlackImage: false },
    { id: 'zip-a', type: 'zip' },
    { id: 'menu-b', type: 'menu', autoBlackImage: true },
    { id: 'end-node', type: 'end-node' },
  ];
  assert.deepEqual(getTextImageBatchTargets(nodes).map((node) => node.id), ['root', 'story-a', 'menu-a']);
  assert.equal(canShowTextImageBatchAction(nodes), true);
  assert.equal(canShowTextImageBatchAction(nodes.slice(3)), false);
});

test('Images-titres : l’image du Menu racine est lue dans le projet et protégée comme les autres', async () => {
  const root = { id: 'root', type: 'root', name: 'Contes' };
  const empty = { id: 'a', type: 'story' };
  const project = { rootImage: '/ws/couverture.png', thumbnailImage: '/ws/vignette.png', sameImage: false };
  const batch = await chooseTitleBatch([root, empty], project, 'image', { showChoiceDialog(d) {
    assert.equal(d.message, '1 élément sur 2 a déjà une image.');
    return 'missing';
  } }, translateTree);
  assert.deepEqual(batch, { nodes: [empty], onlyMissing: true });
  const live = projectRootNode(project);
  assert.deepEqual(titleImageUpdate(live, '/ws/titre.png', true), {});
  assert.deepEqual(titleImageUpdate(live, '/ws/titre.png', false), { rootImage: '/ws/titre.png', autoGenerateRootImage: false });
  assert.deepEqual(titleImageUpdate({ ...live, sameImage: true }, '/ws/titre.png', false),
    { rootImage: '/ws/titre.png', thumbnailImage: '/ws/titre.png', autoGenerateRootImage: false });
});

test('titre du Menu racine : nom d’auteur, puis titre du pack, jamais « Menu racine »', () => {
  assert.equal(rootTitle({ rootName: 'Au dodo', packMetadata: { title: 'Contes' } }), 'Au dodo');
  assert.equal(rootTitle({ rootName: 'Menu racine', packMetadata: { title: 'Contes' }, projectName: 'p' }), 'Contes');
  assert.equal(rootTitle({ rootName: 'Menu racine', packMetadata: { title: '' }, projectName: '' }), '');
});

// Bascule groupée « Rester / Enchaîner » : même règle que la fiche individuelle, une fin
// personnelle part seule (histoire importée comprise) et n'est jamais réglée par la bascule.
function endModeProject(rootEntries, globalOptions = {}) {
  return { projectType: 'pack', rootEntries, globalOptions };
}
const plain = {
  id: 'plain', type: 'story', name: 'plain', controlSettings: { autoplay: true, ok: false },
  returnAfterPlay: 'story:prompt',
};
const prompt = {
  id: 'prompt', type: 'story', name: 'prompt', nativeStageId: 'native-prompt',
  afterPlaybackPromptAudio: 'fin.mp3', controlSettings: { autoplay: true, ok: false },
  returnAfterPlay: 'story:plain',
};
const sequence = {
  id: 'sequence', type: 'story', name: 'sequence', afterPlaybackSequence: [{ id: 'e1' }],
  controlSettings: { autoplay: false, ok: true },
};

function applyStay(nodes, project) {
  const update = storyEndModeUpdate(false);
  const targets = new Set(getStoryEndModeTargetIds(nodes, project));
  return nodes.map((node) => (targets.has(node.id) ? { ...node, ...update(node) } : node));
}

test('bascule groupée : masquée quand toute la sélection a une fin personnelle', () => {
  const project = endModeProject([prompt, sequence]);
  assert.deepEqual(getStoryEndModeTargetIds([prompt, sequence], project), []);
  const summary = summarizeEffectiveStoryEnds([prompt, sequence], () => null, project, project.rootEntries);
  assert.equal(summary.isMixed, false);
  assert.equal(summary.autoContinuation, true);
});

test('bascule groupée : sélection mixte, les histoires à fin personnelle ne sont pas modifiées', () => {
  const project = endModeProject([plain, prompt]);
  assert.deepEqual(getStoryEndModeTargetIds([plain, prompt], project), ['plain']);
  const [plainAfter, promptAfter] = applyStay([plain, prompt], project);
  assert.deepEqual(promptAfter, prompt, 'commandes et destination de la fin personnelle intactes');
  assert.deepEqual(plainAfter.controlSettings, { autoplay: false, ok: true });
  assert.equal(plainAfter.returnAfterPlay, null);
  const after = endModeProject([plainAfter, promptAfter]);
  const summary = summarizeEffectiveStoryEnds([plainAfter, promptAfter], () => null, after, after.rootEntries);
  assert.equal(summary.isMixed, true, 'la fin personnelle enchaîne toujours, l’autre reste');
});

test('bascule groupée : Auto-next actif, elle est masquée comme sur la fiche', () => {
  const project = endModeProject([plain, prompt], { autoNext: true });
  assert.deepEqual(getStoryEndModeTargetIds([plain, prompt], project), []);
});

for (const media of ['audio', 'image']) {
  const field = media === 'audio' ? 'itemAudio' : 'itemImage';
  const empty = { id: 'a', type: 'story', audio: 'récit.wav' };
  const full = { ...empty, id: 'b', [field]: 'manuel' };
  test(media + ' : sans titre existant, lancement direct', async () => {
    const nodes = [empty];
    assert.deepEqual(await chooseTitleBatch(nodes, {}, media, { showChoiceDialog: assert.fail }, translateTree),
      { nodes, onlyMissing: false });
  });

  test(media + ' : seuls les manquants sont proposés par défaut, sans écriture tardive', async () => {
    const dialog = { showChoiceDialog(d) {
      assert.equal(d.message, '1 histoire sur 2 a déjà ' + (media === 'audio' ? 'un titre parlé.' : 'une image.'));
      assert.deepEqual(d.actions.map(a => a.value), ['cancel', 'all', 'missing']);
      assert.equal(d.actions[2].kind, 'primary');
      assert.equal(d.actions[2].autoFocus, true);
      return 'missing';
    } };
    const batch = await chooseTitleBatch([full, empty], {}, media, dialog, translateTree);
    assert.deepEqual(batch, { nodes: [empty], onlyMissing: true });
    const live = { ...empty, [field]: 'manuel' };
    if (media === 'image') {
      assert.deepEqual(titleImageUpdate(live, 'nouveau', batch.onlyMissing), {});
      assert.equal(titleImageUpdate(empty, 'nouveau', batch.onlyMissing).itemImage, 'nouveau');
    } else {
      const target = titleAudioTarget(empty, batch.onlyMissing);
      assert.equal(target.onlyMissing, true);
      applyGeneratedAudioToTarget({ target, path: 'nouveau', store: {
        readProject: () => ({ projectType: 'pack', rootEntries: [live] }), updateItem: assert.fail,
      } });
    }
  });

  test(media + ' : tout est rempli, annuler ou tout refaire', async () => {
    const nodes = [full, { type: 'menu', id: 'm', audio: 'manuel', image: 'manuel' }];
    for (const choice of ['cancel', null, 'all']) {
      const batch = await chooseTitleBatch(nodes, {}, media, { showChoiceDialog(d) {
        assert.match(d.message, /^2 éléments sur 2 ont déjà/);
        assert.deepEqual(d.actions.map(a => a.label), ['Annuler', 'Tout refaire']);
        return choice;
      } }, translateTree);
      assert.deepEqual(batch, choice === 'all' ? { nodes, onlyMissing: false } : null);
    }
  });
}

test('12 titres sur 40, les 28 manquants seulement', async () => {
  const nodes = Array.from({ length: 40 }, (_, id) => ({ id, type: 'story', itemAudio: id < 12 ? 'voix' : null }));
  const batch = await chooseTitleBatch(nodes, {}, 'audio', { showChoiceDialog(d) {
    assert.equal(d.message, '12 histoires sur 40 ont déjà un titre parlé.');
    assert.equal(d.actions[2].label, 'Créer seulement les 28 manquants');
    return 'missing';
  } }, translateTree);
  assert.deepEqual(batch.nodes, nodes.slice(12));
});

test('un titre voulu silencieux n’est compté ni posé ni manquant', async () => {
  const silent = { id: 's', type: 'story', audio: 'récit.wav', silentTitleStage: true };
  const nodes = [silent, { id: 'a', type: 'story', itemAudio: 'voix' }, { id: 'b', type: 'story', audio: 'récit.wav' }];
  const batch = await chooseTitleBatch(nodes, {}, 'audio', { showChoiceDialog(d) {
    assert.equal(d.message, '1 histoire sur 3 a déjà un titre parlé.');
    return 'missing';
  } }, translateTree);
  assert.deepEqual(batch.nodes, [nodes[2]]);
});

test('la couverture et le message de fin ont chacun leur voix', async () => {
  const project = { projectType: 'pack', rootAudio: 'couverture' };
  const end = { type: 'end-node' };
  const batch = await chooseTitleBatch([{ type: 'root' }, end], project, 'audio',
    { showChoiceDialog: () => 'missing' }, translateTree);
  assert.deepEqual(batch.nodes, [end]);
  const target = titleAudioTarget(end, batch.onlyMissing);
  const writes = [];
  const store = { readProject: () => project, updateGlobalEndMessage: fields => writes.push(fields) };
  applyGeneratedAudioToTarget({ target, path: 'fin', store });
  project.nightModeAudio = 'voix personnelle';
  applyGeneratedAudioToTarget({ target, path: 'autre', store });
  assert.deepEqual(writes, [{ nightModeAudio: 'fin' }]);
});
