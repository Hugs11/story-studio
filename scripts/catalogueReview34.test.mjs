import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });
const { beforeFicheAbandon, protectDraft, draftReducer } = await import('../src/store/catalogue/metadataDraft.js');
const { fieldId } = await import('../src/store/catalogue/cardModel.js');
const { FieldEditor } = await import('../src/components/Catalogue/fiche/FieldEditor.jsx');
const { editableFields } = await import('../src/store/catalogue/ficheEditing.js');
const { Select } = await import('../src/components/common/Select.jsx');
const { SelectionMetadataControls } = await import('../src/components/Catalogue/selection/SelectionControls.jsx');
function elements(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(elements);
  return [node, ...elements(node.props?.children)];
}

test('all exemplar/card leave actions share the dialog guard', async () => {
  const browser = readFileSync(new URL('../src/components/Catalogue/CatalogueBrowser.jsx', import.meta.url), 'utf8');
  assert.match(browser, /beforeFicheAbandon\(ficheAbandon, \(\) => editor.edit/);
  assert.match(browser, /beforeFicheAbandon\(ficheAbandon, \(\) => simulation.simulate/);
  assert.match(browser, /abandonGuard=\{ficheAbandon\}/);
  for (const menu of ['exemplar', 'card']) for (const action of ['simulate', 'edit']) for (const choice of ['stay', 'save', 'discard']) {
    let saved = 0; let opened = 0;
    const draft = { original: { title: { state: 'source', value: '' } }, entries: { title: { state: 'defined', value: 'Draft' } } };
    const guard = { current: () => protectDraft(draft, { ask: async () => choice, save: async () => { saved++; return true; } }) };
    await beforeFicheAbandon(guard, () => { opened++; });
    assert.equal(opened, choice === 'stay' ? 0 : 1, `${menu}/${action}/${choice}`);
    assert.equal(saved, choice === 'save' ? 1 : 0);
  }
});

// FICHEE (29 oct.): the fiche edits its language again, chosen from a list.
test('FICHEE individual language is editable again; the selection panel has no language drop-down (volontaire : la ligne Langue la remplace)', () => {
  const field = { id: 'language', field: 'language', labelKey: 'catalogue:fiche.edit.field.language', effective: {}, correction: {}, originKey: 'catalogue:fiche.edit.origin.none' };
  const card = { fields: [field, { ...field, field: 'title' }] };
  assert.deepEqual(editableFields(card).map(field => field.field), ['title', 'language']);
  const bulk = runner(() => SelectionMetadataControls({ cards: [], mutate() {}, onClose() {} }));
  const tree = bulk.render();
  assert.equal(elements(tree).some(e => e.type === Select), false);
  assert.equal(elements(tree).some(e => e.type === 'datalist'), false); bulk.unmount();
});

for (const replacement of ['reload', 'conflict resolution']) {
  test(`current language editor synchronizes ${replacement} without emitting edits`, () => {
    const id = fieldId({ field: 'language' });
    const card = value => ({ ficheId: 'card', fields: [{ field: 'language', correction: { state: 'defined', value }, effective: { value } }] });
    let draft = draftReducer(null, { type: 'load', card: card(replacement === 'reload' ? 'fr' : 'en') });
    if (replacement !== 'reload') draft = draftReducer(draft, { type: 'edit', id, patch: { value: 'fr' } });
    const changes = [];
    const ui = runner(() => FieldEditor({
      field: { id, labelKey: 'catalogue:fiche.edit.field.language' },
      entry: draft.entries[id], onChange: patch => changes.push(patch),
    }));
    const select = () => elements(ui.render()).find(e => e.type === Select);
    try {
      assert.equal(select().props.value, 'fr');
      draft = draftReducer(draft, { type: 'load', card: card('deu') });
      if (replacement !== 'reload') {
        assert.ok(draft.conflicts[id]);
        assert.equal(select().props.value, 'fr');
        draft = draftReducer(draft, { type: 'conflict', id, keep: 'server' });
        assert.deepEqual(draft.conflicts, {});
      }
      assert.equal(select().props.value, 'deu');
      assert.ok(select().props.options.some(option => option.value === 'deu'));
      assert.equal(select().props.value, 'deu', 'a second render keeps the server value');
      draft = draftReducer(draft, { type: 'load', card: card('it') });
      assert.equal(select().props.value, 'it');
      assert.equal(elements(ui.render()).some(e => e.type === 'input'), false);
      assert.deepEqual(changes, [], 'external replacements must not dirty the draft');
    } finally { ui.unmount(); }
  });
}
