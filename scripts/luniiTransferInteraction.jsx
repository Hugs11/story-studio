import React from 'react';
import { createRoot } from 'react-dom/client';
import { CatalogueActivity } from '../src/components/Catalogue/activity/CatalogueActivity.jsx';
import { LuniiTransferNotices } from '../src/components/Catalogue/activity/LuniiTransferNotices.jsx';
import { createLuniiQueue, luniiQueueSession } from '../src/store/catalogue/luniiQueue.js';
import { initializeI18n } from '../src/i18n/index.js';
import '../src/styles/variables.css';
import '../src/styles/layout.css';
import '../src/components/Catalogue/CatalogueScreen.css';
initializeI18n('fr');
const assert = (value, message) => { if (!value) throw new Error(message); };
const frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Timed out waiting for notification: ${document.getElementById('surface').innerHTML.slice(0, 3500)}`);
}
async function run() {
  const body = document.getElementById('surface');
  const root = createRoot(body);
  const transferApi = {};
  const context = { operationId: 'send', deviceId: 'd', deviceName: 'Salon', startPosition: 1, queueOwned: true, entries: [{ exemplarId: 'story', title: 'Lune' }] };
  const otherContext = { ...context, operationId: 'other-send', deviceId: 'other', deviceName: 'Chambre' };
  const runningSend = { operationId: 'send', operationKind: 'luniiSend', status: 'running' };
  const finishedSend = { ...runningSend, status: 'success', result: { stories: [{ exemplarId: 'story', step: 'done' }] } };
  const contexts = [context, otherContext];
  const sends = { contextFor: id => contexts.find(item => item.operationId === id), contexts };
  let finish;
  const queue = createLuniiQueue({
    session: luniiQueueSession(transferApi),
    async execute(_id, entry) { entry.transferCount = await new Promise(resolve => { finish = resolve; }); },
  });
  const renderSend = ({ running = [], summaries = [], catalogue = true } = {}) => {
    root.render(<>
      <LuniiTransferNotices api={transferApi} />
      {catalogue && <CatalogueActivity sends={sends} running={running} summaries={summaries}
        luniiQueue={{ entries: queue.getSnapshot() }} />}
    </>);
  };
  const toasts = () => document.querySelectorAll('.notification-toast--success');
  const activityOpen = () => document.querySelector('.validation-pill')?.getAttribute('aria-expanded') === 'true';
  const verificationWarningVisible = () => body.textContent.includes('une vérification finale n’a pas pu se faire');
  renderSend();
  await frames();
  const firstSend = queue.enqueue('d', { kind: 'send', deviceName: 'Salon' });
  renderSend({ running: [runningSend] });
  await until(activityOpen);
  assert(toasts().length === 0, 'progress does not announce success');
  renderSend({ summaries: [finishedSend] });
  await frames();
  assert(activityOpen() && toasts().length === 0, 'terminal snapshot still waits for the queue verification');
  finish(1);
  await firstSend.finished;
  renderSend({ summaries: [finishedSend] });
  await until(() => toasts().length === 1 && !activityOpen());
  assert(toasts()[0].textContent.includes('1 histoire transférée sur Salon'), 'one notification names the count and device');
  document.querySelector('.validation-pill').click();
  await until(() => body.textContent.includes('« Lune » envoyée sur Salon'));
  toasts()[0].querySelector('.notification-toast__close').click();
  await until(() => toasts().length === 0);

  const secondSend = queue.enqueue('d', { kind: 'send', deviceName: 'Salon' });
  renderSend({ catalogue: false });
  await frames();
  finish(3);
  await secondSend.finished;
  await until(() => toasts().length === 1);
  assert(toasts()[0].textContent.includes('3 histoires transférées sur Salon'), 'leaving the catalogue keeps the global notice');
  renderSend({ summaries: [finishedSend] });
  await frames();
  assert(toasts().length === 1 && !activityOpen(), 'returning to the catalogue does not replay the result');
  toasts()[0].querySelector('.notification-toast__close').click();
  await until(() => toasts().length === 0);

  const thirdSend = queue.enqueue('d', { kind: 'send', deviceName: 'Salon' });
  renderSend({ running: [runningSend] });
  await until(activityOpen);
  const unverified = { ...finishedSend, result: { stories: [
    { exemplarId: 'story', step: 'done', reason: { code: 'STORYTELLER_DEVICE_WRITE_FAILED' } },
  ] } };
  finish(0);
  await thirdSend.finished;
  renderSend({ summaries: [unverified] });
  await until(verificationWarningVisible);
  assert(toasts().length === 0 && activityOpen(), 'a verification problem stays in the activity with no success notice');

  renderSend({ catalogue: false });
  await frames();
  renderSend({ summaries: [unverified] });
  await frames();
  assert(activityOpen() && verificationWarningVisible(), 'returning to the catalogue reopens an unverified send');

  const otherSend = queue.enqueue('other', { kind: 'send', deviceName: 'Chambre' });
  const otherRunning = { ...runningSend, operationId: 'other-send' };
  const otherFinished = { ...finishedSend, operationId: 'other-send' };
  renderSend({ running: [otherRunning], summaries: [unverified] });
  await until(() => body.textContent.includes('Envoi sur Chambre'));
  finish(1);
  await otherSend.finished;
  renderSend({ summaries: [unverified, otherFinished] });
  await until(() => toasts().length === 1);
  await frames();
  assert(activityOpen() && verificationWarningVisible(), 'another Lunii can succeed while the problematic report stays open');
  assert(toasts()[0].textContent.includes('1 histoire transférée sur Chambre'), 'the successful Lunii still gets its own notice');

  const nextSend = queue.enqueue('other', { kind: 'send', deviceName: 'Chambre' });
  renderSend({ running: [otherRunning] });
  await until(() => body.textContent.includes('Envoi sur Chambre') && !verificationWarningVisible());
  finish(1);
  await nextSend.finished;
  renderSend({ summaries: [otherFinished] });
  await until(() => toasts().length === 2 && !activityOpen());
  root.unmount();
  globalThis.dump('CATALOGUE_INTERACTION_OK\n');
}
run().catch(error => globalThis.dump(`CATALOGUE_INTERACTION_ERROR ${error.message} ${error.stack}\n`));
