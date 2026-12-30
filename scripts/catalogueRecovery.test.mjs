import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

const surface = `
  export const useErrorDialog = () => ({}), useCatalogueConsultation = () => ({});
  export const CatalogueSimulator = () => null, CleanupFailureNotice = () => null, editWarningDialog = () => null;
`;
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.endsWith('/useCatalogueEditorHost.jsx')
      && (name.startsWith('../components/') || name === './useCatalogueConsultation.js')) {
      return { url: 'data:text/javascript,' + encodeURIComponent(surface), shortCircuit: true };
    }
    return next(name, context);
  },
  load(url, context, next) {
    if (!url.endsWith('/useCatalogueEditorHost.jsx')) return next(url, context);
    const path = fileURLToPath(url);
    const source = "import { createElement } from 'react'\n" + transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'classic', pragma: 'createElement' } }).code;
    return { format: 'module', source, shortCircuit: true };
  },
});
const { useCatalogueEditorHost } = await import('../src/hooks/useCatalogueEditorHost.jsx');

test('catalogue recovery asks once and keeps the pending session on cancel', async () => {
  const calls = [];
  const recovery = { snapshotPath: '/session/story.mbah' };
  let proceed = false;
  const app = runner(() => useCatalogueEditorHost({
    active: true, editorReady: true,
    onBeforeReplace: async () => { calls.push('confirm'); return proceed; },
    onRecoverSession: async item => { calls.push(item); return true; },
    onCloseCatalogue: () => calls.push('close'),
  }));
  const host = app.render();
  await host.recover(recovery);
  assert.deepEqual(calls, ['confirm']);
  proceed = true;
  await host.recover(recovery);
  assert.deepEqual(calls, ['confirm', 'confirm', recovery, 'close']);
  app.unmount();
});
