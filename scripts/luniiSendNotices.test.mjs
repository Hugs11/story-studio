// Bilan d'envoi vers la Lunii : les avis audio des histoires envoyées (un son dont les canaux
// s'annulent en mono) sont rendus sous la ligne « envoyée », sans changer le ton du bilan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import { sendBilanKind, sendReport } from '../src/store/catalogue/luniiSend.js';

registerHooks({ resolve(specifier, context, next) { return next(specifier.endsWith('/panelResize') ? specifier + '.js' : specifier, context); }, load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  if (url.endsWith('.jsx')) return { format: 'module', source: `import * as InteractionReact from '${new URL('../node_modules/react/index.js', import.meta.url).href}';\n` + transformSync(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'), { jsx: { runtime: 'classic', pragma: 'InteractionReact.createElement', pragmaFrag: 'InteractionReact.Fragment' } }).code, shortCircuit: true };
  return next(url, context);
} });
const { LuniiSendBilan } = await import('../src/components/Catalogue/activity/LuniiSendItems.jsx');
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(text).join(' ') : node && typeof node === 'object' ? text(node.props?.children) : '';
const render = (Component, props) => { const app = runner(() => Component(props)); try { return app.render(); } finally { app.unmount(); } };

const context = {
  operationId: 'op', deviceId: 'd', deviceName: 'Lunii', startPosition: 1, queueEntryId: null,
  entries: [{ exemplarId: 'x-x', ficheId: 'x', title: 'Le Petit Nuage' }, { exemplarId: 'y-x', ficheId: 'y', title: 'La Lune' }],
};
const snapshot = stories => ({ operationId: 'op', operationKind: 'luniiSend', status: 'success', result: { stories } });

test('le bilan nomme l\'histoire et dit pourquoi son son sera inaudible, sans changer le ton', () => {
  const notice = { code: 'AUDIO_MONO_VANISHES', params: { label: 'Écran 1' } };
  const report = sendReport(context, snapshot([
    { exemplarId: 'x-x', step: 'done', progress: 100, reason: null, notices: [notice] },
    { exemplarId: 'y-x', step: 'done', progress: 100, reason: null },
  ]));
  const bilan = text(render(LuniiSendBilan, { report }));
  assert.match(bilan, /Le Petit Nuage/);
  assert.match(bilan, /« Écran 1 »/, 'le message de l\'avis, avec le nom de l\'Écran');
  assert.match(bilan, /presque inaudible/);
  assert.equal(bilan.match(/inaudible/g).length, 1, 'un seul avis : l\'histoire sans avis n\'en porte pas');
  assert.equal(sendBilanKind(report).kind, 'done');
  const plain = sendReport(context, snapshot([
    { exemplarId: 'x-x', step: 'done', progress: 100, reason: null },
    { exemplarId: 'y-x', step: 'done', progress: 100, reason: null },
  ]));
  assert.deepEqual(sendBilanKind(report), sendBilanKind(plain));
});

test('sans avis le bilan est inchangé', () => {
  const report = sendReport(context, snapshot([{ exemplarId: 'x-x', step: 'done', progress: 100, reason: null }]));
  assert.doesNotMatch(text(render(LuniiSendBilan, { report })), /inaudible|annulent/);
});
