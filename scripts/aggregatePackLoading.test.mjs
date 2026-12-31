import { runner } from './reactHookDriver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { createTestI18n } from './i18nTestSetup.mjs';
import i18next from 'i18next';

register('./nodeSourceResolver.mjs', import.meta.url);
const coreUrl = import.meta.resolve('@tauri-apps/api/core');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return {
      url: `data:text/javascript,${encodeURIComponent(`export * from '${coreUrl}'; export const invoke = (...args) => globalThis.__aggregatePackLoadingInvoke(...args);`)}`,
      shortCircuit: true,
    };
    return next(specifier, context);
  },
  load(url, context, next) {
    // Media copies are file I/O outside this gesture: keep the selected path.
    if (url.endsWith('/projectIO.js')) return { format: 'module', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8').replace('export async function copyMediaToWorkspace(', 'export const copyMediaToWorkspace = async (path) => path; async function unusedCopyMediaToWorkspace(') };
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {};' };
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    if (!url.endsWith('.jsx')) return next(url, context);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    return { format: 'module', shortCircuit: true, source: `import * as TestReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), source, {
      jsx: { runtime: 'classic', pragma: 'TestReact.createElement', pragmaFrag: 'TestReact.Fragment' },
    }).code };
  },
});
const { AggregatePacksFunnel } = await import('../src/components/AggregatePacks/AggregatePacksFunnel.jsx');
const engine = createTestI18n();
await i18next.init({ ...engine.options, resources: engine.options.resources, lng: 'fr' });

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children)];
}

for (const slow of ['conversion', 'path kinds']) test(`a pack folder still being read (${slow}) blocks the stepper, so generation never misses it`, async () => {
  const archives = { '/premier.zip': { title: 'Premier' }, '/suite.zip': { title: 'Suite' } };
  const answers = [Object.keys(archives), '/menu.wav', '/menu.png'];
  const conversion = Promise.withResolvers();
  const kindsReply = Promise.withResolvers();
  let generated;
  globalThis.window = Object.assign(new EventTarget(), { setInterval, clearInterval,
    __TAURI_INTERNALS__: { transformCallback: () => 1, unregisterCallback() {}, invoke: async () => answers.shift() },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} } });
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  globalThis.__aggregatePackLoadingInvoke = async (name, args) => {
    switch (name) {
      case 'plugin:dialog|open': return answers.shift();
      case 'path_kinds': {
        const kinds = args.paths.map(path => path.endsWith('.zip') ? 'file' : 'folder');
        return slow === 'path kinds' && args.paths.includes('/nouveau') ? kindsReply.promise.then(() => kinds) : kinds;
      }
      case 'convert_folder_pack_to_zip': return slow === 'conversion' ? conversion.promise : '/nouveau.zip';
      case 'load_pack_zip': return JSON.stringify(archives[args.zipPath] ?? { title: 'Nouveau' });
      case 'media_file_stamps': return [];
      case 'plugin:event|listen': return 1;
      case 'create_session_workspace': return '/session';
      case 'generate_pack': generated = args.projectJson; return '/sortie/pack.zip';
    }
  };
  const app = runner(() => AggregatePacksFunnel({ onClose() {} }));
  const controls = () => elements(app.render());
  const click = label => {
    const button = controls().find(element => element.props.children === label);
    assert.ok(button, label); assert.ok(!button.props.disabled, label);
    return button.props.onClick();
  };
  const stepButtons = () => {
    const bar = app.render().props.stepper;
    return elements(bar.type(bar.props)).filter(element => element.type === 'button');
  };
  const step = index => {
    const button = stepButtons()[index];
    assert.ok(!button.props.disabled); button.props.onClick();
  };

  await click(i18next.t('home:aggregate.packs.browse'));
  step(1); await click(i18next.t('home:aggregate.audio.choose'));
  step(2); await click(i18next.t('home:aggregate.image.choose'));
  step(0); answers.push(['/nouveau']);
  const addition = click(i18next.t('home:aggregate.packs.browseFolder'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(controls().some(element => element.props.children === i18next.t('home:aggregate.packs.loading')));
  assert.ok(stepButtons().every(button => button.props.disabled), 'no direct jump while a pack is being read');

  conversion.resolve('/nouveau.zip');
  kindsReply.resolve();
  await addition;
  assert.ok(stepButtons().every(button => !button.props.disabled), 'the stepper comes back once the reading ends');
  step(3);
  const sheet = controls().find(element => element.props.onSaveAndGenerate);
  assert.ok(sheet && !sheet.props.generateDisabled);
  answers.push('/sortie');
  await sheet.props.onSaveAndGenerate({ title: 'Les histoires' });
  assert.deepEqual(JSON.parse(generated).rootEntries.map(entry => entry.name), ['Premier', 'Suite', 'Nouveau']);
});

test('a pack without a title is named after its file', async () => {
  const titles = { '/old wolf.zip': 'MISSING_PACK_TITLE', '/red fox.zip': 'MISSING NAME', '/file.zip': 'Real title' };
  globalThis.window = Object.assign(new EventTarget(), { setInterval, clearInterval,
    __TAURI_INTERNALS__: { transformCallback: () => 1, unregisterCallback() {}, invoke: async () => Object.keys(titles) },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} } });
  globalThis.document = { querySelector: () => null, querySelectorAll: () => [] };
  globalThis.__aggregatePackLoadingInvoke = async (name, args) => {
    switch (name) {
      case 'plugin:dialog|open': return Object.keys(titles);
      case 'path_kinds': return args.paths.map(() => 'file');
      case 'load_pack_zip': return JSON.stringify({ title: titles[args.zipPath] });
      case 'media_file_stamps': return [];
      case 'plugin:event|listen': return 1;
      case 'create_session_workspace': return '/session';
    }
  };
  const app = runner(() => AggregatePacksFunnel({ onClose() {} }));
  const browse = i18next.t('home:aggregate.packs.browse');
  await elements(app.render()).find(element => element.props.children === browse).props.onClick();
  const packs = elements(app.render()).filter(element => element.props.pack).map(element => element.props.pack.name);
  assert.deepEqual(packs, ['old wolf', 'red fox', 'Real title']);
});
