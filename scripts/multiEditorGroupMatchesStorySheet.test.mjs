// Modification groupée d'histoires : elle n'offre que ce que la fiche individuelle offre.
// - Auto-next actif : la fiche individuelle masque « Destination après l'histoire » (Auto-next
//   prend la main) ; la fiche groupée ne doit pas enregistrer un retour sans effet qui ressurgirait
//   à la coupure d'Auto-next.
// - Réaction Accueil de fin : elle remplace la destination Accueil de son histoire (la fiche
//   individuelle l'explique au lieu du sélecteur) ; la fiche groupée n'annonce pas une
//   destination commune fausse et ne la règle que pour les autres histoires.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { installMountedDom } from './treeMountedDom.mjs';
import { mountSurface } from './chromeBench.mjs';

registerHooks({ resolve(id, ctx, next) { return next(id.endsWith('/projectModel') ? `${id}.js` : id, ctx); } });

const { useProjectStore } = await import('../src/store/projectStore.js');
const { MultiEditor } = await import('../src/components/editors/MultiEditor.jsx');
const { NavigationTargetSelect, normalizeSequenceStep } = await import('../src/components/editors/story/storyUtils.jsx');
const { getGeneratedStoryNavigation, getEffectiveEndBehavior } = await import('../src/store/generatedNavigation.js');

async function workspace(t) {
  const dom = installMountedDom();
  let store;
  function App() { store = useProjectStore(); return null; }
  const root = createRoot(dom.document.createElement('div'));
  t.after(async () => { await act(() => root.unmount()); dom.restore(); });
  await act(() => root.render(h(App)));
  await act(() => store.setProjectType('pack'));
  return store;
}

// Fiche groupée des deux premières histoires racine.
function groupSheet(store) {
  const project = store.readProject();
  const allStories = project.rootEntries.filter((entry) => entry.type === 'story');
  const allMenus = project.rootEntries.filter((entry) => entry.type === 'menu');
  const { elements, html } = mountSurface(h(MultiEditor, {
    project,
    selectedIds: new Set(allStories.slice(0, 2).map((entry) => entry.id)),
    allStories,
    allMenus,
    onBulkUpdateItems: store.bulkUpdateItems,
  }));
  const selects = elements.filter((element) => element.type === NavigationTargetSelect).map((element) => element.props);
  return {
    html,
    home: selects.find((props) => props.includeNone),
    afterStory: selects.find((props) => props.hideDefaultWhenResolved),
  };
}

const step = (name) => normalizeSequenceStep({ id: crypto.randomUUID(), name, audio: `${name}.mp3` });

test('réaction Accueil de fin : la fiche groupée ne montre pas de destination Accueil commune fausse', async (t) => {
  const store = await workspace(t);
  let a;
  let c;
  await act(() => {
    a = store.addStory(null, 'A.mp3');
    store.addStory(null, 'B.mp3');
    c = store.addMenu();
    store.updateMenu(c, { name: 'Dossier C' });
    store.addStory(c, 'Conte.mp3');
    store.updateItem(a, {
      afterPlaybackSequence: [step('Question'), step('Réponse')],
      afterPlaybackHomeStep: step('Réaction'),
    });
  });

  await act(() => groupSheet(store).home.onChange(`menu:${c}`));

  const project = store.readProject();
  const [storyA, storyB] = project.rootEntries;
  const home = (entry) => getGeneratedStoryNavigation(entry, null, project, project.rootEntries).storyHome.effectiveTargetId;
  assert.equal(home(storyA), `story_home_step:${storyA.id}`);
  assert.equal(home(storyB), c);
  // La destination n'est enregistrée que là où elle a un effet : rien ne ressurgit chez A
  // si sa réaction disparaît.
  assert.equal(storyA.returnOnHome ?? null, null);
  assert.equal(storyB.returnOnHome, `menu:${c}`);
  assert.equal(groupSheet(store).home.value, '__mixed__');
});

test('réaction Accueil de fin sur toute la sélection : la fiche groupée l’explique comme la fiche individuelle', async (t) => {
  const store = await workspace(t);
  await act(() => {
    for (const name of 'AB') {
      const id = store.addStory(null, `${name}.mp3`);
      store.updateItem(id, { afterPlaybackSequence: [step('Question'), step('Réponse')], afterPlaybackHomeStep: step('Réaction') });
    }
  });
  const view = groupSheet(store);
  assert.equal(view.home, undefined, 'aucun sélecteur Accueil sans effet');
  assert.ok(view.html.includes('Réaction au bouton Accueil (réglée dans « Après la lecture »)'));
});

test('Auto-next : la fiche groupée n’offre pas de destination après l’histoire', async (t) => {
  const store = await workspace(t);
  await act(() => {
    for (const name of 'ABCD') store.addStory(null, `${name}.mp3`);
    store.updateGlobalOption('autoNext', true);
  });
  const view = groupSheet(store);
  assert.equal(view.afterStory, undefined, 'Auto-next prend la main : destination masquée');
  assert.ok(view.html.includes('Auto-next activé'));

  const project = store.readProject();
  const first = project.rootEntries[0];
  assert.equal(
    getEffectiveEndBehavior(first, null, project, project.rootEntries).finalTargetId,
    `story_play:${project.rootEntries[1].id}`,
  );
});

test('Auto-next avec message de fin global : pas de destination après le message en groupe', async (t) => {
  const store = await workspace(t);
  await act(() => {
    for (const name of 'ABCD') store.addStory(null, `${name}.mp3`);
    store.updateGlobalOption('endNode', true);
    store.updateGlobalOption('autoNext', true);
  });
  const view = groupSheet(store);
  assert.equal(view.afterStory, undefined, 'Auto-next prime sur le message de fin, comme la fiche individuelle');
});
