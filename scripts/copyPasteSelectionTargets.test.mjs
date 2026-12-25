import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { I18nextProvider } from 'react-i18next';
import { installMountedDom, click } from './treeMountedDom.mjs';
import { createServer } from './viteTestServer.mjs';

// Copier plusieurs entrées ensemble (sélection Ctrl, pas un dossier) puis les
// coller : un renvoi de l'une vers l'autre suit la copie, comme pour un
// dossier copié entier. Avant correction, la copie de A enchaînait encore sur
// l'ancienne B, ce qu'on n'entendait que sur la Lunii.
test('copier-coller d’une sélection : les renvois internes suivent les copies', async t => {
  const dom = installMountedDom();
  const server = await createServer({ configFile: false, plugins: [react()], server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const load = path => server.ssrLoadModule('/src/' + path);
  try {
    const i18n = (await load('i18n/index.js')).initializeI18n('fr');
    const { useProjectStore } = await load('store/projectStore.js');
    const { buildProjectIndex, collectAllStories } = await load('store/projectModel/index.js');
    const { useTreeClipboard } = await load('components/TreePanel/useTreeClipboard.js');
    const { useDiagramClipboard } = await load('components/diagram/diagram/useDiagramClipboard.js');
    const { NavigationTargetSelect } = await load('components/editors/story/storyUtils.jsx');

    async function mount(t, editor) {
      const host = dom.document.createElement('div');
      dom.document.body.appendChild(host);
      const root = createRoot(host);
      t.after(async () => { await act(async () => root.unmount()); });
      const ctx = {};
      // Les deux éditeurs ont chacun leur presse-papiers ; l'éditeur est fixé
      // pour tout le montage.
      const useEditorClipboard = editor === 'graphe'
        ? ({ common, store, index }) => useDiagramClipboard({ ...common, project: store.project, projectIndex: index })
        : ({ common, getEntry, index }) => useTreeClipboard({ ...common, getEntry, getParentId: id => index.parentMenuById.get(id) });
      function Panel({ selectedIds, edited }) {
        const store = useProjectStore();
        ctx.store = store;
        const index = buildProjectIndex(store.project);
        const getEntry = id => index.entryById.get(id);
        const common = { selectedIds, onPasteEntries: store.pasteEntriesToMenu, onCutPasteEntries: store.cutPasteEntriesToMenu };
        ctx.clipboard = useEditorClipboard({ common, store, index, getEntry });
        if (!edited) return null;
        return React.createElement(NavigationTargetSelect, {
          currentStoryId: edited, value: getEntry(edited).returnAfterPlay ?? '',
          allMenus: index.flatEntries.filter(e => e.type === 'menu').map(e => e.entry),
          allStories: collectAllStories(store.project, index),
          onChange: target => store.updateItem(edited, { returnAfterPlay: target || null }),
        });
      }
      ctx.render = (ids, edited) => act(async () => root.render(React.createElement(
        I18nextProvider, { i18n }, React.createElement(Panel, { selectedIds: new Set(ids), edited }),
      )));
      ctx.label = () => host.querySelector('.navigation-listbox-label').textContent;
      await ctx.render([]);
      await act(async () => {
        const { store } = ctx;
        store.setProjectType('pack');
        ctx.first = store.addMenu();
        ctx.dest = store.addMenu();
        store.updateMenu(ctx.first, { name: 'Tome 1' });
        store.updateMenu(ctx.dest, { name: 'Tome 2' });
        ctx.a = store.addStory(ctx.first, 'A.mp3');
        ctx.b = store.addStory(ctx.first, 'B.mp3');
        ctx.outside = store.addStory(ctx.first, 'C.mp3');
      });
      // Geste réel : A → « Après la lecture » → « Lecture directe - B ».
      await ctx.render([ctx.a], ctx.a);
      await act(async () => click(host.querySelector('.navigation-listbox-trigger')));
      const option = host.querySelectorAll('button').find(n => n.textContent === 'Lecture directe - B');
      assert.ok(option, host.textContent);
      await act(async () => click(option));
      assert.equal(ctx.label(), 'Lecture directe - B');
      return ctx;
    }

    for (const editor of ['menus', 'graphe']) {
      await t.test(`${editor} — A et B copiés ensemble puis « Coller ici »`, async t => {
        const ctx = await mount(t, editor);
        await ctx.render([ctx.a, ctx.b]);
        await act(async () => ctx.clipboard.handleCopy(ctx.a));
        await ctx.render([ctx.dest]);
        await act(async () => ctx.clipboard.handlePaste(ctx.dest));
        const [copyA, copyB] = ctx.store.project.rootEntries[1].children;
        assert.notEqual(copyA.id, ctx.a);
        assert.notEqual(copyB.id, ctx.b);
        assert.equal(copyA.returnAfterPlay, `story_play:${copyB.id}`, 'la copie de A enchaîne sur la copie de B');
        await act(async () => ctx.store.updateItem(copyB.id, { name: 'B bis' }));
        await ctx.render([copyA.id], copyA.id);
        assert.equal(ctx.label(), 'Lecture directe - B bis');
        // L'original n'a pas bougé.
        assert.equal(ctx.store.project.rootEntries[0].children[0].returnAfterPlay, `story_play:${ctx.b}`);

        // Un second collage du même presse-papiers donne des copies neuves,
        // reliées entre elles et non aux copies précédentes.
        await act(async () => ctx.clipboard.handlePaste(ctx.dest));
        const [, , copyA2, copyB2] = ctx.store.project.rootEntries[1].children;
        assert.notEqual(copyB2.id, copyB.id);
        assert.equal(copyA2.returnAfterPlay, `story_play:${copyB2.id}`);
      });
    }

    await t.test('témoin — dossier entier copié', async t => {
      const ctx = await mount(t, 'menus');
      await ctx.render([ctx.first]);
      await act(async () => ctx.clipboard.handleCopy(ctx.first));
      await ctx.render([ctx.dest]);
      await act(async () => ctx.clipboard.handlePaste(ctx.dest));
      const [copyA, copyB] = ctx.store.project.rootEntries[1].children[0].children;
      assert.equal(copyA.returnAfterPlay, `story_play:${copyB.id}`);
    });

    await t.test('témoin — un renvoi vers une entrée non copiée garde sa cible', async t => {
      const ctx = await mount(t, 'menus');
      await act(async () => ctx.store.updateItem(ctx.a, { returnAfterPlay: `story_play:${ctx.outside}` }));
      await ctx.render([ctx.a, ctx.b]);
      await act(async () => ctx.clipboard.handleCopy(ctx.a));
      await ctx.render([ctx.dest]);
      await act(async () => ctx.clipboard.handlePaste(ctx.dest));
      const [copyA] = ctx.store.project.rootEntries[1].children;
      assert.equal(copyA.returnAfterPlay, `story_play:${ctx.outside}`);
    });

    await t.test('le collage d’une sélection est une seule étape annulable', async t => {
      const ctx = await mount(t, 'menus');
      await ctx.render([ctx.a, ctx.b]);
      await act(async () => ctx.clipboard.handleCopy(ctx.a));
      await ctx.render([ctx.dest]);
      await act(async () => ctx.clipboard.handlePaste(ctx.dest));
      assert.equal(ctx.store.project.rootEntries[1].children.length, 2);
      await act(async () => ctx.store.undo());
      assert.equal(ctx.store.project.rootEntries[1].children.length, 0);
      assert.equal(ctx.store.project.rootEntries[0].children[0].returnAfterPlay, `story_play:${ctx.b}`);
    });

    await t.test('couper-coller une sélection garde identifiants et renvois', async t => {
      const ctx = await mount(t, 'menus');
      await ctx.render([ctx.a, ctx.b]);
      await act(async () => ctx.clipboard.handleCut(ctx.a));
      await ctx.render([ctx.dest]);
      await act(async () => ctx.clipboard.handlePaste(ctx.dest));
      const moved = ctx.store.project.rootEntries[1].children;
      assert.deepEqual(moved.map(e => e.id), [ctx.a, ctx.b]);
      assert.equal(moved[0].returnAfterPlay, `story_play:${ctx.b}`);
    });
  } finally { await server.close(); dom.restore(); }
});
