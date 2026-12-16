import assert from 'node:assert/strict';
import test from 'node:test';
import { dismissReleaseNotes, launchApp, stopLaunchedApps, trackApp } from './launch.mjs';
import { WebDriverPage } from './webdriver/page.mjs';

const noticeLabel = 'cartes success/info fermées seules (8 s réelles)';
const staleNotice = { text: 'Son créé : pluie.flac', severity: 'success', surface: 'atelier',
  autoCloseMs: 6000, visibleMs: 30_000, open: true };

function noticeSession({ reading = { activeMs: 30_000, cards: [staleNotice] }, install = true, readError, stopError } = {}) {
  const calls = [];
  const checks = [];
  const page = startupPage({ mounted: Promise.resolve() });
  page.evaluate = async fn => {
    calls.push(fn.name);
    if (fn.name === 'installInPage') return install;
    if (readError) throw readError;
    return reading;
  };
  const launch = async () => ({ page, async stop(options) {
    calls.push(['stop', options]);
    if (stopError) throw stopError;
    return { closedGracefully: true };
  } });
  return { page, calls, checks, transport: { launch, noticeContext: {
    check(label, ok, detail) { checks.push({ label, ok, detail }); },
  } } };
}

test('oracle launchApp : installé avant la préparation, lu avant arrêt, une fois même au nettoyage', async () => {
  const f = noticeSession();
  f.page.addLocatorHandler = async () => { f.calls.push('préparation'); };
  const app = await launchApp({ runDir: 'session' }, f.transport);
  assert.deepEqual(f.calls, ['installInPage', 'préparation']);
  assert.equal(f.checks.length, 0);
  const options = { graceful: true };
  const [first, second] = await Promise.all([app.stop(options), app.stop()]);
  assert.deepEqual(first, { closedGracefully: true });
  assert.deepEqual(second, first);
  await stopLaunchedApps();
  assert.deepEqual(f.calls.slice(2), ['readInPage', ['stop', options]]);
  assert.equal(f.checks.length, 1);
  assert.equal(f.checks[0].ok, false);
  assert.match(f.checks[0].label, /cartes success\/info fermées seules \(8 s réelles\).*pluie.flac/);
  assert.equal(f.checks[0].detail.runDir, 'session');
});

for (const [name, options] of [
  ['installation impossible', { install: false }],
  ['page rechargée', { reading: null }],
  ['page fermée', { readError: new Error('cible fermée') }],
  ['aucun temps actif', { reading: { activeMs: 0, cards: [{ ...staleNotice, visibleMs: 0 }] } }],
]) {
  test(`oracle launchApp : ${name} donne null, jamais false`, async () => {
    const f = noticeSession(options);
    const app = await launchApp({}, f.transport);
    await app.stop();
    assert.equal(f.checks.length, 1);
    assert.equal(f.checks[0].ok, null);
    assert.match(f.checks[0].label, /non mesuré/);
    assert.equal(f.calls.at(-1)[0], 'stop');
  });
}

test('oracle launchApp : une session propre et sa relance ont chacune leur contrôle', async () => {
  const f = noticeSession({ reading: { activeMs: 1000, cards: [] } });
  for (const fresh of [true, false]) {
    const app = await launchApp({ fresh }, f.transport);
    await app.stop();
  }
  assert.deepEqual(f.checks.map(c => [c.label, c.ok]), [[noticeLabel, true], [noticeLabel, true]]);
  assert.equal(f.calls.filter(call => call === 'installInPage').length, 2);
});

test('oracle launchApp : démarrage échoué et arrêt échoué conservent leur relevé', async () => {
  const f = noticeSession();
  f.page.addLocatorHandler = async () => { throw new Error('préparation échouée'); };
  await assert.rejects(launchApp({}, f.transport), /préparation échouée/);
  assert.equal(f.checks[0].ok, false);
  assert.equal(f.calls.at(-1)[0], 'stop');
  const broken = noticeSession({ stopError: new Error('arrêt échoué') });
  const app = await launchApp({}, broken.transport);
  await assert.rejects(app.stop(), /arrêt échoué/);
  assert.equal(broken.checks[0].ok, false);
  await stopLaunchedApps();
  assert.equal(broken.checks.length, 1);
});

test('oracle launchApp : les étapes reçoivent les sessions sans contrôle supplémentaire', async () => {
  const f = noticeSession();
  const readings = [];
  for (let i = 0; i < 2; i++) {
    const app = await launchApp({ onNoticeReading: reading => readings.push(reading) }, f.transport);
    await app.stop();
  }
  assert.equal(f.checks.length, 0);
  assert.equal(readings.length, 2);
  assert(readings.every(reading => reading.measured && reading.cards[0].text === staleNotice.text));
});

// Le document perd réellement son oracle à chaque rechargement, comme une WebView.
function reloadingSession({ linux, documents }) {
  const f = noticeSession();
  let document = 0;
  let installed = false;
  f.page.evaluate = async fn => {
    f.calls.push(fn.name);
    if (fn.name === 'installInPage') { installed = true; return true; }
    return installed ? documents[document] : null;
  };
  const refresh = () => { document++; installed = false; f.calls.push('reload'); };
  if (linux) {
    // Exerce le vrai reload du pilote Linux, y compris son usage de `this`.
    f.page.reload = WebDriverPage.prototype.reload;
    f.page.drain = async () => {};
    f.page.waitForLoadState = async () => {};
    f.page.client = { async command(method, path, body) {
      assert.deepEqual([method, path, body], ['POST', '/refresh', {}]);
      refresh();
    } };
  } else {
    f.page.reload = async function (...args) {
      assert.equal(this, f.page);
      assert.deepEqual(args, [{ waitUntil: 'domcontentloaded' }]);
      refresh();
      return 'document chargé';
    };
  }
  return f;
}

for (const linux of [false, true]) {
  for (const offender of [-1, 0, 2]) {
    test(`oracle launchApp : reload ${linux ? 'Linux' : 'CDP'}, carte bloquée dans le document ${offender}`, async () => {
      const documents = [0, 1, 2].map(index => ({ activeMs: 30_000,
        cards: index === offender ? [{ ...staleNotice, text: `document ${index}` }] : [],
      }));
      const f = reloadingSession({ linux, documents });
      const app = await launchApp({}, f.transport);
      try {
        for (let i = 0; i < 2; i++) {
          const result = await app.page.reload({ waitUntil: 'domcontentloaded' });
          assert.equal(result, linux ? undefined : 'document chargé');
          assert.equal(f.checks.length, 0);
        }
      } finally { await app.stop(); }
      await app.stop();
      assert.equal(f.checks.length, 1);
      assert.equal(f.checks[0].ok, offender === -1);
      assert.deepEqual(f.checks[0].detail.unmeasured, []);
      if (offender !== -1) assert.equal(f.checks[0].detail.offenders[0].text, `document ${offender}`);
      assert.deepEqual(f.calls, ['installInPage', 'readInPage', 'reload', 'installInPage',
        'readInPage', 'reload', 'installInPage', 'readInPage', ['stop', undefined]]);
    });
  }
}

test('oracle launchApp : les étapes reçoivent aussi les relevés précédant un reload', async () => {
  const f = reloadingSession({ linux: true, documents: [
    { activeMs: 30_000, cards: [staleNotice] }, { activeMs: 1000, cards: [] },
  ] });
  const readings = [];
  const app = await launchApp({ onNoticeReading: reading => readings.push(reading) }, f.transport);
  await app.page.reload();
  await app.stop();
  assert.equal(f.checks.length, 0);
  assert.equal(readings.length, 2);
  assert(readings.every(reading => reading.measured));
  assert.deepEqual(readings.map(reading => reading.cards), [[staleNotice], []]);
});

// domcontentloaded est déjà passé ; App et son écouteur n'arrivent qu'ensuite.
function startupPage({ mounted, timeoutError = false }) {
  return {
    locator(selector) {
      return {
        async count() { return 0; },
        async waitFor({ state, timeout }) {
          assert.equal(selector, '.bottombar-version');
          assert.equal(state, 'visible');
          if (timeoutError) {
            await new Promise(resolve => setTimeout(resolve, timeout));
            throw new Error('signal absent');
          }
          assert.equal(timeout, 60_000);
          await mounted;
        },
      };
    },
    async addLocatorHandler() {},
  };
}

test('launchApp : DOM chargé, App montée et clavier prêt seulement après 300 ms', async () => {
  let listening = false;
  let returned = false;
  const mounted = new Promise(resolve => setTimeout(() => { listening = true; resolve(); }, 300));
  const page = startupPage({ mounted });
  const launching = launchApp({}, { launch: async () => ({ page, async stop() {} }) })
    .then(app => { returned = true; return app; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(listening, false);
  assert.equal(returned, false, 'Ctrl+O serait perdu avant le montage');
  const app = await launching;
  assert.equal(listening, true);
  await app.stop();
});

test('launchApp : signal absent, erreur nommée au délai avec écran et arrêt', async () => {
  let stopped = false;
  const page = startupPage({ timeoutError: true });
  const started = Date.now();
  await assert.rejects(launchApp({}, {
    launch: async () => ({ page, async stop() { stopped = true; } }),
    readyTimeoutMs: 20,
  }), error => {
    assert.equal(error.name, 'AppReadyTimeoutError');
    assert.match(error.message, /20 ms.*bottombar-version/);
    assert.deepEqual(error.screen, { modals: [], missingMediaModal: false });
    assert.equal(error.cause.message, 'signal absent');
    return true;
  });
  assert.ok(Date.now() - started >= 20);
  assert.equal(stopped, true);
});

test('launchApp : waitReady false permet de regarder le démarrage avant App', async () => {
  const page = startupPage({ mounted: new Promise(() => {}) });
  const app = await launchApp({ waitReady: false }, { launch: async () => ({ page, async stop() {} }) });
  assert.equal(app.page, page);
  await app.stop();
});

test('nouveautés : un seul gestionnaire, fermeture tardive sans clic concurrent', async () => {
  let handler;
  let clicks = 0;
  const box = { locator: selector => {
    assert.equal(selector, '.release-notes-start');
    return { async click() { clicks++; } };
  } };
  await dismissReleaseNotes({
    locator(selector) {
      assert.ok(['.release-notes-box', '#release-check-decline'].includes(selector));
      return { async count() { return 0; } };
    },
    async addLocatorHandler(_notes, callback) { handler = callback; },
  });
  assert.equal(clicks, 0);
  await handler(box);
  assert.equal(clicks, 1);
});

test('finally du lanceur : tous les arrêts sont tentés même si un arrêt échoue', async () => {
  const stopped = [];
  trackApp({ async stop() { stopped.push('app'); throw new Error('collecteur en échec'); } });
  trackApp({ async stop() { stopped.push('vite'); } });
  await assert.rejects(stopLaunchedApps(), /Nettoyage/);
  assert.deepEqual(stopped.sort(), ['app', 'vite']);
  await stopLaunchedApps();
  assert.equal(stopped.length, 2);
});
