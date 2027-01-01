import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useSessionMediaTriage } = await import('../src/hooks/useSessionMediaTriage.js');

test('catalogue exposes the pending media choice without opening preferences', async t => {
  const app = runner(() => useSessionMediaTriage({
    store: { mediaTags: {}, setMediaTags() {} },
    mediaLibraryPathsRef: { current: ['/session/unused.mp3'] }, setMediaLibraryPaths() {},
  }));
  t.after(() => app.unmount());
  const pending = app.render().triageSessionMedia({
    project: { projectType: 'pack', rootEntries: [] }, sessionDir: '/session',
  });
  const { triageRequest } = app.render();
  assert.equal(triageRequest.items.length, 1);

  // Evaluate the outlet passed to CatalogueScreen without booting the desktop shell.
  const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const expression = source.split('preferencesSurface={')[1].split('} onPreferences=')[0];
  const { code } = transformSync('outlet.jsx', 'const surface = ' + expression, {
    jsx: { runtime: 'classic', pragma: 'element' },
  });
  const render = new Function('modals', 'triageRequest', 'SessionMediaTriageModal', 'element', code + '\nreturn surface;');
  const modal = render({ isOpen: () => false }, triageRequest, 'triage', (type, props) => ({ type, props }));
  assert.equal(modal?.type, 'triage');
  assert.deepEqual(modal.props.items, triageRequest.items);
  modal.props.onResolve({ keptPaths: [] });
  assert.deepEqual((await pending).droppedPaths, ['/session/unused.mp3']);
});
