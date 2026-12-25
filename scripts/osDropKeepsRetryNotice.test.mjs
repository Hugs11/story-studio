// Après un import partiel (useMediaImport), un dépôt de l'Explorateur (useOsFileDrop) garde l'avis « Réessayer ».
import test from 'node:test';
import assert from 'node:assert/strict';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
const { Window } = await import('@tauri-apps/api/window');
const { useMediaImport } = await import('../src/hooks/useMediaImport.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { buildProjectIndex } = await import('../src/store/projectModel.js');
const noop = () => {};

for (const dropped of ['image sur une histoire', 'son dans l’arbre']) {
  test(`un dépôt (${dropped}) garde l'avis « Réessayer » d'un import partiel`, async (t) => {
    const disk = await createDiskHarness({ commands: {
      download_podcast_media: async ({ url }) => {
        if (url.endsWith('/2')) throw new Error('réseau');
        return '/media/episode.mp3';
      },
      path_kinds: ({ paths }) => paths.map(() => 'file'),
    } });
    window.__TAURI_INTERNALS__.metadata = { currentWindow: { label: 'main' } };
    let listen;
    t.mock.method(Window.prototype, 'scaleFactor', async () => 1);
    t.mock.method(Window.prototype, 'onDragDropEvent', async (handler) => { listen = handler; return noop; });
    const el = Object.assign(new EventTarget(), {
      dataset: { mediaNodeId: 'a', mediaNodeType: 'story', treeNodeId: 'a' }, isConnected: true,
      classList: { add: noop, remove: noop },
      closest(s) {
        if (s === '[data-os-drop-zone]') return { dataset: { osDropZone: 'treepanel' } };
        if (s.includes('data-media-node-id')) return this;
        return null;
      },
    });
    globalThis.document = { elementsFromPoint: () => [el], querySelector: () => null };
    let notice = null;
    let store; let imports;
    const app = runner(() => {
      store = useProjectStore();
      imports = useMediaImport({
        store, projectIndex: buildProjectIndex(store.project),
        workspaceDirRef: { current: disk.workspace }, workspaceDir: disk.workspace,
        copyGeneratedMediaToProject: async (p) => p, maybeCopyToProject: async (p) => p,
        extractAudioEmbeddedImage: async () => null, addPathsToMediaLibrary: noop,
        setImporting: noop, setUnpacking: noop, setActiveDropZone: noop,
        setImportNotice: (value) => { notice = typeof value === 'function' ? value(notice) : value; }, showErrorDialog: assert.fail,
      });
    });
    try {
      app.render(); app.flush?.();
      store.setProjectType('pack'); app.render();
      await imports.handlePodcastEditorImport([1, 2, 3].map(n => ({ id: String(n), title: `E${n}`, audioUrl: `https://example.com/${n}` })), { title: 'P' }, {});
      app.render();
      assert.ok(notice?.action, 'avis avec Réessayer');
      assert.ok(listen, 'écouteur branché');
      await listen({ payload: { type: 'drop', paths: [dropped.startsWith('image') ? 'C:/photo.jpg' : 'C:/son.mp3'], position: { x: 1, y: 1 } } });
      assert.ok(notice?.action, 'l’avis avec Réessayer est encore là');
    } finally { app.unmount(); delete globalThis.document; await disk.dispose(); }
  });
}
