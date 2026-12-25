import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import i18next from 'i18next';
import { createTestI18n } from './i18nTestSetup.mjs';

const i18nextUrl = import.meta.resolve('i18next');
const reactI18nextUrl = import.meta.resolve('react-i18next');
registerHooks({
  resolve(specifier, context, next) {
    const doubles = {
      'react-i18next': `export * from '${reactI18nextUrl}'; import i18next from '${i18nextUrl}'; export const useTranslation = () => ({t: i18next.t.bind(i18next)});`,
      '@tauri-apps/plugin-opener': 'export const openPath = p => globalThis.__rqOpen(p);',
      '@tauri-apps/plugin-fs': 'export const exists = p => globalThis.__rqExists(p);',
    };
    if (doubles[specifier]) return { url: `data:text/javascript,${encodeURIComponent(doubles[specifier])}`, shortCircuit: true };
    if (specifier.endsWith('/utils/logger')) return { url: 'data:text/javascript,export const logger = {warn() {}};', shortCircuit: true };
    return next(specifier, context);
  },
});
const { RenderQueuePanel } = await import('../src/components/RenderQueuePanel/RenderQueuePanel.jsx');
const engine = createTestI18n();
await i18next.init({ ...engine.options, resources: engine.options.resources });

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children)];
}

for (const scenario of ['missing', 'other', 'unverifiable', 'success']) {
  test(`open folder: ${scenario}, named refusal persists until next gesture`, async (t) => {
    const previousDocument = globalThis.document;
    globalThis.document = new EventTarget();
    const folder = 'C:\\Sorties\\Voix';
    const opened = [];
    const checked = [];
    globalThis.__rqOpen = async path => {
      opened.push(path);
      if (scenario !== 'success') throw new Error('RAW_NATIVE_ERROR');
    };
    globalThis.__rqExists = async path => {
      checked.push(path);
      if (scenario === 'unverifiable') throw new Error('RAW_FS_ERROR');
      return scenario !== 'missing';
    };
    const job = { id: 'done', status: 'done', outputFolder: 'C:\\Previous', resultPath: `${folder}\\pack.zip`, logs: [], createdAt: 1 };
    const panel = runner(() => RenderQueuePanel({ jobs: [job] }));
    const cardElement = elements(panel.render()).find(el => el.props.job === job);
    const card = runner(() => cardElement.type({ ...cardElement.props, expanded: true }));
    t.after(() => {
      card.unmount();
      panel.unmount();
      globalThis.document = previousDocument;
      delete globalThis.__rqOpen;
      delete globalThis.__rqExists;
    });
    const render = () => { const tree = card.render(); card.flush(); return elements(tree); };
    const openButton = els => els.find(el => el.props.children === i18next.t('production:queue.folder.open'));
    const refusal = els => els.find(el => el.props.className === 'rq-folder-error');
    await openButton(render()).props.onClick();
    assert.deepEqual(opened, [folder], 'opens the result folder, not the original destination');
    let view = render();
    assert.ok(openButton(view), 'button keeps its label');
    if (scenario === 'success') {
      assert.equal(refusal(view), undefined);
      assert.deepEqual(checked, [], 'no disk check on success');
      return;
    }
    assert.deepEqual(checked, [folder]);
    const key = scenario === 'missing' ? 'production:queue.folder.missing' : 'production:queue.folder.failed';
    assert.equal(refusal(view).props.children, i18next.t(key, { folder }));
    assert.ok(refusal(view).props.children.includes(folder));
    assert.ok(!refusal(view).props.children.includes('RAW_'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.timers.tick(10_000);
    assert.ok(refusal(render()), 'no timed dismissal');
    for (const gesture of ['click', 'keydown']) {
      document.dispatchEvent(new Event(gesture));
      assert.equal(refusal(render()), undefined, `${gesture} dismisses the refusal`);
      await openButton(render()).props.onClick();
      view = render();
      assert.ok(refusal(view), 'a subsequent failure is shown again');
    }
  });
}

test('la carte ouverte reste celle qui vient de finir, ou celle que l’on relit', (t) => {
  const { window: previousWindow, document: previousDocument } = globalThis;
  globalThis.window = new EventTarget();
  globalThis.document = { body: { classList: { remove() {} } } };
  let jobs = [{ id: 'a', status: 'running', outputFolder: 'C:\\Sorties', logs: [], createdAt: 1 }];
  const panel = runner(() => RenderQueuePanel({ jobs }));
  t.after(() => { panel.unmount(); Object.assign(globalThis, { window: previousWindow, document: previousDocument }); });
  const open = (next) => {
    jobs = next;
    let tree;
    for (let pass = 0; pass < 3; pass += 1) { tree = panel.render(); panel.flush(); }
    return elements(tree).filter(el => el.props.expanded).map(el => el.props.job.id);
  };
  const [a] = jobs;
  const b = { ...a, id: 'b', status: 'pending', createdAt: 2 };
  assert.deepEqual(open([a]), ['a']);
  assert.deepEqual(open([a, b]), ['a']);
  assert.deepEqual(open([a, { ...b, status: 'canceled' }]), ['a']);
  const done = { ...a, status: 'done', resultPath: 'C:\\Sorties\\a.zip' };
  assert.deepEqual(open([done, { ...b, status: 'canceled' }]), ['a'], 'le résultat de A ne cède pas la place à B annulée');
  assert.deepEqual(open([done, { ...b, status: 'running' }]), ['b'], 'la tâche qui démarre s’ouvre');
  elements(panel.render()).find(el => el.props.job?.id === 'a').props.onToggle();
  assert.deepEqual(open([done, { ...b, status: 'done' }]), ['a'], 'la carte rouverte à la main reste ouverte');
});
