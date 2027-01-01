import test from 'node:test';
import assert from 'node:assert/strict';
import { boundary, closing, environment, settle } from './windowCloseHarness.mjs';
import { BATCH_RESULT, createBatchDraft } from '../src/pictograms/batchDraft.js';

const { PictogramBatchDialog } = await import('../src/components/Pictograms/PictogramBatchDialog.jsx');
const { PictogramLibrary } = await import('../src/components/Pictograms/PictogramLibrary.jsx');
const CLOSED = ['save', 'cleanup', 'destroy'];

const suggested = (...keys) => ({ reliableKey: keys[0], candidates: keys.map(key => ({ key, reliable: true })) });
const ITEMS = [
  { id: 'fox', name: 'Fox', target: { nodeType: 'story' }, suggestions: suggested('1f98a', '1f408') },
  { id: 'owl', name: 'Owl', target: { nodeType: 'story' }, suggestions: suggested('1f98a') },
  { id: 'moon', name: 'Moon', target: { nodeType: 'story' }, observed: '/moon.png', suggestions: suggested('1f319') },
];

async function batch(t, props = {}) {
  const dom = environment(t);
  boundary.prepare = async () => createBatchDraft(ITEMS);
  const f = closing(() => PictogramBatchDialog({
    request: { work: {}, targets: ITEMS, ignored: {} }, onClose: applied => { f.calls.push(`closed:${applied}`); f.hook.unmount(); }, ...props,
  }));
  f.render();
  await settle();
  f.render();
  const box = id => f.render().find(node => node.props?.id === `pictogram-batch-check-${id}`).props;
  const button = label => f.render().find(node => typeof node.props?.onClick === 'function' && node.props.children === label)?.props;
  return {
    ...f, dom, box, button,
    tick: (id, checked) => { box(id).onChange({ target: { checked } }); f.render(); },
    choose: (id, key) => {
      const row = f.render().find(node => node.props?.['data-pictogram-row'] === id);
      const open = [row.props.children].flat(Infinity).find(node => node?.props?.children?.props?.onClick);
      open.props.children.props.onClick();
      const library = f.render().find(node => node.type === PictogramLibrary).props;
      library.onConfirm(key);
      library.onClose();
      f.render();
    },
    apply: async () => { await f.render().find(node => node.props?.['aria-describedby'] === 'pictogram-batch-summary').props.onClick(); f.render(); },
  };
}

async function staysThenCloses(f) {
  const before = f.calls.length;
  const first = f.close();
  await settle();
  assert.equal(f.calls.length, before);
  assert.match(f.question().title, /choix/);
  f.question().onContinue();
  await first;
  assert.equal(f.calls.length, before);
  const again = f.close();
  f.question().onDiscard();
  await again;
  assert.deepEqual(f.calls.slice(before), CLOSED);
}

test('closing the app asks before losing a changed tick', async t => {
  const f = await batch(t);
  f.tick('fox', false);
  await staysThenCloses(f);
  assert.equal(f.box('fox').checked, false);
});

test('the suggestions ticked at opening close without a question', async t => {
  const f = await batch(t);
  assert.equal(f.box('fox').checked, true);
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
});

test('a choice put back as it was does not count', async t => {
  const f = await batch(t);
  f.tick('fox', false);
  f.tick('fox', true);
  f.choose('owl', '1f989');
  f.choose('owl', '1f98a');
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
});

for (const [name, change] of [
  ['another drawing', f => f.choose('owl', '1f989')],
  ['varied suggestions', f => f.button('Diversifier les propositions').onClick()],
  ['grouped replacements', f => f.render().find(node => node.props?.children === 'Remplacer aussi l’image existante'
    || /^Remplacer aussi/.test(node.props?.children)).props.onClick()],
]) {
  test(`closing the app asks before losing ${name}`, async t => {
    const f = await batch(t);
    change(f);
    f.render();
    await staysThenCloses(f);
  });
}

test('the review of an import compares with the choices it restored', async t => {
  const texts = { original: () => '', selectAll: () => '', left: () => '', skipped: '', column: '', confirm: '', facts: [] };
  const restore = draft => ({ ...draft, rows: draft.rows.map(row => ({ ...row, checked: false })) });
  const f = await batch(t, { review: { restore, confirm() {}, texts } });
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
  f.tick('fox', true);
  await staysThenCloses(f);
});

test('after a partial application, only the failed rows still ticked count', async t => {
  boundary.apply = async () => ({
    applied: 1, results: new Map([['fox', { status: BATCH_RESULT.APPLIED, path: '/fox.png' }], ['owl', { status: BATCH_RESULT.FAILED }]]),
  });
  const f = await batch(t);
  await f.apply();
  const first = f.close();
  await settle();
  assert.ok(f.question());
  f.question().onContinue();
  await first;
  f.tick('owl', false);
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
});

test('an application finishing during the question stops the closing, then leaves no signal', async t => {
  let finish;
  boundary.apply = () => new Promise(resolve => { finish = resolve; });
  const f = await batch(t);
  f.tick('owl', false);
  const applying = f.apply();
  const first = f.close();
  assert.ok(f.question());
  finish({ applied: 1, results: new Map([['fox', { status: BATCH_RESULT.APPLIED, path: '/fox.png' }]]) });
  await first;
  assert.deepEqual(f.calls, ['closed:1']);
  await applying.catch(() => {});
});

test('an application that never answers does not prevent closing', async t => {
  boundary.apply = () => new Promise(() => {});
  const f = await batch(t);
  f.tick('owl', false);
  void f.apply();
  const first = f.close();
  f.question().onDiscard();
  await first;
  assert.deepEqual(f.calls, CLOSED);
});

test('the window does not take the focus back from the question', async t => {
  const f = await batch(t);
  const panel = f.dom.element();
  f.render().find(node => node.props?.role === 'dialog').props.ref.current = panel;
  f.tick('fox', false);
  assert.equal(document.activeElement, panel);
  const first = f.close();
  f.hook.render();
  const answer = f.dom.element();
  answer.focus();
  f.hook.flush();
  f.render();
  assert.equal(document.activeElement, answer);
  f.question().onContinue();
  await first;
  f.render();
  assert.equal(document.activeElement, panel);
});
