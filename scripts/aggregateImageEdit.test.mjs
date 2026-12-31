import { runner } from './reactHookDriver.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { register, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { createTestI18n } from './i18nTestSetup.mjs';
import i18next from 'i18next';
import { createDiskHarness } from './tauriDiskHarness.mjs';

register('./nodeSourceResolver.mjs', import.meta.url);
registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {};' };
    if (url.endsWith('.json')) return { format: 'json', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') };
    if (!url.endsWith('.jsx')) return next(url, context);
    // Seed the opening screen only; all state transitions and callbacks stay in production code.
    let source = readFileSync(fileURLToPath(url), 'utf8');
    if (url.endsWith('/AggregatePacksFunnel.jsx')) source = source
      .replace('const [step, setStep] = useState(0)', 'const [step, setStep] = useState(2)')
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

test('aggregate cover reopens the original and clears stale settings', async t => {
  const disk = await createDiskHarness();
  const funnel = runner(() => AggregatePacksFunnel({ onClose() {} }));
  t.after(async () => {
    funnel.unmount();
    await disk.dispose();
  });
  const render = () => elements(funnel.render());
  const press = action => render().find(node => node.props.children === i18next.t(action)).props.onClick();
  const choose = async path => {
    disk.answerOpen(path);
    await press('home:aggregate.image.choose');
  };
  const edit = async () => {
    await press('home:aggregate.image.edit');
    return render().find(node => node.props.forceExport).props;
  };
  const original = disk.dir('original.jpg');
  const output = disk.dir('edited.png');
  const sidecar = '.story-studio-image-edits/edited.png.edit.json';
  const transform = { scale: 2, offsetX: -50, offsetY: 0 };
  const filters = { brightness: 30 };
  await disk.writeFile('original.jpg', 'photo');
  await choose(original);
  const first = await edit();
  assert.equal(first.sourcePath, original);
  await disk.writeFile(sidecar, JSON.stringify({ version: 1, sourcePath: original, transform, filters }));
  first.onConfirm(output);
  const reopened = await edit();
  assert.equal(reopened.sourcePath, original);
  assert.deepEqual(reopened.initialTransform, transform);
  assert.deepEqual(reopened.initialFilters, filters);
  reopened.onCancel();

  async function checkFresh(path) {
    const modal = await edit();
    assert.equal(modal.sourcePath, path);
    assert.equal(modal.initialTransform, null);
    assert.equal(modal.initialFilters, null);
    modal.onCancel();
  }
  const other = disk.dir('other.jpg');
  await choose(other);
  await checkFresh(other);
  await choose(output);
  await disk.writeFile(sidecar, '{');
  await checkFresh(output);
  await disk.writeFile(sidecar, JSON.stringify({ version: 1, sourcePath: disk.dir('missing.jpg'), transform, filters }));
  await checkFresh(output);
});
