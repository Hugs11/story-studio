import 'react/jsx-runtime';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

register('./nodeSourceResolver.mjs', import.meta.url);
const doubles = new Map([
  ['react-i18next', 'export function Trans() {} export function useTranslation() { return { t: key => key }; }'],
  ['../../store/ProjectContext', 'export function useProjectContext() { return {}; }'],
  ['../editors/ImageField', 'export function ImageField() {}'],
  ['react-dom', 'export function createPortal(children) { return children; } export function flushSync(run) { run(); }'],
  ['../../hooks/useLocalFile', 'export function useLocalFile() {}'],
]);
registerHooks({
  resolve(specifier, context, next) {
    if (doubles.has(specifier)) {
      return { url: `data:text/javascript,${encodeURIComponent(doubles.get(specifier))}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (!url.endsWith('.jsx')) return next(url, context);
    const path = fileURLToPath(url);
    const source = transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code;
    return { format: 'module', source, shortCircuit: true };
  },
});

const { ImageEditorModal } = await import('../src/components/ImageEditorModal/ImageEditorModal.jsx');
const { PackNameModal } = await import('../src/components/layout/PackNameModal.jsx');
const { OptionsTab } = await import('../src/tabs/OptionsTab.jsx');
const { FicheModal } = await import('../src/components/Catalogue/fiche/FicheModal.jsx');
const { TextImagePromptModal } = await import('../src/components/TextImageGenerator/TextImagePromptModal.jsx');
const { useEscapeKey } = await import('../src/hooks/useEscapeKey.js');

function press(key) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

for (const nested of [true, false]) {
  test(`Escape cancels the image editor ${nested ? 'above another dialog' : 'alone'}`, t => {
    globalThis.window = new EventTarget();
    const closed = [];
    const parent = runner(() => useEscapeKey(nested, () => closed.push('parent')));
    const editor = runner(() => ImageEditorModal({ onCancel: () => closed.push('editor') }));
    t.after(() => {
      editor.unmount();
      parent.unmount();
      delete globalThis.window;
    });
    parent.render();
    parent.flush();
    editor.render();
    editor.flush();
    assert.equal(press('Enter'), false);
    assert.equal(press('ArrowLeft'), false);
    assert.deepEqual(closed, []);
    assert.equal(press('Escape'), true);
    assert.deepEqual(closed, ['editor']);
    editor.unmount();
    assert.equal(press('Escape'), nested);
    assert.deepEqual(closed, nested ? ['editor', 'parent'] : ['editor']);
  });
}

for (const [name, render] of [
  ['Catalogue sheet', onClose => FicheModal({ card: { id: 'pack', exemplars: [] }, onClose })],
  ['Pack sheet', onClose => PackNameModal({ open: true, onClose })],
  ['Title image prompt', onCancel => TextImagePromptModal({ defaultText: '', onCancel })],
  ['Preferences', onClose => OptionsTab({ asModal: true, onClose }).props.children[0]],
]) {
  test(`${name} ignores a drag onto the backdrop but closes on a backdrop click`, t => {
    globalThis.document = { body: null };
    t.after(() => { delete globalThis.document; });
    let closes = 0;
    const modal = runner(() => render(() => closes++));
    const { onMouseDown, onClick } = modal.render().props;
    const backdrop = {};
    const click = { target: backdrop, currentTarget: backdrop };
    onMouseDown?.({ target: {}, currentTarget: backdrop });
    onClick(click);
    assert.equal(closes, 0);
    onMouseDown?.(click);
    onClick(click);
    assert.equal(closes, 1);
  });
}
