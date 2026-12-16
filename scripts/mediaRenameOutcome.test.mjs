import './chromeBench.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import React from 'react';
import i18next from 'i18next';
import { createTestI18n } from './i18nTestSetup.mjs';
import { mountSurface } from './chromeBench.mjs';

registerHooks({ load(url, context, next) {
  if (url.endsWith('/AppModalPortal.jsx')) return { format: 'module', source: 'export function AppModalPortal({ children }) { return children; }', shortCircuit: true };
  return next(url, context);
} });
const { MediaRenameDialog } = await import('../src/components/MediaExplorer/MediaRenameDialog.jsx');
await i18next.init(createTestI18n().options);

test('rename dialog closes without announcing success after a project switch', async () => {
  for (const outcome of [null, 'C:/media/renamed.flac']) {
    let closed = 0;
    const renamed = [];
    const surface = mountSurface(React.createElement(MediaRenameDialog, {
      item: { path: 'C:/media/original.flac' },
      onRename: async () => outcome,
      onClose: () => { closed++; },
      onRenamed: path => renamed.push(path),
    }));
    const form = surface.elements.find(element => element.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(closed, 1);
    assert.deepEqual(renamed, outcome ? [outcome] : []);
  }
});
