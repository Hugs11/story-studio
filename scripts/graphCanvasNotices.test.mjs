import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';
import { installMountedDom, click } from './treeMountedDom.mjs';
import { sampleView } from './advancedViewFixtures.mjs';
import { createAdvancedViewSession, VIEW_EVENTS } from '../src/store/advancedGraphView/advancedViewSession.js';

test('canvas messages go through the notification stack', async () => {
  const dom = installMountedDom();
  const { document } = dom;
  document.getElementById = id => document.body.querySelector('#' + id);
  document.querySelector = selector => document.body.querySelector(selector);
  document.hasFocus = () => true;
  const matches = globalThis.HTMLElement.prototype.matches;
  globalThis.HTMLElement.prototype.matches = () => false;
  const { IntersectionObserver } = globalThis;
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  const server = await createServer({ configFile: false, plugins: [react()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const engine = initializeI18n('fr');
    const { GraphCanvasNotices } = await server.ssrLoadModule('/src/components/AdvancedGraphCanvas/GraphCanvasNotices.jsx');
    const closed = [];
    const show = props => act(async () => root.render(React.createElement(GraphCanvasNotices, {
      linkNotice: null, clampNotice: null, viewNotices: [],
      onCloseLink: () => closed.push('link'), onCloseClamp: () => closed.push('clamp'),
      onCloseView: notice => closed.push(notice), ...props,
    })));
    const cards = () => document.body.querySelectorAll('.notification-toast');
    const describe = card => ({
      warning: card.getAttribute('class').includes('notification-toast--warning'),
      closesAfter: card.getAttribute('data-auto-close-ms'),
      title: card.querySelector('strong').textContent,
      detail: card.querySelector('.notification-toast__detail')?.textContent ?? null,
    });

    await show({});
    assert.equal(cards().length, 0);

    for (const [linkNotice, detail] of [
      ['graph:canvas.link.stageNeedsList', 'Un Écran se raccorde à une liste de choix.'],
      ['graph:canvas.link.listNeedsStage', 'Une liste de choix se raccorde à un Écran.'],
    ]) {
      await show({ linkNotice });
      assert.deepEqual(cards().map(describe), [
        { warning: true, closesAfter: '6000', title: 'Geste refusé — le graphe est inchangé', detail },
      ], 'a new refusal replaces the previous one');
    }
    await act(async () => click(cards()[0].querySelector('button')));
    assert.deepEqual(closed.splice(0), ['link']);

    for (const [axes, end] of [[{ x: true, y: true }, 'en X et en Y.'], [{ x: true }, 'en X.'], [{ y: true }, 'en Y.']]) {
      await show({ clampNotice: { path: '/stage', axes } });
      const [card] = cards().map(describe);
      assert.equal(card.warning, false);
      assert.equal(card.closesAfter, '6000');
      assert.ok(card.title.endsWith(end), card.title);
    }

    const message = { code: 'FILES_PROJECT_FOLDER_RESOLUTION_FAILED', params: { savePath: '/_AUTHOR_.mbah' }, detail: '_RAW_TECHNICAL_DETAIL_' };
    const failure = { kind: 'cache-failure', disarmed: true, message };
    await show({ viewNotices: [
      { kind: 'viewport-rejected' }, { kind: 'anchors-ignored', count: 2 }, { kind: 'cache-unreadable' }, failure,
    ] });
    const shown = cards().map(describe);
    assert.deepEqual(shown.map(card => card.title), [
      'Caméra mémorisée inutilisable : vue recadrée.',
      '2 ancrages mémorisés ne désignent plus rien : ignorés, non supprimés.',
      'Vue précédente illisible : vue reconstruite.',
      'Mémorisation de la vue indisponible (désarmée pour la session).',
    ]);
    assert.deepEqual(shown.map(card => card.closesAfter), ['6000', '6000', '6000', '-1']);
    assert.deepEqual(shown.map(card => card.warning), [false, false, false, true]);
    await act(async () => click(cards()[3].querySelector('button')));
    assert.equal(closed.length, 1);
    assert.equal(closed[0], failure);

    // The technical diagnostic stays available, in a closed <details>.
    for (const language of ['fr', 'en', 'it']) {
      await act(async () => { await engine.changeLanguage(language); });
      for (const kind of ['cache-unreadable', 'cache-failure']) {
        await show({ viewNotices: [{ kind, message }] });
        const details = cards()[0].querySelector('details');
        assert.equal(details.getAttribute('open') ?? null, null);
        assert.ok(details.textContent.includes('_RAW_TECHNICAL_DETAIL_'));
        assert.doesNotMatch(cards()[0].textContent, /\[object Object\]/);
        assert.doesNotMatch(cards()[0].querySelector('strong').textContent, /_RAW_TECHNICAL_DETAIL_|graph:/);
      }
    }
  } finally {
    await act(async () => root.unmount());
    await server.close();
    globalThis.HTMLElement.prototype.matches = matches;
    globalThis.IntersectionObserver = IntersectionObserver;
    dom.restore();
  }
});

test('a closed notice leaves the session, and only one write failure stays announced', async () => {
  const session = createAdvancedViewSession({
    readGraphView: async () => sampleView(),
    readViewCache: async () => { throw new Error('illisible'); },
    writeViewCache: async () => { throw new Error('écriture refusée'); },
  });
  await session.open({ projectEpoch: 1, project: { packIdentity: 'p', savePath: '/tmp/a.mbah', sessionDir: null } });
  const kinds = () => session.state.notices.map(notice => notice.kind);
  assert.deepEqual(kinds(), ['cache-unreadable']);
  session.dismissNotice(session.state.notices[0]);
  assert.deepEqual(kinds(), []);
  for (const x of [1, 2]) {
    session.noteViewEvent(VIEW_EVENTS.PAN, { viewport: { x, y: 0, zoom: 1 } });
    await session.flush();
    assert.deepEqual(kinds(), ['cache-failure']);
  }
  assert.equal(session.state.notices[0].disarmed, true, 'the latest failure replaces the previous one');
  await session.close();
});

test('the write failure notice goes away with the first successful write', async () => {
  let failing = true;
  const session = createAdvancedViewSession({
    readGraphView: async () => sampleView(),
    readViewCache: async () => { throw new Error('unreadable'); },
    writeViewCache: async () => { if (failing) throw new Error('refused'); },
  });
  const project = { packIdentity: 'p', savePath: '/tmp/a.mbah', sessionDir: null };
  await session.open({ projectEpoch: 1, project });
  const kinds = () => session.state.notices.map(notice => notice.kind);
  let x = 0;
  const move = async () => {
    session.noteViewEvent(VIEW_EVENTS.PAN, { viewport: { x: ++x, y: 0, zoom: 1 } });
    await session.flush();
  };
  await move();
  assert.deepEqual(kinds(), ['cache-unreadable', 'cache-failure']);
  failing = false;
  const seen = [];
  const unsubscribe = session.subscribe(state => seen.push(state.notices.map(notice => notice.kind)));
  await move();
  assert.deepEqual(kinds(), ['cache-unreadable'], 'the other notices are untouched');
  assert.deepEqual(seen.at(-1), ['cache-unreadable'], 'the screen is told');
  unsubscribe();

  // Saving elsewhere starts a new writer, even after the previous one gave up.
  failing = true;
  await move(); await move();
  assert.equal(session.state.notices.at(-1).disarmed, true);
  failing = false;
  session.rebindProject({ ...project, savePath: '/tmp/b.mbah' });
  await session.flush();
  assert.deepEqual(kinds(), ['cache-unreadable']);
  await session.close();
});
