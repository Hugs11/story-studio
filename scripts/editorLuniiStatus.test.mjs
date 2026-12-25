import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import i18next from 'i18next';
import { createTestI18n } from './i18nTestSetup.mjs';
registerHooks({ resolve(specifier, context, next) { return next(specifier.endsWith('/panelResize') ? specifier + '.js' : specifier, context); }, load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });

const { LuniiStatusPill } = await import('../src/components/Catalogue/lunii/LuniiStatusPill.jsx');
const { useLuniiDevices } = await import('../src/hooks/useLuniiDevices.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

function pill(state, props = {}) {
  const hook = runner(() => LuniiStatusPill({ lunii: state, ...props }));
  try { return hook.render()?.props.children; } finally { hook.unmount(); }
}

test('shared pill renders each state in FR/EN/IT and opens the selected device panel', async () => {
  const engine = i18next;
  await engine.init({ ...createTestI18n().options, initAsync: false });
  const calls = [];
  const device = { id: 'd', name: 'Salon', state: 'ready' };
  const lunii = { luniiDevices: [device], activeLuniiId: 'd', luniiPanelCollapsed: true,
    store: { selectDevice: id => calls.push(['select', id]), collapse: value => calls.push(['collapse', value]), inspect: (...args) => calls.push(['inspect', ...args]) } };
  const props = { hideAbsent: true, onOpenCatalogue: () => calls.push(['catalogue']) };
  for (const language of ['fr', 'en', 'it']) {
    await engine.changeLanguage(language);
    assert.equal(pill({ ...lunii, luniiDevices: [] }, props), undefined);
    for (const state of ['disconnected', 'ejected']) assert.equal(pill({ ...lunii, luniiDevices: [{ ...device, state }] }, props), undefined);
    const ready = pill(lunii, props);
    assert.match(ready.props['aria-label'], /Salon/);
    assert.match(ready.props.className, /--ready/);
    assert.equal(ready.props['aria-controls'], undefined);
    ready.props.onClick();
    assert.deepEqual(calls.splice(0), [['select', 'd'], ['collapse', false], ['catalogue']]);
    const check = pill({ ...lunii, luniiDevices: [{ ...device, state: 'damaged' }] }, props);
    assert.match(check.props.className, /--check/);
    const text = pill({ ...lunii, luniiDevices: [{ ...device, state: 'damaged' }] }).props.children[2];
    assert.equal(text.props.children[0].props.className, 'lunii-status-name');
    assert.equal(text.props.children[0].props.children, 'Salon');
    assert.equal(text.props.children[1].props.className, 'lunii-status-state');
    assert.equal(text.props.children[1].props.children, engine.t('catalogue:lunii.status.checkSuffix', { state: engine.t('catalogue:lunii.status.checkState') }));
    assert.match(check.props['aria-label'], new RegExp(engine.t('catalogue:lunii.status.editorHint', { name: 'Salon', state: engine.t('catalogue:lunii.status.checkState') })));
    check.props.onClick();
    assert.deepEqual(calls.splice(0), [['select', 'd'], ['collapse', false], ['catalogue']]);
    const mount = pill({ ...lunii, luniiDevices: [{ ...device, state: 'detected' }] }, props);
    assert.match(mount.props['aria-label'], new RegExp(engine.t('catalogue:lunii.status.mount')));
    mount.props.onClick();
    assert.deepEqual(calls.splice(0), [['select', 'd'], ['inspect', 'd', true]]);
    const opening = pill({ ...lunii, luniiDevices: [{ ...device, state: 'opening', mounting: true }] }, props);
    assert.match(opening.props.className, /--opening/);
    assert.equal(opening.props.disabled, true);
    assert.equal(opening.props['aria-busy'], true);
    assert.match(opening.props['aria-label'], new RegExp(engine.t('catalogue:lunii.status.mounting')));
    const many = pill({ ...lunii, luniiDevices: [device, { ...device, id: 'b' }] }, props);
    assert.match(many.props['aria-label'], /2 Lunii/);
  }
  const catalogue = pill(lunii);
  assert.equal(catalogue.props['aria-controls'], 'lunii-tabpanel');
  catalogue.props.onClick();
  assert.deepEqual(calls.splice(0), [['select', 'd'], ['collapse', false]]);
});

test('both tooltips keep the entire long name, with the editor click action', () => {
  const name = 'La Lunii de Joséphine-Alexandrine';
  for (const onOpenCatalogue of [undefined, () => {}]) {
    const hook = runner(() => LuniiStatusPill({ lunii: { luniiDevices: [{ id: 'd', state: 'damaged', name }] }, onOpenCatalogue }));
    try {
      const tooltip = hook.render();
      assert.ok(tooltip.props.text.includes(name));
      assert.ok(tooltip.props.children.props['aria-label'].includes(name));
      assert.ok(tooltip.props.text.includes(i18next.t(onOpenCatalogue ? 'catalogue:lunii.status.editorHint' : 'catalogue:lunii.status.hintCheck', { name, state: i18next.t('catalogue:lunii.status.checkState') })));
    } finally { hook.unmount(); }
  }
});

test('editor starts the session once, detects and mounts passively; Catalogue later synchronizes', async () => {
  const savedInterval = globalThis.setInterval;
  let polls = 0;
  globalThis.setInterval = () => { polls++; return 1; };
  let inventory = [{ id: 'd', state: 'ready' }];
  const calls = [];
  let watches = 0;
  const api = {
    list: async () => inventory,
    onDevicesChanged: async () => { watches++; return () => {}; },
    inspect: async (id, options) => { calls.push(['inspect', options]); return { id, state: 'ready' }; },
    open: async (id, options) => { calls.push(['open', options]); return { id, state: 'ready' }; },
  };
  const editor = runner(() => useLuniiDevices(api, { catalogue: false }));
  const other = runner(() => useLuniiDevices(api, { catalogue: false }));
  const catalogue = runner(() => useLuniiDevices(api));
  try {
    const first = editor.render(); editor.flush(); editor.replayEffects(); await tick();
    assert.deepEqual(calls.splice(0), [['inspect', { readOnly: true }]]);
    const second = other.render(); other.flush(); await tick();
    assert.equal(first.store, second.store);
    assert.equal(watches, 1); assert.equal(polls, 1);
    inventory = [{ id: 'd', state: 'detected' }]; first.store.reconcile(inventory);
    await first.store.inspect('d', true);
    assert.deepEqual(calls.splice(0), [['open', { readOnly: true }]]);
    inventory = [{ id: 'd', state: 'ready' }];
    const cat = catalogue.render(); catalogue.flush(); await tick();
    assert.equal(first.store, cat.store);
    assert.deepEqual(calls.splice(0), [['inspect', { readOnly: false }]]);
    assert.equal(watches, 1); assert.equal(polls, 1);
    catalogue.unmount();
    inventory = [{ id: 'new', state: 'ready' }]; await first.store.poll(); await tick();
    assert.deepEqual(calls.splice(0), [['inspect', { readOnly: true }]]);
    // Remove the departure announcement's timeout before ending the test.
    first.store.reconcile([{ id: 'd', state: 'detected' }, ...inventory]);
  } finally { editor.unmount(); other.unmount(); catalogue.unmount(); globalThis.setInterval = savedInterval; }
});

test('editor mount refusal uses the common warning and keeps the Catalogue error', async () => {
  const { EditorLuniiStatus } = await import('../src/components/layout/EditorLuniiStatus.jsx');
  const { NotificationToast } = await import('../src/components/common/NotificationToast.jsx');
  const { luniiDeviceApi } = await import('../src/store/catalogue/luniiDeviceApi.js');
  const { presentCatalogueError } = await import('../src/store/catalogue/catalogueApi.js');
  const original = { ...luniiDeviceApi };
  const savedInterval = globalThis.setInterval;
  globalThis.setInterval = () => 1;
  let rejectMount;
  let attempts = 0;
  const error = { code: 'STORYTELLER_WRITE_FAILED', params: {} };
  Object.assign(luniiDeviceApi, {
    list: async () => [{ id: 'refused', state: 'detected' }],
    onDevicesChanged: async () => () => {},
    onCatalogueChanged: async () => () => {},
    open: (id, options) => {
      assert.equal(id, 'refused'); assert.deepEqual(options, { readOnly: true }); attempts++;
      return new Promise((resolve, reject) => { rejectMount = reject; });
    },
  });
  const editor = runner(() => EditorLuniiStatus({}));
  try {
    editor.render(); editor.flush(); await tick();
    let [status, notice] = editor.render().props.children;
    const pending = status.props.onMount('refused');
    [status, notice] = editor.render().props.children;
    assert.equal(status.props.lunii.luniiDevices[0].state, 'opening');
    assert.equal(pill(status.props.lunii).props.disabled, true);
    await status.props.lunii.store.poll();
    [status, notice] = editor.render().props.children;
    assert.equal(status.props.lunii.luniiDevices[0].state, 'opening');
    assert.equal(attempts, 1);
    rejectMount(error); await pending;
    [status, notice] = editor.render().props.children;
    assert.equal(status.props.lunii.luniiDevices[0].state, 'detected');
    assert.equal(status.props.lunii.error, error);
    assert.equal(notice.type, NotificationToast);
    assert.equal(notice.props.visible, true);
    assert.equal(notice.props.severity, 'warning');
    assert.equal(notice.props.longDetail, true);
    assert.equal(notice.props.title, presentCatalogueError(error).message);
    notice.props.onClose();
    assert.equal(editor.render().props.children[1].props.visible, false);
    // Retry clears the previous warning while the mount runs.
    const retry = editor.render().props.children[0].props.onMount('refused');
    assert.equal(editor.render().props.children[1].props.visible, false);
    rejectMount(error); await retry;
    assert.equal(editor.render().props.children[1].props.visible, true);
  } finally { editor.unmount(); Object.assign(luniiDeviceApi, original); globalThis.setInterval = savedInterval; }
});

function tooltip(lunii, props = {}) {
  const hook = runner(() => LuniiStatusPill({ lunii, ...props }));
  try { return hook.render(); } finally { hook.unmount(); }
}

test('absent catalogue pill opens and closes connection help in each public language', async () => {
  const { ContentDialog } = await import('../src/components/common/ContentDialog.jsx');
  for (const language of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(language);
    const app = runner(() => LuniiStatusPill({ lunii: { luniiDevices: [] } }));
    const button = app.render().props.children;
    assert.equal(button.props.disabled, false);
    assert.equal(button.props['aria-haspopup'], 'dialog');
    assert.equal(button.props['aria-expanded'], undefined);
    button.props.onClick();
    const dialog = app.render().props.children[1];
    assert.equal(dialog.type, ContentDialog);
    assert.equal(dialog.props.label, i18next.t('catalogue:lunii.connectionTitle'));
    const [, message, footer] = dialog.props.children;
    assert.equal(message.props.children, i18next.t('catalogue:lunii.connectionHelp'));
    assert.match(message.props.children, /USB[\s\S]*Story Studio/);
    footer.props.children.props.onClick();
    assert.equal(app.render().props.children.props['aria-haspopup'], 'dialog');
    app.unmount();
  }
});

test('connection help disappears on detection and stays closed after unplugging', () => {
  const lunii = { luniiDevices: [] };
  const app = runner(() => LuniiStatusPill({ lunii }));
  const paint = () => { const result = app.render(); app.flush(); return result; };
  paint().props.children.props.onClick();
  assert.ok(paint().props.children[1]);
  lunii.luniiDevices = [{ id: 'a', state: 'detected' }];
  assert.match(paint().props.children.props.className, /--mount/);
  lunii.luniiDevices = [];
  assert.equal(paint().props.children.props['aria-haspopup'], 'dialog');
  app.unmount();
});

test('editor content by state keeps only the useful label in all public languages', async () => {
  const name = 'La Lunii de Joséphine-Alexandrine';
  const dev = { id: 'a', name, state: 'ready' };
  for (const language of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(language);
    for (const [state, key] of [['ready', null], ['damaged', 'editorCheck'], ['detected', 'mount'], ['opening', 'mounting']]) {
      const lunii = { luniiDevices: [{ ...dev, state, mounting: true }] };
      const result = tooltip(lunii, { editor: true, onOpenCatalogue() {} });
      const button = result.props.children;
      const [text, suffix] = button.props.children[2].props.children;
      assert.equal(text.props.children, key ? i18next.t('catalogue:lunii.status.' + key) : name);
      assert.equal(text.props.className, state === 'ready' ? 'lunii-status-name' : 'lunii-status-state');
      assert.equal(suffix, null);
      assert.match(button.props.className, /editor-lunii-status/);
      assert.ok(result.props.text.includes(name));
      assert.ok(button.props['aria-label'].includes(name));
    }
    for (const editor of [false, true]) {
      const many = pill({ luniiDevices: [dev, { ...dev, id: 'b' }] }, { editor });
      const text = many.props.children[2].props.children[0];
      assert.equal(text.props.children, i18next.t('catalogue:lunii.status.many', { number: 2 }));
      assert.equal(text.props.className, 'lunii-status-state');
    }
  }
});

test('Catalogue tooltip has no invented or duplicated device name when absent, opening or mounting', async () => {
  for (const language of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(language);
    const absent = tooltip({ luniiDevices: [] });
    assert.equal(absent.props.text, i18next.t('catalogue:lunii.connectionTitle'));
    for (const state of ['disconnected', 'ejected']) {
      const retained = tooltip({ luniiDevices: [{ id: 'a', state }] });
      assert.equal(retained.props.text, i18next.t('catalogue:lunii.status.hintNone'));
      assert.equal(retained.props.children.props['aria-controls'], 'lunii-tabpanel');
    }
    for (const state of ['detected', 'opening']) {
      const result = tooltip({ luniiDevices: [{ id: 'a', name: 'Salon', state }] });
      assert.equal(result.props.text, 'Salon');
      assert.equal(result.props.children.props['aria-label'].split('Salon').length - 1, 1);
    }
    const suffix = i18next.t('catalogue:lunii.status.checkSuffix', { state: 'state' });
    assert.equal(suffix, suffix.trim());
  }
});
