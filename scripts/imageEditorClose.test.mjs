import test from 'node:test';
import assert from 'node:assert/strict';
import { boundary, closing, environment, mount, settle } from './windowCloseHarness.mjs';

const { ImageEditorModal } = await import('../src/components/ImageEditorModal/ImageEditorModal.jsx');
const { FilterSlider } = await import('../src/components/ImageEditorModal/FilterSlider.jsx');
const { DiscardDialog } = await import('../src/components/AudioWorkshop/DiscardDialog.jsx');
const CLOSED = ['save', 'cleanup', 'destroy'];

async function editor(t, props = {}) {
  environment(t);
  const { Image, URL } = globalThis;
  globalThis.Image = class { naturalWidth = 320; naturalHeight = 240; set src(_url) { this.onload(); } };
  globalThis.URL = class extends URL { static createObjectURL = () => 'blob:image'; static revokeObjectURL() {} };
  t.after(() => Object.assign(globalThis, { Image, URL }));
  const f = closing(() => ImageEditorModal({
    sourcePath: '/image.png', onConfirm: () => f.hook.unmount(), onCancel: () => f.calls.push('cancel'), ...props,
  }));
  f.render();
  await settle();
  const slider = () => f.render().find(node => node.type === FilterSlider);
  return { ...f, brightness: () => slider().props.value, retouch: value => slider().props.onChange(value) };
}

test('closing the app asks before losing a retouched image', async t => {
  const f = await editor(t);
  f.retouch(20);
  f.render();
  const first = f.close();
  await settle();
  assert.deepEqual(f.calls, []);
  assert.match(f.question().title, /retouches/);
  f.question().onContinue();
  await first;
  assert.deepEqual(f.calls, []);
  assert.equal(f.brightness(), 20);
  assert.equal(f.question(), undefined);
  const again = f.close();
  f.question().onDiscard();
  await again;
  assert.deepEqual(f.calls, CLOSED);
});

test('an untouched image closes without a question', async t => {
  const f = await editor(t, { initialFilters: { brightness: 10 }, forceExport: true });
  assert.equal(f.brightness(), 10);
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
});

test('cancelling the project question keeps the retouched image', async t => {
  const f = await editor(t);
  f.retouch(20);
  f.render();
  f.current.askSaveBeforeLeave = async () => false;
  const first = f.close();
  f.question().onDiscard();
  await first;
  assert.deepEqual(f.calls, []);
  assert.equal(f.brightness(), 20);
  const again = f.close();
  assert.ok(f.question());
  f.question().onContinue();
  await again;
});

test('a retouch made during the device wait needs another decision', async t => {
  const f = await editor(t);
  f.current.luniiGuard = {
    confirm: async () => 'wait',
    waitIdle: async () => { f.retouch(30); f.render(); return true; },
    isBusy: async () => false,
  };
  const first = f.close();
  await settle();
  assert.deepEqual(f.calls, ['save']);
  f.question().onContinue();
  await first;
  assert.deepEqual(f.calls, ['save']);
});

test('an image confirmed during the question stops the closing, then leaves no signal', async t => {
  let exported;
  boundary.exportImage = () => new Promise(resolve => { exported = resolve; });
  const f = await editor(t);
  f.retouch(20);
  const confirm = f.render().find(node => node.props?.variant === 'primary').props.onClick();
  const first = f.close();
  assert.ok(f.question());
  exported('/new.png');
  await confirm;
  await first;
  assert.deepEqual(f.calls, []);
  await f.close();
  assert.deepEqual(f.calls, CLOSED);
});

test('an export that never answers does not prevent closing', async t => {
  boundary.exportImage = () => new Promise(() => {});
  const f = await editor(t);
  f.retouch(20);
  void f.render().find(node => node.props?.variant === 'primary').props.onClick();
  const first = f.close();
  f.question().onDiscard();
  await first;
  assert.deepEqual(f.calls, CLOSED);
});

test('Escape answers the question and the editor stays open', async t => {
  const f = await editor(t);
  f.retouch(20);
  f.render();
  const first = f.close();
  const props = f.question();
  const dialog = mount(() => DiscardDialog(props));
  dialog.render().props.ref.current = { showModal() {}, close() {} };
  dialog.flush();
  window.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
  await first;
  assert.deepEqual(f.calls, []);
  assert.equal(f.brightness(), 20);
});

test('two open windows are asked about one after the other', async t => {
  const f = await editor(t);
  f.retouch(20);
  f.render();
  const other = closing(() => ImageEditorModal({ sourcePath: '/other.png', onCancel() {} }));
  other.render();
  await settle();
  other.render().find(node => node.type === FilterSlider).props.onChange(5);
  other.render();
  const first = f.close();
  f.question().onDiscard();
  await settle();
  assert.deepEqual(f.calls, []);
  other.question().onDiscard();
  await first;
  assert.deepEqual(f.calls, CLOSED);
});

