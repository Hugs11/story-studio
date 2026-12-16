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
const { AudioField } = await import('../src/components/editors/AudioField.jsx');
const noop = () => {};

test('menu du champ : Restaurer seulement si un original existe, réponse périmée ignorée', async () => {
  const previous = window.__TAURI_INTERNALS__.invoke;
  const events = new EventTarget();
  window.addEventListener = events.addEventListener.bind(events);
  window.removeEventListener = events.removeEventListener.bind(events);
  const requests = [];
  window.__TAURI_INTERNALS__.invoke = (command, args) => {
    if (command === 'audio_original_available') {
      return new Promise(resolve => requests.push({ ...args, resolve }));
    }
    return Promise.resolve([]);
  };
  let file = '/sons/edited.flac';
  const component = runner(() => AudioField({ file, onPick: noop }));
  const render = () => {
    openNotebook();
    component.render();
    const elements = closeNotebook();
    component.flush();
    return elements;
  };
  const hasRestore = () => render().find(element => element.props.actions)?.props.actions
    .some(action => action.label === i18n.t('tree:audio.restore.action')) ?? false;
  try {
    render().find(element => element.props.onContextMenu).props.onContextMenu({
      preventDefault: noop, stopPropagation: noop, clientX: 0, clientY: 0,
    });
    assert.equal(hasRestore(), false);
    assert.equal(requests[0].inputPath, file);
    requests[0].resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hasRestore(), true, 'son retouché');
    file = '/sons/imported.flac';
    render();
    assert.equal(hasRestore(), false);
    requests[1].resolve(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hasRestore(), false, 'son jamais retouché');
    file = '/sons/late.flac';
    render();
    render().find(element => element.props.actions).props.onClose();
    render();
    requests[2].resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(hasRestore(), false, 'menu fermé avant la réponse');
  } finally {
    component.unmount();
    window.__TAURI_INTERNALS__.invoke = previous;
  }
});
