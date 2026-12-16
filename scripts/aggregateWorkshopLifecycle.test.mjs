import { renderToStaticMarkup } from 'react-dom/server';
import { runner } from './reactHookDriver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { createTestI18n } from './i18nTestSetup.mjs';
import i18next from 'i18next';
import { createElement } from 'react';

register('./nodeSourceResolver.mjs', import.meta.url);
const coreUrl = import.meta.resolve('@tauri-apps/api/core');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return {
      url: `data:text/javascript,${encodeURIComponent(`export * from '${coreUrl}'; export const invoke = (...args) => globalThis.__aggregateLifecycleInvoke(...args);`)}`,
      shortCircuit: true,
    };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {};' };
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    if (!url.endsWith('.jsx')) return next(url, context);
    // Seed the opening screen only; all state transitions and callbacks stay in production code.
    let source = readFileSync(fileURLToPath(url), 'utf8');
    if (url.endsWith('/AggregatePacksFunnel.jsx')) source = source
      .replace('const [step, setStep] = useState(0)', 'const [step, setStep] = useState(1)')
      .replace("const [rootAudio, setRootAudio] = useState('')", "const [rootAudio, setRootAudio] = useState('/root.flac')")
      .replace("const sessionDirRef = useRef('')", "const sessionDirRef = useRef('/session')");
    return { format: 'module', shortCircuit: true, source: `import * as TestReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), source, {
      jsx: { runtime: 'classic', pragma: 'TestReact.createElement', pragmaFrag: 'TestReact.Fragment' },
    }).code };
  },
});
const { AggregatePacksFunnel } = await import('../src/components/AggregatePacks/AggregatePacksFunnel.jsx');
const { WorkshopMediaPanel } = await import('../src/components/AudioWorkshop/WorkshopMediaPanel.jsx');
const { FunnelShell } = await import('../src/components/funnels/FunnelShell.jsx');
const { useFieldMontage } = await import('../src/components/AudioWorkshop/useFieldMontage.js');
const { emptyWorkshopRecipe } = await import('../src/components/AudioWorkshop/workshopRecipe.js');
const { publishFieldRecipe } = await import('../src/components/AudioWorkshop/fieldPublish.js');
const { holdPublication, resetWaitingPublications } = await import('../src/components/AudioWorkshop/pendingPublications.js');
const engine = createTestI18n();
await i18next.init({ ...engine.options, resources: engine.options.resources });

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children)];
}

test('F10: modifier, Échap et annuler gardent le champ; rouvrir puis valider affecte la sortie', async (t) => {
  const previous = { window: globalThis.window, document: globalThis.document };
  globalThis.window = new EventTarget();
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  const commands = [];
  globalThis.__aggregateLifecycleInvoke = async (name, args) => {
    commands.push(name);
    if (name === 'audio_workshop_apply_gesture') return { recipe: { ...args.recipe, markers: [args.gesture.at] } };
    if (name === 'audio_workshop_publish') return { publicationId: 'f10', output: '/session/edited.flac' };
    if (name === 'audio_workshop_confirm_assigned') return null;
    throw new Error(`Unexpected command: ${name}`);
  };
  resetWaitingPublications();
  let closed = 0;
  const aggregate = runner(() => AggregatePacksFunnel({ onClose: () => closed++ }));
  let tree;
  const render = () => { tree = aggregate.render(); return elements(tree); };
  const shell = runner(() => FunnelShell(tree.props));
  const renderShell = () => { shell.render(); shell.flush(); };
  const open = async () => {
    const edit = render().find(e => e.props.children === i18next.t('home:aggregate.audio.edit'));
    await edit.props.onClick();
    const nodes = render();
    renderShell();
    return {
      workshop: nodes.find(e => e.props.field?.file),
      context: nodes.find(e => e.props.value?.readAudioRecipes).props.value,
    };
  };
  t.after(() => {
    shell.unmount(); aggregate.unmount(); resetWaitingPublications();
    delete globalThis.__aggregateLifecycleInvoke;
    Object.assign(globalThis, previous);
  });
  render(); renderShell();
  let ui = await open();
  // Signal C1/F10 : le vrai fournisseur du funnel donnait des lignes sans id,
  // d'où « Each child in a list should have a unique key » dans ce panneau.
  ui.context.onMediaCreated('/session/excerpt.flac');
  const mediaItems = ui.context.readMediaLibrary().items;
  const warnings = [];
  const originalError = console.error;
  console.error = (...args) => warnings.push(args.join(' '));
  try {
    for (const items of [mediaItems, [...mediaItems].reverse()]) {
      const panel = runner(() => renderToStaticMarkup(createElement(WorkshopMediaPanel, {
        items, dock: 'bottom', open: true, onOpen() {}, onPressRow() {}, onDock() {}, onToggle() {},
      })));
      assert.match(panel.render(), /excerpt.flac/);
      panel.unmount();
    }
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(warnings, []);
  assert.equal(new Set(mediaItems.map(item => item.id)).size, 2);
  assert.ok(mediaItems.every(item => typeof item.id === 'string' && item.id));
  const base = { ...emptyWorkshopRecipe(), length: 44100 };
  ui.context.addAudioRecipe('/root.flac', base);
  const modify = async () => {
    const montage = runner(() => useFieldMontage({ file: ui.workshop.props.field.file, readAudioRecipes: ui.context.readAudioRecipes }));
    montage.render(); montage.flush();
    await Promise.resolve();
    await montage.render().apply({ kind: 'addMarker', at: 22050 });
    const value = montage.render();
    assert.equal(value.modified, true);
    return { montage, value };
  };
  let edit = await modify();
  assert.equal(tree.props.closeDisabled, true);
  window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
  assert.equal(closed, 0, 'Échap ne ferme pas le funnel sous l’atelier modifié');
  // Abandonner la séance ne publie pas et n’appelle pas onPick.
  edit.montage.unmount();
  await ui.workshop.props.onClose();
  render(); renderShell();
  assert.equal(tree.props.closeDisabled, false);
  assert.equal(commands.includes('audio_workshop_publish'), false);
  ui = await open();
  assert.equal(ui.workshop.props.field.file, '/root.flac');
  assert.deepEqual(ui.context.readAudioRecipes()['/root.flac'], base);
  edit = await modify();
  const result = await publishFieldRecipe({
    invoke: globalThis.__aggregateLifecycleInvoke,
    runWithOutput: async (_, run) => run({ arguments: async () => ({ workspaceDir: '/session' }) }),
    assign: ({ output, recipe }) => {
      ui.workshop.props.field.onPick(output);
      ui.context.addAudioRecipe(output, recipe);
    },
    newRequestId: () => 'validate-f10', recipe: edit.value.recipe, sources: edit.value.sources,
    previousField: '/root.flac', outputStem: 'edited', project: '/session',
  });
  holdPublication(result);
  await ui.workshop.props.onClose();
  edit.montage.unmount();
  ui = await open();
  assert.equal(ui.workshop.props.field.file, '/session/edited.flac');
  assert.deepEqual(ui.context.readAudioRecipes()['/session/edited.flac'].markers, [22050]);
  assert.equal(commands.filter(name => name === 'audio_workshop_confirm_assigned').length, 1);
});
