import test from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';

test('simple end return displays saved direct playback without offering it', async (t) => {
  const dom = installMountedDom();
  const server = await createServer({ configFile: false, plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.restore();
  });
  (await server.ssrLoadModule('/src/i18n/index.js')).initializeI18n('fr');
  const { EndNodeEditor } = await server.ssrLoadModule('/src/components/editors/EndNodeEditor.jsx');
  const story = { id: 's', name: 'Loup', type: 'story' };
  const updates = [];
  async function open(projectType, nightModeReturn) {
    await act(async () => root.render(h(EndNodeEditor, {
      key: projectType + nightModeReturn,
      project: { projectType, rootEntries: [story], nightModeReturn },
      allStories: [story], nightModeReturn,
      onUpdateNightModeReturn: value => updates.push(value),
    })));
    const trigger = host.querySelectorAll('.navigation-listbox-trigger').at(-1);
    await act(async () => click(trigger));
    return { label: trigger.textContent, options: host.querySelectorAll('.navigation-listbox-option') };
  }
  const direct = option => option.textContent.includes('Lecture directe');
  assert.ok((await open('pack', null)).options.some(direct));
  const saved = await open('simple', 'story_play:s');
  assert.match(saved.label, /Lecture directe - Loup/);
  assert.deepEqual(updates, []);
  assert.equal(saved.options.some(direct), false);
  await act(async () => click(saved.options.find(option => option.textContent === 'Loup')));
  assert.deepEqual(updates, ['story:s']);
  assert.equal((await open('simple', null)).options.some(direct), false);
});
