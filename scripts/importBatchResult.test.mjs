import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useMediaImport } = await import('../src/hooks/useMediaImport.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { buildProjectIndex } = await import('../src/store/projectModel.js');
const noop = () => {};

test('YouTube : le blocage compte une vidéo en échec et laisse les deux dernières non tentées', async () => {
  const reason = { code: 'blocked', params: {} };
  const downloads = [];
  const disk = await createDiskHarness({ commands: {
    download_youtube_audio: async ({ videoUrl }) => {
      downloads.push(videoUrl);
      if (videoUrl.endsWith('/8')) throw reason;
      return '/media/episode.mp3';
    },
  } });
  const notices = [];
  const workspaceDirRef = { current: disk.workspace };
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: String(i + 1), title: `Vidéo ${i + 1}`, audioUrl: `https://example.com/${i + 1}`,
  }));
  let store;
  let imports;
  const app = runner(() => {
    store = useProjectStore();
    imports = useMediaImport({
      store,
      projectIndex: buildProjectIndex(store.project),
      workspaceDirRef,
      runFunnelLanding: async (type, land) => {
        store.setProjectType(type);
        app.render();
        await land(disk.workspace);
      },
      copyGeneratedMediaToProject: async (path) => path,
      extractAudioEmbeddedImage: async () => null,
      addPathsToMediaLibrary: noop,
      setImportNotice: notice => notices.push(notice),
      showErrorDialog: assert.fail,
    });
  });
  try {
    app.render();
    await imports.handleYoutubeFunnelImport(items, {});
    assert.deepEqual(downloads, items.slice(0, 8).map(item => item.audioUrl));
    store.resetProject();
    store.setProjectType('pack');
    app.render();
    downloads.length = 0;

    const result = await imports.handleYoutubeEditorImport(items, {});
    assert.deepEqual(downloads, items.slice(0, 8).map(item => item.audioUrl));
    const { total, imported, failed, notAttempted } = result;
    assert.deepEqual({ total, imported, failed, notAttempted }, { total: 10, imported: 7, failed: 1, notAttempted: 2 });
    assert.deepEqual(result.items, items.map(({ title }, index) => index < 7
      ? { title, outcome: 'imported' }
      : index === 7 ? { title, outcome: 'failed', reason } : { title, outcome: 'notAttempted' }));
    assert.deepEqual(result.importedEpisodeIds, items.slice(0, 7).map(item => item.id));

    assert.equal(notices.length, 2);
    assert.deepEqual(notices[0], notices[1]);
    assert.equal(notices[0].severity, 'warning');
    assert.deepEqual(notices[0].title, { key: 'import:youtube.batch.imported', params: { count: 7, total: 10 } });
    assert.deepEqual(notices[0].stopDetail, { key: 'import:youtube.blocked.skipped', params: { count: 2 } });
  } finally {
    app.unmount();
    await disk.dispose();
  }
});

test('Simplifié : aucun téléchargement après avoir rempli le seul emplacement audio', async () => {
  const downloads = [];
  const copies = [];
  const disk = await createDiskHarness({ commands: {
    download_youtube_audio: async ({ videoUrl }) => {
      downloads.push(videoUrl);
      return '/media/story.mp3';
    },
  } });
  const notices = [];
  const workspaceDirRef = { current: disk.workspace };
  const items = ['A', 'B', 'C'].map(title => ({ id: title, title, audioUrl: `https://example.com/${title}` }));
  let store;
  let imports;
  const app = runner(() => {
    store = useProjectStore();
    imports = useMediaImport({
      store, workspaceDirRef,
      projectIndex: buildProjectIndex(store.project),
      copyGeneratedMediaToProject: async (path) => { copies.push(path); return path; },
      extractAudioEmbeddedImage: async () => null,
      addPathsToMediaLibrary: assert.fail,
      setImportNotice: notice => notices.push(notice),
      showErrorDialog: assert.fail,
    });
  });
  try {
    app.render();
    store.setProjectType('simple');
    app.render();
    const result = await imports.handleYoutubeEditorImport(items, {});
    assert.deepEqual(result.items.map(item => item.outcome), ['imported', 'notAttempted', 'notAttempted']);
    assert.equal(result.failed, 0);
    assert.deepEqual(downloads, [items[0].audioUrl]);
    assert.deepEqual(copies, ['/media/story.mp3']);
    assert.deepEqual(notices[0].stopDetail, { key: 'home:project.audio.alreadySet', params: {} });

    app.render();
    await assert.rejects(imports.handleYoutubeEditorImport(items, {}), {
      presentationRef: { key: 'home:project.audio.alreadySet', params: {} },
    });
    assert.equal(downloads.length, 1, 'l’emplacement déjà occupé refuse le lot sans E/S réseau');
    assert.equal(copies.length, 1);
    assert.equal(notices.length, 1);
  } finally {
    app.unmount();
    await disk.dispose();
  }
});
