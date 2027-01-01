import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

register('./nodeSourceResolver.mjs', import.meta.url);
const doubles = new Map([
  ['react/jsx-runtime', 'export function jsx(type, props, key) { return { type, props, key }; } export const jsxs = jsx;'],
  ['../common/Button', 'export function Button() { return null; }'],
  ['../../hooks/useEscapeKey', 'export function useEscapeKey() {}'],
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
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      return {
        format: 'module', shortCircuit: true,
        source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code,
      };
    }
    return next(url, context);
  },
});
const { KeyboardShortcutsModal } = await import('../src/components/StorySettingsModal/KeyboardShortcutsModal.jsx');
const { useAppShortcuts } = await import('../src/hooks/useAppShortcuts.js');
const { DEFAULT_SHORTCUTS, findShortcutAction } = await import('../src/store/keyboardShortcuts.js');

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !node.props) return [];
  return [node, ...elements(node.props.children)];
}

function pressPreferencesAlias() {
  return {
    key: 'o', code: 'KeyO', ctrlKey: true, shiftKey: true,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() { this.immediateStopped = true; },
  };
}

test('la modale garde la capture ouverte et annonce Préférences pour Ctrl+Maj+O', (t) => {
  let shortcuts = DEFAULT_SHORTCUTS;
  const changes = [];
  const modal = runner(() => KeyboardShortcutsModal({
    shortcuts, onChange: (next) => { changes.push(next); }, onClose() {},
  }));
  t.after(() => modal.unmount());
  const capture = () => elements(modal.render()).find((element) => element.key === 'selectionCopy').props.children[1];
  capture().props.onClick();
  const event = pressPreferencesAlias();
  capture().props.onKeyDown(event);
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(changes, []);
  assert.match(capture().props.className, /is-capturing/);
  const message = elements(modal.render()).find((element) => element.props.className === 'keyboard-shortcuts-message');
  assert.match(message.props.children, /Préférences.*Général/);

  shortcuts = { ...shortcuts, tabOptions: { ctrl: true, shift: true, key: 'k', code: 'KeyK' } };
  capture().props.onKeyDown(pressPreferencesAlias());
  assert.equal(changes.length, 1);
  assert.equal(changes[0].selectionCopy.key, 'o');
  assert.doesNotMatch(capture().props.className, /is-capturing/);
});

test('dispatch global puis sélection : un alias actif prend la frappe, un alias libéré laisse copier', (t) => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  let listener;
  globalThis.window = {
    addEventListener(type, handler) { assert.equal(type, 'keydown'); listener = handler; },
    removeEventListener() { listener = null; },
  };
  globalThis.document = { querySelector: () => null };
  const calls = [];
  const shortcuts = { current: { ...DEFAULT_SHORTCUTS, selectionCopy: { ctrl: true, shift: true, key: 'o', code: 'KeyO' } } };
  const hook = runner(() => useAppShortcuts({
    keyboardShortcutsRef: shortcuts,
    actionsRef: { current: { canOpenPreferences: true, openPreferences: () => calls.push('prefs') } },
    saveHandlerRef: { current: null }, saveAsHandlerRef: { current: null },
  }));
  t.after(() => {
    hook.unmount(); globalThis.window = previousWindow; globalThis.document = previousDocument;
  });
  hook.render();
  hook.flush();
  function dispatch() {
    const event = pressPreferencesAlias();
    listener(event);
    if (!event.immediateStopped && findShortcutAction(event, shortcuts.current, 'selection') === 'selectionCopy') {
      calls.push('copy');
    }
  }
  dispatch();
  assert.deepEqual(calls, ['prefs']);
  shortcuts.current = {
    ...shortcuts.current, tabOptions: { ctrl: true, shift: true, key: 'k', code: 'KeyK' },
  };
  dispatch();
  assert.deepEqual(calls, ['prefs', 'copy']);
});

// WebKit on macOS does not focus a clicked button: unless the page does it itself,
// focus falls back to the body and key presses never reach the button.
function webkitMouse(modal) {
  let focused = null;
  const button = (id) => elements(modal.render()).find((element) => element.key === id).props.children[1];
  const nodes = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      const self = {
        tagName: 'BUTTON', disabled: false,
        closest: (selector) => (selector === 'button' ? self : null),
        contains: (other) => other === self,
        focus() { focused = id; },
      };
      nodes.set(id, self);
    }
    return nodes.get(id);
  }
  return {
    button,
    focus(id) { focused = id; },
    click(id) {
      const event = {
        button: 0, target: node(id), currentTarget: node(id), defaultPrevented: false,
        preventDefault() { event.defaultPrevented = true; },
      };
      button(id).props.onMouseDown?.(event);
      if (!event.defaultPrevented) focused = null;
      button(id).props.onClick({ target: node(id), currentTarget: node(id) });
    },
    press(init) {
      const event = {
        ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...init,
        preventDefault() {}, stopPropagation() {},
      };
      if (focused) button(focused).props.onKeyDown(event);
    },
  };
}

function openModal(t) {
  const state = { shortcuts: DEFAULT_SHORTCUTS, closed: 0 };
  const modal = runner(() => KeyboardShortcutsModal({
    shortcuts: state.shortcuts,
    onChange: (next) => { state.shortcuts = next; },
    onClose: () => { state.closed += 1; },
  }));
  t.after(() => modal.unmount());
  return { state, mouse: webkitMouse(modal), modal };
}

const FREE_SHORTCUT = { ctrlKey: true, shiftKey: true, key: '9', code: 'Digit9' };
const capturing = (mouse, id) => /is-capturing/.test(mouse.button(id).props.className);

test('a shortcut clicked with the mouse receives the next key press in WebKit', (t) => {
  const { state, mouse } = openModal(t);
  mouse.click('selectionCopy');
  assert.equal(capturing(mouse, 'selectionCopy'), true);
  mouse.press(FREE_SHORTCUT);
  assert.equal(state.shortcuts.selectionCopy.code, 'Digit9');
  assert.equal(capturing(mouse, 'selectionCopy'), false);
});

test('after a click, Escape cancels the capture and leaves the window open', (t) => {
  const { state, mouse } = openModal(t);
  mouse.click('selectionCopy');
  mouse.press({ key: 'Escape', code: 'Escape' });
  assert.equal(capturing(mouse, 'selectionCopy'), false);
  assert.equal(state.shortcuts, DEFAULT_SHORTCUTS);
  assert.equal(state.closed, 0);
});

test('after a click, a conflict is shown and another combination can be tried', (t) => {
  const { state, mouse, modal } = openModal(t);
  const message = () => elements(modal.render()).find((element) => element.props.className === 'keyboard-shortcuts-message');
  mouse.click('selectionCopy');
  mouse.press(pressPreferencesAlias());
  assert.ok(message());
  assert.equal(capturing(mouse, 'selectionCopy'), true);
  mouse.press(FREE_SHORTCUT);
  assert.equal(state.shortcuts.selectionCopy.code, 'Digit9');
  assert.equal(message(), undefined);
});

test('clicking another shortcut during a capture moves the capture there', (t) => {
  const { state, mouse } = openModal(t);
  mouse.click('selectionCopy');
  mouse.click('selectionPaste');
  assert.equal(capturing(mouse, 'selectionCopy'), false);
  mouse.press(FREE_SHORTCUT);
  assert.equal(state.shortcuts.selectionPaste.code, 'Digit9');
  assert.equal(state.shortcuts.selectionCopy, DEFAULT_SHORTCUTS.selectionCopy);
});

test('a shortcut activated from the keyboard still captures the next key press', (t) => {
  const { state, mouse } = openModal(t);
  mouse.focus('selectionCopy');
  mouse.button('selectionCopy').props.onClick({});
  mouse.press(FREE_SHORTCUT);
  assert.equal(state.shortcuts.selectionCopy.code, 'Digit9');
});
