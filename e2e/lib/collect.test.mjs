import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { attachCollectors } from './collect.mjs';

test('ipc.error conserve le jeton et l’étape de la requête malgré une lecture tardive', async t => {
  mkdirSync(resolve('e2e/artifacts'), { recursive: true });
  const dir = mkdtempSync(resolve('e2e/artifacts/collect-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = new EventEmitter();
  const events = attachCollectors(page, dir);
  const request = {
    url: () => 'http://ipc.localhost/audio_workshop_check_source',
    postDataJSON: () => ({ requestId: 'annule', source: { path: 'A.wav' } }),
  };
  events.setStep('monter');
  page.emit('request', request);
  let release;
  const text = new Promise(resolveText => { release = resolveText; });
  events.setStep('ecouter');
  const [handler] = page.listeners('response');
  const response = handler({ url: request.url, request: () => request,
    ok: () => true, headers: () => ({ 'tauri-response': 'error' }),
    status: () => 200, text: () => text });
  events.setStep('rouvrir');
  release('{"code":"FILES_TASK_ABANDONED"}');
  await response;
  assert.equal(events.all()[0].requestId, 'annule');
  assert.equal(events.all()[0].step, 'monter');
  assert.equal(events.all()[0].kind, 'ipc.error');
});
