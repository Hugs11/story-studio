import test from 'node:test';
import assert from 'node:assert/strict';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import './tauriDiskHarness.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

const { setI18n } = await import('react-i18next');
const i18n = createTestI18n();
setI18n(i18n);
const { MediaSlotEditor } = await import('../src/components/AdvancedWorkspace/MediaSlotEditor.jsx');
const { AudioField } = await import('../src/components/editors/AudioField.jsx');
const { ImageField } = await import('../src/components/editors/ImageField.jsx');
const { MediaTransferProvider } = await import('../src/store/MediaTransferContext.js');
const { ProjectContext } = await import('../src/store/ProjectContext.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useMediaTransferHandlers } = await import('../src/hooks/useMediaTransferHandlers.js');
const { audioClipboard, imageClipboard } = await import('../src/store/fieldClipboard.js');
const noop = () => {};

function renderElements(component) {
  openNotebook();
  try {
    component.render();
    return closeNotebook();
  } catch (error) {
    closeNotebook();
    throw error;
  }
}

async function contextAction(field, label) {
  const elements = renderElements(field);
  elements.find(element => element.props.onContextMenu).props.onContextMenu({
    preventDefault: noop, stopPropagation: noop, clientX: 0, clientY: 0,
  });
  const menu = renderElements(field).find(element => element.props.actions);
  const action = menu.props.actions.find(action => action.label === i18n.t(label));
  assert.ok(action, label);
  await action.fn();
  // AudioField lance le collage asynchrone depuis une action synchrone.
  await new Promise(resolve => setImmediate(resolve));
}

function mounted() {
  let store; let transfers;
  const app = runner(() => {
    store = useProjectStore();
    transfers = useMediaTransferHandlers({ store, copyImportedFilesEnabled: false,
      workspaceDirRef: { current: null }, savePathRef: { current: null },
    });
  });
  app.render();
  const provider = runner(() => MediaTransferProvider({ notifyCutPaste: transfers.notifyCutPaste }));
  const context = provider.render();
  context.type._currentValue = context.props.value;
  return { read() {
    app.render();
    ProjectContext._currentValue = { ...ProjectContext._currentValue, mediaStorage: { storage: store.project.storage } };
    return store;
  } };
}

for (const [field, Field, clipboard, path] of [
  ['audio', AudioField, audioClipboard, '/sons/partage.mp3'],
  ['image', ImageField, imageClipboard, '/images/partage.png'],
]) {
  test(`recoller ${field} dans son champ source avancé ne déclenche aucun retrait`, async () => {
    mounted();
    const assigned = []; const removed = [];
    const editor = runner(() => MediaSlotEditor({
      stage: { uuid: 'a', [field]: { assetRef: 'asset' } }, field, projectEpoch: 7,
      usage: new Map([['asset', { path }]]),
      onAssignMedia: async (...args) => assigned.push(args), onGesture: gesture => removed.push(gesture),
    }));
    const props = renderElements(editor).find(element => element.type === Field).props;
    const component = runner(() => Field(props));
    await contextAction(component, 'tree:media.clipboard.cut');
    await contextAction(component, 'tree:media.clipboard.move');
    assert.deepEqual(assigned, [['a', field, path]]);
    assert.deepEqual(removed, []);
    assert.equal(clipboard.getEntry(), null);
  });
}
