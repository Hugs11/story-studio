import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { boundary, closing, environment, mount, nodes, settle } from './windowCloseHarness.mjs';
import { fieldId } from '../src/store/catalogue/cardModel.js';
import { editFieldValue } from '../src/store/catalogue/ficheEditing.js';

const { FicheEditPanel, FicheEditSurface } = await import('../src/components/Catalogue/fiche/FicheEditPanel.jsx');
const { FieldEditor } = await import('../src/components/Catalogue/fiche/FieldEditor.jsx');
const { SelectionMetadataControls } = await import('../src/components/Catalogue/selection/SelectionControls.jsx');
const { useCatalogueSelectionActions } = await import('../src/hooks/useCatalogueSelectionActions.js');
const detail = JSON.parse(readFileSync(new URL('./fixtures/catalogue/card-detail.json', import.meta.url), 'utf8'));
const CLOSED = ['save', 'cleanup', 'destroy'];
const TITLE = fieldId({ field: 'title' });

async function flush() { for (let turn = 0; turn < 5; turn++) await settle(); }

async function fiche(t, onBeforeAbandon = { current: null }) {
  environment(t);
  const card = structuredClone(detail);
  const mutations = [];
  const engine = { mutate: async () => ({}) };
  boundary.invoke = async (command, args) => {
    if (command === 'catalogue_get_card') return structuredClone(card);
    assert.equal(command, 'catalogue_mutate');
    mutations.push(args.mutation.changes);
    f.calls.push('write');
    await engine.mutate();
    const [change] = args.mutation.changes;
    Object.assign(card.fields[0], { effective: { value: change.value, origin: 'correction' }, correction: { state: 'defined', value: change.value } });
    card.catalogueRevision++;
    card.ficheRevision++;
    f.calls.push('written');
    return {};
  };
  const f = closing(() => FicheEditPanel({
    ficheId: 'card', field: 'title', onBeforeAbandon, onCancel: () => f.hook.unmount(), onDone: () => f.hook.unmount(),
  }));
  f.render();
  await flush();
  const surface = () => f.render().find(node => node.type === FicheEditSurface)?.props;
  const type = value => { surface().dispatch({ type: 'edit', id: TITLE, patch: editFieldValue(value, surface().draft.original[TITLE]) }); f.render(); };
  return { ...f, mutations, engine, surface, type, typed: () => surface().draft.entries[TITLE].value };
}

test('closing the app writes the edited field, then destroys the window', async t => {
  const f = await fiche(t);
  f.type('New title');
  await f.close();
  assert.deepEqual(f.calls, ['write', 'written', ...CLOSED]);
  assert.deepEqual(f.mutations, [[{ field: 'title', state: 'defined', value: 'New title' }]]);
});

test('an unchanged or cancelled field closes without writing', async t => {
  const f = await fiche(t);
  f.type('Source');
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
  f.type('New title');
  f.surface().onCancel();
  await f.close();
  assert.deepEqual(f.calls, [...CLOSED, ...CLOSED]);
});

test('a write already started is awaited, not repeated', async t => {
  const f = await fiche(t);
  let answer;
  f.engine.mutate = () => new Promise(resolve => { answer = resolve; });
  f.type('New title');
  void f.surface().onSave();
  await flush();
  f.render();
  const first = f.close();
  await flush();
  assert.deepEqual(f.calls, ['write']);
  answer();
  await first;
  assert.deepEqual(f.calls, ['write', 'written', ...CLOSED]);
});

test('a refused value keeps the app open until it is corrected', async t => {
  const f = await fiche(t);
  f.type('x'.repeat(2001));
  await f.close();
  assert.deepEqual(f.calls, []);
  assert.ok(f.surface().errors[TITLE]);
  assert.equal(f.typed().length, 2001);
  f.type('Short title');
  await f.close();
  assert.deepEqual(f.calls, ['write', 'written', ...CLOSED]);
});

test('a failed write keeps the app open with its error and the typed value', async t => {
  const f = await fiche(t);
  f.engine.mutate = async () => { throw { code: 'CATALOG_BUSY', params: {} }; };
  f.type('New title');
  await f.close();
  assert.deepEqual(f.calls, ['write']);
  assert.equal(f.typed(), 'New title');
  assert.ok(f.render().some(node => node.props?.role === 'alert'));
  f.surface().onCancel();
  await f.close();
  assert.deepEqual(f.calls, ['write', ...CLOSED]);
});

test('a write that never answers holds one request back, not the next one', async t => {
  const f = await fiche(t);
  f.engine.mutate = () => new Promise(() => {});
  f.type('New title');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = f.close();
  await flush();
  t.mock.timers.tick(10_000);
  await first;
  assert.deepEqual(f.calls, ['write']);
  assert.equal(f.typed(), 'New title');
  await f.close();
  assert.deepEqual(f.calls, ['write', ...CLOSED]);
});

const CARDS = [{ id: 'a', ficheRevision: 4, author: 'Ana', age: { min: 3 } }, { id: 'b', ficheRevision: 9, author: 'Bob', age: { min: 7 } }];
function selection(t, abandonGuard) {
  environment(t);
  let cards = CARDS;
  const engine = { mutate: async () => ({}) };
  const mutations = [];
  let actions;
  const api = { mutate: async mutation => {
    mutations.push(mutation.changes ?? mutation.kind);
    f.calls.push('write');
    const outcome = await engine.mutate();
    f.calls.push('written');
    return outcome;
  } };
  const f = closing(() => {
    actions = useCatalogueSelectionActions({ ids: ['a', 'b'], cards, visibleIds: ['a', 'b'], revision: 1, api });
    return SelectionMetadataControls({ abandonGuard, cards, busy: actions.busy, error: actions.error, mutate: actions.mutate });
  });
  const find = match => f.render().find(match);
  const editor = () => find(node => node.type === FieldEditor)?.props;
  return {
    ...f, engine, mutations, editor, select: next => { cards = next; f.render(); }, actions: () => actions,
    open: field => { find(node => node.props?.id === `catalogue-selection-pencil-${field}`).props.onClick({ currentTarget: {} }); f.render(); },
    openAge: () => { find(node => node.props?.children === '…').props.onClick(); f.render(); },
    type: value => { editor().onChange({ state: 'defined', value }); f.render(); },
    cancel: () => { f.render().find(node => node.props?.className === 'catalogue-inline-editor').props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); f.render(); },
    shell: () => find(node => node.props?.className === 'catalogue-inline-editor').props,
  };
}
const refuse = async () => { throw { code: 'CATALOG_BUSY', params: {} }; };
const leave = { currentTarget: { contains: () => false }, relatedTarget: null };
const AUTHOR = { author: { state: 'defined', value: 'Zoe' } };

test('closing the app writes the field of a multiple selection first', async t => {
  const f = selection(t);
  f.open('author');
  f.type('Zoe');
  await f.close();
  assert.deepEqual(f.calls, ['write', 'written', ...CLOSED]);
  assert.deepEqual(f.mutations, [AUTHOR]);
});

test('the age of a multiple selection is written too; untouched editors are not', async t => {
  const f = selection(t);
  f.openAge();
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
  f.type('11');
  await f.close();
  assert.deepEqual(f.mutations, [{ ageMin: { state: 'defined', value: 11 }, ageMax: { state: 'cleared' } }]);
  assert.deepEqual(f.calls, [...CLOSED, 'write', 'written', ...CLOSED]);
});

test('a refused or failed value of a multiple selection stays on screen', async t => {
  const f = selection(t);
  f.openAge();
  f.type('19');
  await f.close();
  assert.deepEqual(f.calls, []);
  assert.equal(f.editor().entry.value, '19');
  f.cancel();
  f.open('author');
  f.type('Zoe');
  f.engine.mutate = async () => { throw { code: 'CATALOG_BUSY', params: {} }; };
  await f.close();
  assert.deepEqual(f.calls, ['write']);
  assert.equal(f.editor().entry.value, 'Zoe');
  assert.ok(f.render().some(node => node.props?.role === 'alert'));
  f.cancel();
  await f.close();
  assert.deepEqual(f.calls, ['write', ...CLOSED]);
});

for (const fails of [false, true]) {
  test(`a selection write started by leaving the field is awaited (fails=${fails})`, async t => {
    const f = selection(t);
    let answer;
    f.engine.mutate = () => new Promise((resolve, reject) => { answer = fails ? () => reject({ code: 'CATALOG_BUSY', params: {} }) : () => resolve({}); });
    f.open('author');
    f.type('Zoe');
    f.shell().onBlur({ currentTarget: { contains: () => false }, relatedTarget: null });
    assert.equal(f.editor(), undefined);
    const first = f.close();
    await flush();
    assert.deepEqual(f.calls, ['write']);
    answer();
    await first;
    if (fails) {
      assert.deepEqual(f.calls, ['write']);
      assert.equal(f.editor().entry.value, 'Zoe');
    } else assert.deepEqual(f.calls, ['write', 'written', ...CLOSED]);
    assert.equal(f.mutations.length, 1);
  });
}

test('another selection change in progress is awaited before the typed value', async t => {
  const f = selection(t);
  f.open('author');
  f.type('Zoe');
  let answer;
  f.engine.mutate = () => new Promise(resolve => { answer = resolve; });
  void f.actions().mutate({ kind: 'setFavorite' });
  f.render();
  const first = f.close();
  await flush();
  assert.deepEqual(f.mutations, ['setFavorite']);
  f.engine.mutate = async () => ({});
  answer({});
  await flush();
  f.render();
  await first;
  assert.deepEqual(f.mutations, ['setFavorite', AUTHOR]);
  assert.deepEqual(f.calls.slice(-3), CLOSED);
});

test('a selection write that fails gives the typed value back before the app can close', async t => {
  const f = selection(t);
  f.engine.mutate = refuse;
  f.open('author');
  f.type('Zoe');
  f.shell().onBlur(leave);
  await flush();
  assert.equal(f.editor().entry.value, 'Zoe');
  assert.ok(f.render().some(node => node.props?.role === 'alert'));
  await f.close();
  assert.deepEqual(f.calls, ['write', 'write']);
  f.cancel();
  f.openAge();
  f.type('11');
  f.shell().onBlur(leave);
  await flush();
  assert.equal(f.editor().entry.value, '11');
});

test('a value given back does not take the focus from another control', async t => {
  const f = selection(t);
  f.engine.mutate = refuse;
  f.open('author');
  assert.equal(f.editor().autoFocus, true);
  f.type('Zoe');
  f.shell().onBlur(leave);
  document.activeElement = { id: 'catalogue-search' };
  await flush();
  assert.equal(f.editor().autoFocus, false);
});

for (const [name, change] of [
  ['another selection', f => f.select([CARDS[0], { ...CARDS[1], id: 'c' }])],
  ['another open field', f => f.openAge()],
]) {
  test(`a failed value is not given back over ${name}`, async t => {
    const f = selection(t);
    let fail;
    f.engine.mutate = () => new Promise((_resolve, reject) => { fail = () => reject({ code: 'CATALOG_BUSY', params: {} }); });
    f.open('author');
    f.type('Zoe');
    f.shell().onBlur(leave);
    change(f);
    fail();
    await flush();
    assert.notEqual(f.editor()?.entry.value, 'Zoe');
  });
}

const { CatalogueScreen } = await import('../src/components/Catalogue/CatalogueScreen.jsx');
const { CatalogueBrowser } = await import('../src/components/Catalogue/CatalogueBrowser.jsx');
const { CatalogueFicheModal } = await import('../src/components/Catalogue/fiche/CatalogueFicheModal.jsx');
const { SelectionControlsContext } = await import('../src/components/Catalogue/selection/SelectionControls.jsx');
const { FicheModal } = await import('../src/components/Catalogue/fiche/FicheModal.jsx');
const { TitleBar } = await import('../src/components/layout/TitleBar.jsx');

/** Every way from the catalogue to Preferences or Credits, with the guards its fields receive. */
function screen(t) {
  environment(t);
  const opened = [];
  globalThis.requestAnimationFrame = run => setImmediate(run);
  const tree = nodes(mount(() => CatalogueScreen({
    onClose() {}, onPreferences: () => opened.push('preferences'), titleBar: { onOpenCredits: () => opened.push('credits') },
  })).render());
  const browser = tree.find(node => node.type === CatalogueBrowser).props;
  const bar = tree.find(node => node.type === TitleBar).props;
  const chrome = browser.renderHeader({}).props;
  const body = nodes(mount(() => CatalogueBrowser(browser)).render());
  const modal = body.find(node => node.type === CatalogueFicheModal).props;
  return { opened, modal,
    accesses: [bar.onOpenPreferences, bar.onOpenCredits, chrome.onPreferences, chrome.activity.onPreferences,
      browser.renderEmpty({}).props.onPreferences, tree.find(node => node.props?.stamp !== undefined).props.onPreferences],
    guards: { panel: browser.abandonGuard, selection: body.find(node => node.type === SelectionControlsContext.Provider || node.type === SelectionControlsContext).props.value.abandonGuard,
      modal: modal.abandonGuard } };
}

test('without an open field, Preferences and Credits open at once from everywhere', t => {
  const s = screen(t);
  for (const open of s.accesses) open();
  assert.deepEqual(s.opened, ['preferences', 'credits', 'preferences', 'preferences', 'preferences', 'preferences']);
});

test('the large fiche hands its field to the guard it receives', t => {
  environment(t);
  const abandonGuard = { current: null };
  const modal = mount(() => FicheModal({ abandonGuard, card: { id: 'card', exemplars: [] }, onClose() {} }));
  const pencil = nodes(modal.render()).find(node => node.props?.id === 'catalogue-fiche-modal-pencil-title').props;
  pencil.onClick({ currentTarget: { id: 'pencil' } });
  assert.equal(nodes(modal.render()).find(node => node.type === FicheEditPanel).props.onBeforeAbandon, abandonGuard);
});

for (const place of ['panel', 'modal', 'selection']) {
  test(`a refused ${place} field keeps Preferences and Credits closed; an accepted one is written first`, async t => {
    const s = screen(t);
    const guard = s.guards[place];
    const f = place === 'selection' ? selection(t, guard) : await fiche(t, guard);
    if (place === 'selection') f.openAge();
    f.type(place === 'selection' ? '25' : 'x'.repeat(2001));
    for (const open of s.accesses) await open();
    await flush();
    assert.deepEqual([s.opened, f.calls], [[], []]);
    f.type(place === 'selection' ? '11' : 'New title');
    await s.accesses[0]();
    assert.deepEqual(f.calls, ['write', 'written']);
    await flush();
    assert.deepEqual(s.opened, ['preferences']);
  });
}

test('a field of the large fiche opened from the catalogue reaches the guard of the screen', async t => {
  const s = screen(t);
  const card = { id: 'card', exemplars: [] };
  const wrapper = CatalogueFicheModal({ ...s.modal, modal: { modal: { id: 'card' }, close() {}, step() {} }, cardsById: new Map([['card', card]]) });
  const modal = mount(() => wrapper.type(wrapper.props));
  nodes(modal.render()).find(node => node.props?.id === 'catalogue-fiche-modal-pencil-title').props.onClick({ currentTarget: { id: 'pencil' } });
  const f = await fiche(t, nodes(modal.render()).find(node => node.type === FicheEditPanel).props.onBeforeAbandon);
  f.type('x'.repeat(2001));
  for (const open of s.accesses) await open();
  await flush();
  assert.deepEqual([s.opened, f.calls], [[], []]);
  f.type('New title');
  await s.accesses[0]();
  await flush();
  assert.deepEqual([s.opened, f.calls], [['preferences'], ['write', 'written']]);
});

const WIDER = [...CARDS, { id: 'c', ficheRevision: 2, author: 'Cleo', age: { min: 5 } }];
for (const [name, open, value] of [['author', f => f.open('author'), 'Zoe'], ['age', f => f.openAge(), '11']]) {
  test(`a given back ${name} is never written to another selection`, async t => {
    const guard = { current: null };
    const f = selection(t, guard);
    f.engine.mutate = refuse;
    open(f);
    f.type(value);
    f.shell().onBlur(leave);
    document.activeElement = { id: 'catalogue-search' };
    await flush();
    assert.equal(f.editor().entry.value, value);
    f.select([...CARDS].reverse());
    assert.equal(f.editor().entry.value, value);
    f.select(WIDER);
    assert.equal(f.editor(), undefined);
    assert.equal(guard.current, null);
    await f.close();
    assert.deepEqual(f.calls, ['write', ...CLOSED]);
  });
}

test('a value waiting for another change is not written once the selection has changed', async t => {
  const f = selection(t);
  f.open('author');
  f.type('Zoe');
  let answer;
  f.engine.mutate = () => new Promise(resolve => { answer = resolve; });
  void f.actions().mutate({ kind: 'setFavorite' });
  f.render();
  const first = f.close();
  await flush();
  f.select(WIDER);
  answer({});
  await flush();
  f.render();
  await first;
  assert.deepEqual(f.mutations, ['setFavorite']);
});

test('two requests at once write a selection field only once', async t => {
  const guard = { current: null };
  const f = selection(t, guard);
  f.open('author');
  f.type('Zoe');
  const first = guard.current();
  f.render();
  assert.deepEqual(await Promise.all([first, guard.current()]), [true, true]);
  assert.deepEqual(f.mutations, [AUTHOR]);
});
