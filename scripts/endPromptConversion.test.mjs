// « Convertir en scénario de fin » : l'Étape 1 reprend le message de fin local
// (son, contrôles, destinations OK et Accueil) avec le même comportement joué.
//
// La fiche « Après la lecture » (AfterPlaySection) est montée sur le vrai store
// et ses vraies mutations ; seuls la traduction en contexte React et les
// dialogues sont doublés. Le geste suit l'interface : « Réglages avancés » →
// « Ajouter un audio de fin » → son → « Bouton OK » / « Bouton Accueil » →
// « Convertir en scénario de fin ».
import './chromeBench.mjs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

registerHooks({ load(url, context, next) {
  const mock = url.endsWith('/Dialog.jsx') ? 'export const useErrorDialog = () => ({}), useOptionalErrorDialog = () => null, Dialog = () => null'
    : url.endsWith('/useTreeTranslation.jsx') ? 'export const useTreeTranslation = () => ({language: "fr"}), TreeText = () => null'
    : null;
  return mock ? { shortCircuit: true, format: 'module', source: mock } : next(url, context);
} });
const { ProjectActionsContext } = await import('../src/store/ProjectActionsContext.js');
ProjectActionsContext._currentValue = {};
const { AfterPlaySection } = await import('../src/components/editors/story/AfterPlaySection.jsx');
const { collectAllMenus, collectAllStories, normalizeProjectData } = await import('../src/store/projectModel.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useProjectMutations } = await import('../src/hooks/useProjectMutations.js');
const { createFirstEndSequenceStep } = await import('../src/store/endPromptConversion.js');

const MEDIA = '/ui-media';

function story(n) {
  return {
    id: `histoire-${n}`,
    type: 'story',
    name: `histoire-${n}`,
    audio: `${MEDIA}/histoire-${n}.wav`,
    itemAudio: `${MEDIA}/histoire-${n}-titre.wav`,
    itemImage: `${MEDIA}/histoire-${n}.png`,
  };
}

function mount() {
  let store; let mutations;
  const app = runner(() => {
    store = useProjectStore();
    mutations = useProjectMutations({ store });
  });
  app.render();
  store.loadProject(normalizeProjectData({
    projectType: 'pack',
    rootName: 'Menu de test',
    rootAudio: `${MEDIA}/titre.wav`,
    rootEntries: [{
      id: 'dossier',
      type: 'menu',
      name: 'Dossier de test',
      audio: `${MEDIA}/dossier.wav`,
      children: [story(1), story(2)],
    }],
  }));
  app.render();
  function props(index) {
    const project = store.project;
    const parentMenu = project.rootEntries[0];
    const node = parentMenu.children[index];
    return {
      project, node, parentMenu,
      allMenus: collectAllMenus(project), allStories: collectAllStories(project),
      onUpdate(fields) { mutations.handleUpdateItem(fields, node.id); app.render(); },
    };
  }
  const sections = [0, 1].map((index) => runner(() => AfterPlaySection(props(index))));
  return { props, sections };
}

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  return tree?.props ? [tree, ...elements(tree.props.children)] : [];
}
const find = (surface, type) => elements(surface.render()).filter((e) => e.type.name === type);
function click(surface, label) {
  const button = elements(surface.render()).find((e) => e.props.children === label && e.props.onClick);
  assert.ok(button && !button.props.disabled, label);
  button.props.onClick();
}
function choose(field, label) {
  const list = runner(() => field.type(field.props));
  elements(list.render()).find((e) => e.props.onClick).props.onClick();
  const option = elements(list.render()).find((e) => e.props.role === 'option'
    && elements(e).some((child) => child.props.children === label));
  assert.ok(option && !option.props.disabled, label);
  option.props.onClick();
}

// Message de fin local réglé par la fiche, puis converti. `home` : libellé de la
// liste, ou valeur posée directement (« aucune », « Histoire suivante »).
function convert(index, { ok, home }) {
  const { props, sections } = mount();
  const section = sections[index];
  find(section, 'StoryDisclosure')[0].props.onToggle();
  click(section, 'Ajouter un audio de fin');
  find(section, 'AudioField')[0].props.onPick(`${MEDIA}/fin.wav`);
  if (ok) choose(find(section, 'NavigationTargetSelect').at(-2), ok);
  if (home?.value) find(section, 'NavigationTargetSelect').at(-1).props.onChange(home.value);
  else if (home) choose(find(section, 'NavigationTargetSelect').at(-1), home);
  const before = props(index).node;
  assert.equal(before.afterPlaybackPromptAudio, `${MEDIA}/fin.wav`);
  click(section, 'Convertir en scénario de fin');
  const after = props(index).node;
  assert.equal(after.afterPlaybackSequence.length, 1);
  assert.equal(after.afterPlaybackPromptAudio, null, 'le message est bien remplacé par le scénario');
  return { before, step: after.afterPlaybackSequence[0] };
}

test('l Étape 1 reprend le son et les destinations OK et Accueil du message', () => {
  const { before, step } = convert(0, { ok: 'Lecture directe - histoire-2', home: 'histoire-2' });
  assert.ok(before.afterPlaybackPromptOkTarget && before.afterPlaybackPromptHomeTarget);
  assert.deepEqual(
    [step.audio, step.okTarget, step.homeTarget, step.homeNone, step.homeFollowsOk],
    [before.afterPlaybackPromptAudio, before.afterPlaybackPromptOkTarget, before.afterPlaybackPromptHomeTarget, false, false],
  );
  assert.deepEqual(step.controlSettings, { autoplay: true, ok: true, home: true, pause: false, wheel: false });
});

test('Accueil « aucune » reste aucune dans l Étape 1', () => {
  const { step } = convert(0, { ok: 'Lecture directe - histoire-2', home: { value: '__none__' } });
  assert.deepEqual([step.homeNone, step.homeTarget, step.homeFollowsOk], [true, null, false]);
});

test('Accueil vide (suit OK) devient « comme OK »', () => {
  const { step } = convert(0, { ok: 'Lecture directe - histoire-2' });
  assert.deepEqual([step.homeNone, step.homeTarget, step.homeFollowsOk], [false, null, true]);
});

test('Histoire suivante est gardée quand une histoire suit celle-ci', () => {
  const { step } = convert(0, { home: { value: 'next_story' } });
  assert.deepEqual([step.homeNone, step.homeTarget, step.homeFollowsOk], [false, 'next_story', false]);
});

test('Histoire suivante sur la dernière histoire du dossier devient « comme OK »', () => {
  const { step } = convert(1, { home: { value: 'next_story' } });
  assert.deepEqual([step.homeNone, step.homeTarget, step.homeFollowsOk], [false, null, true]);
});

test('les contrôles réglés sur le message passent dans l Étape 1', () => {
  const step = createFirstEndSequenceStep({
    id: 'h',
    afterPlaybackPromptAudio: '/fin.wav',
    afterPlaybackPromptControlSettings: { autoplay: false, ok: true, home: false, pause: true, wheel: null },
  }, { name: 'Étape 1' });
  assert.deepEqual(step.controlSettings, { autoplay: false, ok: true, home: false, pause: true, wheel: false });
});

test('sans message, « Ajouter un scénario de fin » crée toujours une Étape 1 vide', () => {
  const step = createFirstEndSequenceStep({ id: 'h' }, { name: 'Étape 1' });
  assert.deepEqual(
    [step.name, step.audio, step.okTarget, step.homeTarget, step.homeNone, step.homeFollowsOk, step.controlSettings],
    ['Étape 1', null, null, null, false, false, { autoplay: true, ok: true, home: true, pause: false, wheel: false }],
  );
});
