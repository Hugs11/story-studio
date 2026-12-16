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

register('./nodeSourceResolver.mjs', import.meta.url);
const coreUrl = import.meta.resolve('@tauri-apps/api/core');
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return {
      url: `data:text/javascript,${encodeURIComponent(`export * from '${coreUrl}'; export const invoke = (...args) => globalThis.__aggregateSizesInvoke(...args);`)}`,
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
      .replace("const [rootAudio, setRootAudio] = useState('')", "const [rootAudio, setRootAudio] = useState('/root.flac')")
      .replace("const [rootImage, setRootImage] = useState('')", "const [rootImage, setRootImage] = useState('/root.png')")
      .replace("const sessionDirRef = useRef('')", "const sessionDirRef = useRef('/session')");
    return { format: 'module', shortCircuit: true, source: `import * as TestReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), source, {
      jsx: { runtime: 'classic', pragma: 'TestReact.createElement', pragmaFrag: 'TestReact.Fragment' },
    }).code };
  },
});
const { AggregatePacksFunnel } = await import('../src/components/AggregatePacks/AggregatePacksFunnel.jsx');
const engine = createTestI18n();
await i18next.init({ ...engine.options, resources: engine.options.resources });
function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children)];
}

for (const missing of [false, true, 'all', 'ipc']) {
  test('C10: dropped archives sizes, unknown and total: ' + missing, async t => {
    const calls = [];
    globalThis.__aggregateSizesInvoke = async (name, args) => {
      calls.push({ name, args });
      // Observed C1 signal: fs.stat not allowed, swallowed by the old UI.
      if (name === 'plugin:fs|stat') throw new Error('fs.stat not allowed');
      if (name === 'path_kinds') return ['file', 'file'];
      if (name === 'load_pack_zip') return JSON.stringify({ title: args.zipPath, stageNodes: [] });
      if (name === 'media_file_stamps') {
        if (missing === 'ipc') throw new Error('IPC unavailable');
        return args.paths.map((path, i) => ({ path, size_bytes: missing === 'all' || (missing && i === 1) ? null : (i + 1) * 1048576 }));
      }
      if (name === 'cleanup_session_workspace') return;
      throw new Error('Unexpected command: ' + name);
    };
    const app = runner(() => AggregatePacksFunnel({}));
    t.after(() => app.unmount());
    const drop = elements(app.render()).find(e => e.props.onFiles);
    await drop.props.onFiles(['/chosen/a.zip', '/chosen/b.zip']);
    const nodes = elements(app.render());
    const rows = nodes.filter(e => e.props.className === 'aggregate-pack-meta');
    const text = node => renderToStaticMarkup(node);
    assert.equal(rows.length, 2);
    if (missing !== 'all' && missing !== 'ipc') assert.match(text(rows[0]), /1.0 Mo/);
    else assert.doesNotMatch(text(rows[0]), /(?:Ko|Mo|0 o)/);
    if (!missing) assert.match(text(rows[1]), /2.0 Mo/);
    else assert.doesNotMatch(text(rows[1]), /(?:Ko|Mo|0 o)/);
    const foot = nodes.find(e => e.props.className === 'aggregate-pack-list-foot');
    if (!missing) assert.match(text(foot), /3.0 Mo/);
    else assert.doesNotMatch(text(foot), /(?:Ko|Mo|0 o)/);
    assert.deepEqual(calls.filter(c => c.name === 'media_file_stamps').map(c => c.args.paths), [['/chosen/a.zip', '/chosen/b.zip']]);
    assert.equal(calls.some(c => c.name === 'plugin:fs|stat'), false);
  });
}

for (const size of [4194304, null]) {
  test('C10: generated archive size: ' + size, async t => {
    const calls = [];
    globalThis.window = {
      setInterval: () => 1, clearInterval() {},
      __TAURI_INTERNALS__: { transformCallback: () => 1, invoke: (...args) => globalThis.__aggregateSizesInvoke(...args) },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    };
    globalThis.__aggregateSizesInvoke = async (name, args) => {
      calls.push({ name, args });
      if (name === 'plugin:dialog|open') return '/output';
      if (name === 'plugin:event|listen') return 1;
      if (name === 'plugin:event|unlisten') return;
      if (name === 'plugin:fs|stat') throw new Error('fs.stat not allowed');
      if (name === 'plugin:fs|mkdir' || name === 'plugin:fs|copy_file') return;
      if (name === 'plugin:fs|exists') return false;
      if (name === 'path_kinds') return ['file'];
      if (name === 'load_pack_zip') return JSON.stringify({ title: 'First', stageNodes: [] });
      if (name === 'media_file_stamps') return args.paths.map(path => ({ path, size_bytes: path === '/output/pack.zip' ? size : 1048576 }));
      if (name === 'generate_pack') return '/output/pack.zip';
      if (name === 'cleanup_session_workspace') return;
      throw new Error('Unexpected command: ' + name);
    };
    // Collect with the production drop handler before visiting metadata.
    const collect = runner(() => AggregatePacksFunnel({}));
    t.after(() => collect.unmount());
    await elements(collect.render()).find(e => e.props.onFiles).props.onFiles(['/chosen/a.zip']);
    // Navigate through the real stepper after providing the root image.
    const shell = collect.render();
    shell.props.stepper.props.onStepClick(3);
    const nodes = elements(collect.render());
    const sheet = nodes.find(e => e.props.onSaveAndGenerate);
    await sheet.props.onSaveAndGenerate({ title: 'Aggregate' });
    const done = elements(collect.render()).find(e => e.props.fileName === 'pack.zip');
    assert.ok(done, JSON.stringify({ calls, alerts: elements(collect.render()).filter(e => e.props.role === 'alert') }));
    if (size == null) assert.doesNotMatch(done.props.meta, /(?:Ko|Mo|0 o)/);
    else assert.match(done.props.meta, /4.0 Mo/);
    assert.deepEqual(calls.filter(c => c.name === 'media_file_stamps').at(-1).args.paths, ['/output/pack.zip']);
    assert.equal(calls.some(c => c.name === 'plugin:fs|stat'), false);
  });
}
