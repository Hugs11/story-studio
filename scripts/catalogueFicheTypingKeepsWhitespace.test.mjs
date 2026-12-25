// Régression : dans la fiche jamais corrigée, une espace ou un retour à la ligne tapé en fin de champ
// disparaissait au rendu suivant (« Le renard » + « roux » → « Le renardroux »). La saisie garde le
// texte tel que tapé ; seul l'enregistrement le normalise (trim), comme avant.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import './i18nTestSetup.mjs';
registerHooks({ resolve(specifier, context, next) { return next(specifier.endsWith('/panelResize') ? specifier + '.js' : specifier, context); }, load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });
globalThis.requestAnimationFrame ??= () => 0;
const elements = node => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(elements) : [node, ...elements(node.props?.children)];
const { FicheEditSurface } = await import('../src/components/Catalogue/fiche/FicheEditPanel.jsx');
const { FieldEditor } = await import('../src/components/Catalogue/fiche/FieldEditor.jsx');
const { SelectionMetadataControls } = await import('../src/components/Catalogue/selection/SelectionControls.jsx');
const { useCatalogueDraft } = await import('../src/hooks/useCatalogueDraft.js');

const sourceField = (field, value) => value == null
  ? { field, correction: { state: 'none' }, referenceValue: null, effective: { origin: 'missing', value: null } }
  : { field, correction: { state: 'none' }, referenceValue: { value }, effective: { origin: 'reference', value } };
const correctedField = (field, source, value) => ({ field, correction: { state: 'defined', value }, referenceValue: { value: source }, effective: { origin: 'correction', value } });

// Monte la vraie surface d'édition de la fiche et rend à nouveau entre chaque caractère tapé.
function mountFiche(fieldDescription) {
  const card = { ficheId: '1', ficheRevision: 1, catalogueRevision: 1, fields: [fieldDescription] };
  const calls = []; let pending;
  const api = { mutate: async request => { calls.push(request.changes); } };
  const app = runner(() => {
    const state = useCatalogueDraft(card, async () => card, api, { singleAge: true });
    if (!state.draft) return null;
    const tree = FicheEditSurface({ card, field: fieldDescription.field, ...state, onSave: () => { pending = state.save(); } });
    const editor = elements(tree).find(e => e.type === FieldEditor);
    return { input: elements(FieldEditor(editor.props)).find(e => ['input', 'textarea'].includes(e.type)).props,
      save: elements(tree).find(e => e.props?.['aria-label'] === 'Enregistrer dans le catalogue').props };
  });
  app.render(); app.flush();
  let ui = app.render();
  return {
    get ui() { return ui; },
    type(text) { for (const char of text) { ui.input.onChange({ target: { value: ui.input.value + char } }); ui = app.render(); } },
    async save() { ui.save.onClick(); await pending; },
    calls, unmount: () => app.unmount(),
  };
}

for (const [field, value, suffix] of [
  ['title', 'Le renard', ' roux'],
  ['description', 'Il suit le renard', ' roux'],
  ['description', 'Il suit le renard.', '\nFin.'],
  ['author', 'Jean', ' Dupont'],
  ['producer', 'Studio', ' Lune'],
  ['bonus', 'Une chanson', ' finale'],
]) test(`fiche jamais corrigée, ${field} : ${JSON.stringify(suffix)} tapé caractère par caractère reste affiché et enregistré`, async () => {
  const fiche = mountFiche(sourceField(field, value));
  try {
    assert.equal(fiche.ui.input.value, value);
    fiche.type(suffix);
    assert.equal(fiche.ui.input.value, value + suffix);
    assert.equal(fiche.ui.save.disabled, false);
    await fiche.save();
    assert.deepEqual(fiche.calls, [[{ field, state: 'defined', value: value + suffix }]]);
  } finally { fiche.unmount(); }
});

test('champ vide jamais corrigé : une espace initiale reste visible, l’enregistrement normalise', async () => {
  const fiche = mountFiche(sourceField('author', null));
  try {
    assert.equal(fiche.ui.input.value, '');
    fiche.type(' Ana');
    assert.equal(fiche.ui.input.value, ' Ana');
    await fiche.save();
    assert.deepEqual(fiche.calls, [[{ field: 'author', state: 'defined', value: 'Ana' }]]);
  } finally { fiche.unmount(); }
});

test('fiche déjà corrigée : comportement inchangé, la saisie est gardée et l’enregistrement normalise', async () => {
  const fiche = mountFiche(correctedField('title', 'Le renard', 'Le loup'));
  try {
    assert.equal(fiche.ui.input.value, 'Le loup');
    fiche.type(' gris ');
    assert.equal(fiche.ui.input.value, 'Le loup gris ');
    await fiche.save();
    assert.deepEqual(fiche.calls, [[{ field: 'title', state: 'defined', value: 'Le loup gris' }]]);
  } finally { fiche.unmount(); }
});

test('garde de brouillon : une différence d’espaces seulement ne rend pas la fiche modifiée, un vrai caractère si', () => {
  for (const [description, typed] of [
    [sourceField('title', 'Le renard'), ' '],
    [sourceField('description', 'Il suit le renard.'), '\n'],
    [sourceField('author', null), ' '],
    [correctedField('title', 'Le renard', 'Le loup'), ' '],
  ]) {
    const fiche = mountFiche(description);
    try {
      const before = fiche.ui.input.value;
      fiche.type(typed);
      assert.equal(fiche.ui.input.value, before + typed);
      assert.equal(fiche.ui.save.disabled, true, `${description.field} : ${JSON.stringify(typed)} seul ne modifie rien`);
      fiche.type('x');
      assert.equal(fiche.ui.save.disabled, false, `${description.field} : un caractère réel modifie la fiche`);
    } finally { fiche.unmount(); }
  }
});

test('modification groupée : une espace tapée entre deux mots est gardée, l’enregistrement normalise', async () => {
  const mutations = [];
  const cards = [{ id: 'a', ficheRevision: 4, producer: 'Studio' }, { id: 'b', ficheRevision: 9, producer: 'Studio' }];
  const app = runner(() => SelectionMetadataControls({ cards, mutate: async mutation => { mutations.push(mutation); return {}; } }));
  try {
    const pencil = elements(app.render()).find(e => e.props?.id === 'catalogue-selection-pencil-producer');
    pencil.props.onClick({ currentTarget: { id: pencil.props.id } });
    const input = () => {
      const { props } = elements(app.render()).find(e => e.type === FieldEditor);
      const editor = runner(() => FieldEditor(props));
      try { return elements(editor.render()).find(e => e.type === 'input').props; } finally { editor.unmount(); }
    };
    for (const char of ' Lune ') input().onChange({ target: { value: input().value + char } });
    assert.equal(input().value, 'Studio Lune ');
    elements(app.render()).find(e => e.props?.className === 'catalogue-inline-editor').props.onKeyDown({ key: 'Enter', target: { tagName: 'INPUT' }, preventDefault() {}, nativeEvent: {} });
    await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(mutations.map(m => m.changes), [{ producer: { state: 'defined', value: 'Studio Lune' } }]);
  } finally { app.unmount(); }
});
