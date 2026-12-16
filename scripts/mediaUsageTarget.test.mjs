import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveUsageTarget, revealUsageField } from '../src/components/MediaExplorer/usageTarget.js';

test('resolveUsageTarget goes to the first locatable usage', () => {
  const calls = [];
  const handlers = {
    onSelectNode: (id) => calls.push(['tree', id]),
    onRevealGraphNode: (path) => calls.push(['graph', path]),
  };
  const tree = { kind: 'audio', usages: [{ label: 'x' }, { label: 'A', entryId: 'e1' }, { label: 'B', nodePath: 'n' }] };
  const target = resolveUsageTarget(tree, handlers);
  assert.equal(target.label, 'A');
  target.go();
  const graph = { kind: 'audio', usages: [{ label: 'G', nodePath: 'n/2' }] };
  resolveUsageTarget(graph, handlers).go();
  assert.deepEqual(calls, [['tree', 'e1'], ['graph', 'n/2']]);
});

test('resolveUsageTarget is absent when unused or without handler', () => {
  const h = { onSelectNode: () => {}, onRevealGraphNode: () => {} };
  assert.equal(resolveUsageTarget({ kind: 'audio', usages: [] }, h), null);
  assert.equal(resolveUsageTarget({ kind: 'audio', usages: [{ label: 'x' }] }, h), null);
  assert.equal(resolveUsageTarget({ kind: 'audio', usages: [{ label: 'A', entryId: 'e' }] }, {}), null);
  assert.equal(resolveUsageTarget({ kind: 'image', usages: [{ label: 'A', entryId: 'e' }] }, h), null);
});

test('le panneau révèle le champ exact, y compris une étape de fin et une image', t => {
  let frame;
  const focused = [];
  const calls = [];
  const field = (entry, name, scope, step) => ({
    dataset: { mediaEntry: entry, mediaField: name, mediaScope: scope, mediaStep: step },
    scrollIntoView() {}, focus() { focused.push([entry, name, scope, step]); },
  });
  const fields = [field('old', 'audio'), field('a', 'audio', 'story'),
    field('a', 'audio', 'storySequence', 'end-1'), field('a', 'audio', 'storySequence', 'end-2'), field('a', 'itemImage')];
  t.mock.method(globalThis, 'setTimeout', () => 1);
  t.mock.method(globalThis, 'clearTimeout', () => {});
  const previous = Object.fromEntries(['document', 'MutationObserver', 'requestAnimationFrame'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, { document: { body: {}, querySelectorAll: () => fields },
    MutationObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: run => { frame = run; } });
  t.after(() => { for (const [key, descriptor] of Object.entries(previous)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  } });
  const handlers = { onSelectNode: id => calls.push(id) };
  revealUsageField({ entryId: 'a', field: 'audio', mediaScope: 'storySequence', stepId: 'end-2' }, handlers);
  frame();
  revealUsageField({ entryId: 'a', field: 'itemImage' }, handlers);
  frame();
  assert.deepEqual(calls, ['a', 'a']);
  assert.deepEqual(focused, [['a', 'audio', 'storySequence', 'end-2'], ['a', 'itemImage', undefined, undefined]]);
});
