// Un nom libre choisi dans la fiche du pack reste le nom du ZIP tant que
// l'auteur ne revient pas lui-même au nom automatique : ni une retouche de la
// fiche rouverte (description, titre, version), ni « Définir comme Menu racine »
// ne le remplacent.
//
// Store, génération et fiche réels ; dialogues, IPC et rendu des icônes doublés.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import i18next from 'i18next';
import { createTestI18n } from './i18nTestSetup.mjs';

// Libellés français, indépendants de la langue du système.
const french = createTestI18n();
i18next.init({ ...french.options, lng: 'fr', initAsync: false });

register('./nodeSourceResolver.mjs', import.meta.url);
const doubles = new Map([
  ['@tauri-apps/plugin-dialog', "export async function open() { return '/exports'; } export function save() {} export function ask() {} export function message() {}"],
  ['@tauri-apps/api/core', `export * from '${import.meta.resolve('@tauri-apps/api/core')}'; export async function invoke() { return null; }`],
  ['react-i18next', 'export function Trans() { return null; }'],
  ['../common/UserMessage.jsx', 'export function TechnicalDetail() { return null; }'],
  ['../icons/LucideLocal', 'export const CircleCheck = () => null; export const Image = () => null; export const Package = () => null; export const Pencil = () => null; export const RotateCcw = () => null; export const TriangleAlert = () => null;'],
  ['../common/Tooltip', 'export function Tooltip() { return null; }'],
  ['../common/Button', 'export function Button() { return null; }'],
  ['../editors/ImageField', 'export function ImageField() { return null; }'],
  ['../../hooks/useEscapeKey', 'export function useEscapeKey() {}'],
  ['../../hooks/useLocalFile', 'export function useLocalFile() { return null; }'],
  ['../common/Toggle', 'export function Toggle() { return null; }'],
]);
registerHooks({
  resolve(specifier, context, next) {
    if (doubles.has(specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(doubles.get(specifier))}`, shortCircuit: true };
    }
    if (specifier === 'react/jsx-runtime') {
      return { url: `data:text/javascript,${encodeURIComponent('export function jsx(type, props, key) { return { type, props, key }; } export const jsxs = jsx; export const Fragment = Symbol.for("react.fragment");')}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      return { format: 'module', shortCircuit: true, source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code };
    }
    return next(url, context);
  },
});

const { PackNameModal } = await import('../src/components/layout/PackNameModal.jsx');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { usePackGeneration } = await import('../src/hooks/usePackGeneration.js');
const { useProjectMutations } = await import('../src/hooks/useProjectMutations.js');

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !node.props) return [];
  return [node, ...elements(node.props.children)];
}

function editor(t) {
  const app = runner(() => {
    const store = useProjectStore();
    return { store, ...useProjectMutations({ store }), ...usePackGeneration({
      store, importedPackPendingMetaRef: { current: false }, workspaceDirRef: { current: '' },
      mediaStorageRef: { current: { root: '/atelier', ephemeral: true, storage: store.project.storage } },
      renderQueue: { addJob() {} },
    }) };
  });
  t.after(() => app.unmount());
  app.render().store.setProjectType('pack');
  return app;
}

// Ouvre la fiche du pack telle que l'éditeur par menus la montre.
function sheet(t, app) {
  app.render().packMetadata.openPackMetadata();
  const { store: { project }, handleSavePackMetadata } = app.render();
  const modal = runner(() => PackNameModal({
    open: true, project, packMetadata: project.packMetadata,
    onSave: handleSavePackMetadata, onClose() {},
    onSaveAndGenerate: payload => handleSavePackMetadata(payload, { generate: true }),
  }));
  t.after(() => modal.unmount());
  modal.render();
  modal.flush();
  const find = predicate => elements(modal.render()).find(predicate).props;
  return {
    click(label) {
      const button = elements(modal.render()).find(entry => entry.props.children === label).props;
      assert.ok(!button.disabled, label);
      return button.onClick();
    },
    input: placeholder => find(e => e.type === 'input' && e.props.placeholder === placeholder),
    description: () => find(e => e.type === 'textarea'),
    version: () => find(e => e.props.className?.includes('pack-meta-version-input')),
    preview: () => find(e => e.props.className === 'pack-meta-filename').title,
  };
}

function type(field, value) {
  assert.ok(!field.disabled && !field.readOnly);
  field.onChange({ target: { value } });
}

async function freeNamedPack(t) {
  const app = editor(t);
  const form = sheet(t, app);
  type(form.input('Titre de mon pack'), 'Les histoires de Léa');
  form.click('Nom libre');
  type(form.input('Les histoires de Léa (par défaut)'), 'Vacances_2026');
  await form.click('Appliquer');
  assert.equal(sheet(t, app).preview(), 'Vacances_2026.zip');
  return app;
}

for (const [label, change] of [
  ['Description', form => type(form.description(), 'Pour les vacances')],
  ['Titre du pack', form => type(form.input('Titre de mon pack'), 'Les contes de Léa')],
  ['Version', form => type(form.version(), '2')],
]) {
  test(`fiche rouverte : retoucher « ${label} » garde le nom libre`, async t => {
    const app = await freeNamedPack(t);
    const form = sheet(t, app);
    change(form);
    assert.equal(form.preview(), 'Vacances_2026.zip', 'pendant la saisie');
    await form.click('Appliquer');
    assert.equal(sheet(t, app).preview(), 'Vacances_2026.zip', 'après réouverture');
    assert.equal(app.render().store.project.packMetadata.namingMode, 'legacy');
  });
}

test('fiche rouverte : revenir soi-même au nom automatique quitte le nom libre', async t => {
  const app = await freeNamedPack(t);
  const form = sheet(t, app);
  form.click('Convention');
  type(form.version(), '2');
  await form.click('Appliquer');
  assert.equal(sheet(t, app).preview(), 'Les_histoires_de_Léa_V2.zip');
});

test('mode libre sans nom saisi : retoucher la fiche repasse au nom automatique, comme avant', async t => {
  const app = editor(t);
  app.render().store.updatePackMetadata({ title: 'Les histoires de Léa', namingMode: 'legacy', legacyExportName: '' });
  const form = sheet(t, app);
  assert.equal(form.preview(), 'Les histoires de Léa.zip');
  type(form.version(), '2');
  assert.equal(form.preview(), 'Les_histoires_de_Léa_V2.zip');
});

test('« Définir comme Menu racine » garde le nom libre', async t => {
  const app = await freeNamedPack(t);
  const id = app.render().store.addMenu();
  app.render().store.updateMenu(id, { name: 'Animaux' });
  app.render().store.addStory(id, '/musique/Le chat.wav');
  app.render().handleSetMenuAsRoot(id);
  const { packMetadata } = app.render().store.project;
  assert.equal(packMetadata.namingMode, 'legacy');
  assert.equal(packMetadata.legacyExportName, 'Vacances_2026');
  assert.equal(sheet(t, app).preview(), 'Vacances_2026.zip');
});

test('« Définir comme Menu racine » sans nom libre : le titre et le nom automatique suivent le dossier, comme avant', async t => {
  const app = editor(t);
  app.render().store.updatePackMetadata({ title: 'Les histoires de Léa' });
  const id = app.render().store.addMenu();
  app.render().store.updateMenu(id, { name: 'Animaux' });
  app.render().store.addStory(id, '/musique/Le chat.wav');
  app.render().handleSetMenuAsRoot(id);
  const form = sheet(t, app);
  assert.equal(form.input('Titre de mon pack').value, 'Animaux');
  assert.equal(form.preview(), 'Animaux.zip');
});
