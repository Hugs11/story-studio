import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { installMountedDom } from './treeMountedDom.mjs';
import { createServer } from './viteTestServer.mjs';

// Glisser-déposer dans l'arbre de l'éditeur par menus : l'ordre obtenu doit
// suivre le trait d'insertion affiché (avant / après l'élément survolé), que
// l'on déplace un élément ou une sélection, dans son dossier ou vers un autre.
// Passe par les vrais hooks (`useTreeDnd`, `useProjectMutations`) et le vrai
// store, comme l'arbre monté ; seul dnd-kit est remplacé par ses évènements.
//
// `folders` : contenu des dossiers créés dans l'ordre ; `drag` : éléments
// sélectionnés et glissés (le premier est celui qu'on tient) ; `over` : nom de
// l'élément ou du dossier survolé ; `expect` : contenu final des dossiers.
const SCENARIOS = [
  // Un élément, même dossier, vers le bas.
  { folders: ['ABCD'], drag: 'A', over: 'C', side: 'before', expect: ['BACD'] },
  { folders: ['ABCD'], drag: 'A', over: 'C', side: 'after', expect: ['BCAD'] },
  { folders: ['ABCD'], drag: 'B', over: 'D', side: 'after', expect: ['ACDB'] },
  // Un élément, même dossier, vers le haut.
  { folders: ['ABCD'], drag: 'D', over: 'B', side: 'after', expect: ['ABDC'] },
  { folders: ['ABCD'], drag: 'D', over: 'B', side: 'before', expect: ['ADBC'] },
  { folders: ['ABCD'], drag: 'C', over: 'A', side: 'before', expect: ['CABD'] },
  // Sélection multiple, même dossier.
  { folders: ['ABCD'], drag: 'AB', over: 'C', side: 'after', expect: ['CABD'] },
  { folders: ['ABCD'], drag: 'AC', over: 'D', side: 'before', expect: ['BACD'] },
  { folders: ['ABCD'], drag: 'CD', over: 'A', side: 'after', expect: ['ACDB'] },
  // Un élément vers un autre dossier.
  { folders: ['AB', 'CDE'], drag: 'A', over: 'D', side: 'before', expect: ['B', 'CADE'] },
  { folders: ['AB', 'CDE'], drag: 'A', over: 'D', side: 'after', expect: ['B', 'CDAE'] },
  { folders: ['AB', 'CDE'], drag: 'B', over: 'C', side: 'before', expect: ['A', 'BCDE'] },
  // Sélection multiple vers un autre dossier.
  { folders: ['AB', 'CDE'], drag: 'AB', over: 'D', side: 'before', expect: ['', 'CABDE'] },
  { folders: ['AB', 'CDE'], drag: 'AB', over: 'D', side: 'after', expect: ['', 'CDABE'] },
  { folders: ['AB', 'CDE'], drag: 'AB', over: 'C', side: 'before', expect: ['', 'ABCDE'] },
  { folders: ['AB', 'CDE'], drag: 'AB', over: 'E', side: 'after', expect: ['', 'CDEAB'] },
  { folders: ['AB', 'CDE'], drag: 'BA', over: 'D', side: 'before', expect: ['', 'CABDE'] },
  // Dépôt sur un dossier : à la fin de ce dossier, comme avant.
  { folders: ['AB', 'CDE'], drag: 'A', over: 1, side: 'inside', expect: ['B', 'CDEA'] },
  { folders: ['AB', 'CDE'], drag: 'AB', over: 1, side: 'inside', expect: ['', 'CDEAB'] },
  // Dossiers glissés à la racine : même règle que les histoires.
  { rootFolders: 'FGH', drag: 'F', over: 'H', side: 'before', expect: 'GFH' },
  { rootFolders: 'FGH', drag: 'F', over: 'G', side: 'after', expect: 'GFH' },
  { rootFolders: 'FGH', drag: 'H', over: 'F', side: 'after', expect: 'FHG' },
  { rootFolders: 'FGH', drag: 'H', over: 'G', side: 'before', expect: 'FHG' },
];

// Histoire : moitié haute / basse. Dossier : 6 px en haut / en bas, sinon dedans.
const POINTER_Y = {
  story: { before: 108, after: 124 },
  menu: { before: 102, after: 130, inside: 116 },
};

test('arbre : le dépôt suit le trait d’insertion et reste une seule étape annulable', async (t) => {
  const dom = installMountedDom();
  const server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const load = (path) => server.ssrLoadModule(`/src/${path}`);
  try {
    (await load('i18n/index.js')).initializeI18n('fr');
    const { useProjectStore } = await load('store/projectStore.js');
    const { buildProjectIndex } = await load('store/projectModel/index.js');
    const { useProjectMutations } = await load('hooks/useProjectMutations.js');
    const { useTreeDnd } = await load('components/TreePanel/useTreeDnd.js');
    const { resolveDropTargetForNode } = await load('components/tree/treeOperations.js');

    for (const scenario of SCENARIOS) {
      const { folders = [], rootFolders = '', drag: dragged, over: overName, side, expect } = scenario;
      const layout = rootFolders ? `dossiers ${rootFolders}` : folders.join(' | ');
      const label = `${dragged} ${side} ${typeof overName === 'number' ? `dossier ${overName + 1}` : overName} (${layout})`;
      await t.test(label, async (t) => {
        const root = createRoot(dom.document.createElement('div'));
        t.after(async () => { await act(async () => root.unmount()); });
        let store;
        let drag;
        const selectedIds = new Set();
        function Panel() {
          store = useProjectStore();
          const { project } = store;
          const projectIndex = buildProjectIndex(project);
          const getEntry = (id) => projectIndex.entryById.get(id);
          drag = useTreeDnd({
            project,
            projectIndex,
            selectedIds,
            flatNodes: projectIndex.flatEntries,
            getEntry,
            getParentId: (id) => projectIndex.parentMenuById.get(id),
            getContainerEntries: (id) => (id == null ? project.rootEntries : getEntry(id).children),
            onReorder: useProjectMutations({ store }).handleReorder,
            onMoveToMenu: store.moveItemToMenu,
          });
          return null;
        }
        await act(async () => root.render(React.createElement(Panel)));

        const ids = {};
        const folderIds = [];
        await act(async () => {
          store.setProjectType('pack');
          for (const names of folders) {
            const folderId = store.addMenu();
            folderIds.push(folderId);
            for (const name of names) ids[name] = store.addStory(folderId, `${name}.mp3`);
          }
          for (const name of rootFolders) {
            ids[name] = store.addMenu();
            store.updateMenu(ids[name], { name });
          }
          if (dragged.length > 1) for (const name of dragged) selectedIds.add(ids[name]);
        });
        const folderContents = () => (rootFolders
          ? store.readProject().rootEntries.map((entry) => entry.name).join('')
          : folderIds.map((folderId) => (
            store.readProject().rootEntries.find((entry) => entry.id === folderId).children.map((entry) => entry.name).join('')
          )));
        const before = folderContents();

        const overId = typeof overName === 'number' ? folderIds[overName] : ids[overName];
        const overType = typeof overName === 'number' || rootFolders ? 'menu' : 'story';
        const rect = { top: 100, bottom: 132, left: 0, right: 200, width: 200, height: 32 };
        const active = { id: ids[dragged[0]], rect: { current: { translated: rect } } };
        const over = { id: overId, rect, data: { current: {} } };
        await act(async () => drag.handleDragStart({ active }));
        const hits = drag.collisionDetection({
          pointerCoordinates: { x: 60, y: POINTER_Y[overType][side] },
          droppableContainers: [over],
          droppableRects: new Map([[over.id, rect]]),
        });
        assert.equal(hits[0].id, over.id);
        await act(async () => drag.handleDragMove({ active, over }));
        // Le trait affiché est celui que le dépôt doit respecter.
        assert.equal(resolveDropTargetForNode(over.id, overType, drag.dropInfo), side);
        await act(async () => drag.handleDragEnd({ active, over }));
        assert.deepEqual(folderContents(), expect);

        // Une seule annulation rend l'ordre d'avant le geste.
        await act(async () => { store.undo(); });
        assert.deepEqual(folderContents(), before);
      });
    }
  } finally {
    await server.close();
    dom.restore();
  }
});
