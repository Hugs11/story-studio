import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { useImportSession } = await import('../src/hooks/useImportSession.js');
const { buildProjectIndex } = await import('../src/store/projectModel.js');

export async function folderImport(t, commands, type = 'pack') {
  const disk = await createDiskHarness({ commands });
  t.after(() => disk.dispose());
  const errors = [], notices = [];
  let store, session;
  const app = runner(() => {
    store = useProjectStore();
    session = useImportSession({
      store, projectIndex: buildProjectIndex(store.project),
      workspaceDirRef: { current: disk.workspace },
      maybeCopyToProject: async path => path,
      copyGeneratedMediaToProject: async () => disk.dir('kept.zip'),
      extractAudioEmbeddedImage: async () => null,
      getImportDisplayName: String, isImportedPackPath: path => path.endsWith('.zip'),
      setImporting: () => {}, setImportNotice: notice => notices.push(notice),
      showErrorDialog: error => errors.push(error),
    });
  });
  app.render();
  store.setProjectType(type);
  app.render();
  return { disk, errors, notices, store, get session() { app.render(); return session; } };
}
