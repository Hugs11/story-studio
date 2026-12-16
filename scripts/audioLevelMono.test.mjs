// Compatibilité mono : verdict de la pastille, priorités, textes dans les trois langues,
// rapport de génération (pas de « gain +0,0 », avis mono en tête) et bilan d'envoi vers la Lunii.
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createServer } from './viteTestServer.mjs';
import react from '@vitejs/plugin-react';
import {
  audioLevelMark, audioLevelMessage, createAudioLevelWatcher, isMonoErrorNotice, isMonoNotice, pickAudioVerdict,
  NOTICE_MONO_CANCELLATION, NOTICE_MONO_DROPOUTS, NOTICE_MONO_VANISHES, NOTICE_MONO_FOLDED, NOTICE_NEAR_MUTE_BOOST, NOTICE_STRONG_LIMITING,
} from '../src/store/audioLevelNotice.js';
import { sendReport } from '../src/store/catalogue/luniiSend.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('pickAudioVerdict : FOLDED/VANISHES/DROPOUTS > silencieux > presque muet > CANCELLATION > forte limitation', () => {
  const report = (extra) => ({ silent: false, notice: null, monoNotice: null, ...extra });
  assert.equal(pickAudioVerdict({ monoNotice: NOTICE_MONO_FOLDED, notice: null }), NOTICE_MONO_FOLDED);
  assert.equal(pickAudioVerdict({ monoNotice: NOTICE_MONO_FOLDED, notice: NOTICE_NEAR_MUTE_BOOST }), NOTICE_MONO_FOLDED);
  assert.equal(pickAudioVerdict(null), null);
  assert.equal(pickAudioVerdict(report({})), null);
  // Les canaux qui s'annulent expliquent le faible niveau : ils passent avant les avis de niveau.
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_VANISHES, silent: true })), NOTICE_MONO_VANISHES);
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_VANISHES, notice: NOTICE_NEAR_MUTE_BOOST })), NOTICE_MONO_VANISHES);
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_DROPOUTS, notice: NOTICE_NEAR_MUTE_BOOST })), NOTICE_MONO_DROPOUTS);
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_VANISHES })), NOTICE_MONO_VANISHES);
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_DROPOUTS })), NOTICE_MONO_DROPOUTS);
  // VANISHES avant DROPOUTS : un seul avis mono à la fois côté Rust, mais l'ordre est celui du plan.
  assert.equal(pickAudioVerdict(report({ silent: true })), 'silent');
  assert.equal(pickAudioVerdict(report({ silent: true, notice: NOTICE_NEAR_MUTE_BOOST })), 'silent');
  assert.equal(pickAudioVerdict(report({ notice: NOTICE_NEAR_MUTE_BOOST, monoNotice: NOTICE_MONO_CANCELLATION })), NOTICE_NEAR_MUTE_BOOST);
  assert.equal(pickAudioVerdict(report({ notice: NOTICE_STRONG_LIMITING, monoNotice: NOTICE_MONO_CANCELLATION })), NOTICE_MONO_CANCELLATION);
  assert.equal(pickAudioVerdict(report({ monoNotice: NOTICE_MONO_CANCELLATION })), NOTICE_MONO_CANCELLATION);
  assert.equal(pickAudioVerdict(report({ notice: NOTICE_STRONG_LIMITING })), NOTICE_STRONG_LIMITING);
});

test('les avis mono se montrent avec ou sans harmonisation ; « fort limiteur » reste masqué sans harmonisation', () => {
  for (const code of [NOTICE_MONO_FOLDED, NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS, NOTICE_MONO_CANCELLATION]) {
    for (const harmonize of [true, false]) {
      assert.deepEqual(audioLevelMark(code, harmonize), { code, harmonizeOff: false }, `${code} ${harmonize}`);
    }
  }
  assert.equal(audioLevelMark(NOTICE_STRONG_LIMITING, false), null);
  assert.equal(isMonoNotice(NOTICE_MONO_FOLDED), true);
  assert.equal(isMonoErrorNotice(NOTICE_MONO_FOLDED), false);
  assert.equal(isMonoNotice(NOTICE_MONO_CANCELLATION), true);
  assert.equal(isMonoNotice(NOTICE_NEAR_MUTE_BOOST), false);
  assert.equal(isMonoErrorNotice(NOTICE_MONO_VANISHES), true);
  assert.equal(isMonoErrorNotice(NOTICE_MONO_DROPOUTS), true);
  assert.equal(isMonoErrorNotice(NOTICE_MONO_CANCELLATION), false);
});

test('le watcher rend le verdict choisi par pickAudioVerdict', async () => {
  const seen = [];
  const watcher = createAudioLevelWatcher({
    measure: async () => ({ silent: true, notice: null, monoNotice: NOTICE_MONO_VANISHES }),
    onVerdict: (verdict) => seen.push(verdict),
  });
  watcher.start('/a.wav');
  await tick(); await tick();
  assert.deepEqual(seen, [null, NOTICE_MONO_VANISHES]);
});

test('textes de la pastille et du rapport : une clé par avis, trois langues, repère rouge pour VANISHES et DROPOUTS', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { I18nextProvider } = await import('react-i18next');
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const { presentUserMessage } = await server.ssrLoadModule('/src/i18n/userMessage.js');
    const { AudioLevelMark } = await server.ssrLoadModule('/src/components/editors/AudioLevelMark.jsx');
    const keys = { [NOTICE_MONO_FOLDED]: 'monoFolded', [NOTICE_MONO_VANISHES]: 'monoVanishes', [NOTICE_MONO_DROPOUTS]: 'monoDropouts', [NOTICE_MONO_CANCELLATION]: 'monoCancellation' };
    const seen = new Set();
    for (const language of ['fr', 'en', 'it']) {
      const engine = initializeI18n(language);
      const t = engine.t.bind(engine);
      const proposed = presentUserMessage({ code: 'CHECKER_MONO_FOLD_PROPOSED', params: { label: 'Titre' } }, { t, language }).message;
      assert.ok(proposed.includes('Titre'));
      assert.match(proposed, { fr: /inversera/, en: /will invert/, it: /invertirà/ }[language], 'le vérificateur propose la correction au futur');
      for (const [code, key] of Object.entries(keys)) {
        const mark = audioLevelMessage({ code, harmonizeOff: false }, 'Titre', t);
        assert.equal(mark, t(`tree:audio.level.${key}`, { label: 'Titre' }));
        assert.ok(mark.includes('Titre'), `${language} ${code}`);
        assert.notEqual(mark, `tree:audio.level.${key}`, 'la clé existe');
        const report = presentUserMessage({ code, params: { label: 'Titre' } }, { t, language }).message;
        assert.ok(report.includes('Titre'), `${language} ${code} rapport`);
        assert.notEqual(report, mark, 'la pastille annonce, le rapport décrit');
        seen.add(mark); seen.add(report);
        const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: engine }, React.createElement(AudioLevelMark, { mark: { code, harmonizeOff: false }, label: 'Titre' })));
        assert.match(html, new RegExp(`data-level-notice="${code}"`));
        assert.equal(/data-level-severity="error"/.test(html), [NOTICE_MONO_VANISHES, NOTICE_MONO_DROPOUTS].includes(code), `${code} sévérité`);
      }
    }
    assert.equal(seen.size, 24, 'quatre avis distincts par rapport et par pastille, dans trois langues');
  } finally { await server.close(); }
});

test('rapport de production : les avis mono passent en tête et ne montrent aucune mesure de niveau', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { I18nextProvider } = await import('react-i18next');
  const server = await createServer({ configFile: false, plugins: [react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  try {
    const { initializeI18n } = await server.ssrLoadModule('/src/i18n/index.js');
    const engine = initializeI18n('fr');
    const { ProductionReport } = await server.ssrLoadModule('/src/components/production/ProductionReport.jsx');
    const { PRODUCTION_STATUS } = await server.ssrLoadModule('/src/store/production/productionReport.js');
    const warning = (code, extra = {}) => ({
      code, role: code, label: 'Titre', message: JSON.stringify({ code, params: { label: 'Titre' } }),
      initialIntegratedLufs: null, finalIntegratedLufs: null, gainDb: 0, expectedLimitingDb: 0, ...extra,
    });
    const warnings = [
      warning('AUDIO_STRONG_LIMITING', { initialIntegratedLufs: -30, finalIntegratedLufs: -14, gainDb: 16, expectedLimitingDb: 7 }),
      warning('AUDIO_MONO_FOLDED'),
      warning('AUDIO_MONO_VANISHES'),
      warning('AUDIO_MONO_CANCELLATION'),
    ];
    const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: engine },
      React.createElement(ProductionReport, {
        report: {
          status: PRODUCTION_STATUS.SUCCEEDED, statusLabel: 'Terminé', progress: { lines: [], count: 0, note: null },
          cancel: { available: false, requested: false }, result: { zipPath: '/sorties/pack.zip', warnings },
          problem: null, gates: { entries: [], note: null, notice: null },
        },
      })));
    const text = html.replace(/<[^>]+>/g, ' ').replaceAll('&#x27;', "'");
    assert.ok(text.indexOf('presque inaudible') >= 0, 'avis VANISHES présent');
    assert.ok(text.indexOf('presque inaudible') < text.indexOf('forte limitation'), 'les avis mono viennent avant ceux de niveau');
    assert.ok(text.indexOf('perd nettement du volume') < text.indexOf('forte limitation'));
    assert.doesNotMatch(text, /gain \+0[.,]0/i, 'aucune mesure de niveau à zéro pour un avis mono');
  } finally { await server.close(); }
});

test('bilan d\'envoi : les avis des histoires envoyées sont rendus, jamais ceux d\'une histoire refusée', () => {
  const context = {
    operationId: 'op', deviceId: 'd', deviceName: 'Lunii', startPosition: 1, queueEntryId: null,
    entries: [{ exemplarId: 'x-x', ficheId: 'x', title: 'X' }, { exemplarId: 'y-x', ficheId: 'y', title: 'Y' }],
  };
  const notice = { code: 'AUDIO_MONO_VANISHES', params: { label: 'Écran 1' } };
  const snapshot = (stories) => ({ operationId: 'op', operationKind: 'luniiSend', status: 'success', result: { stories } });
  const sent = sendReport(context, snapshot([
    { exemplarId: 'x-x', step: 'done', progress: 100, reason: null, notices: [notice] },
    { exemplarId: 'y-x', step: 'done', progress: 100, reason: null },
  ]));
  assert.deepEqual(sent.notices.map((entry) => [entry.title, entry.notice.code]), [['X', 'AUDIO_MONO_VANISHES']]);
  assert.equal(sent.warning, false, 'un avis de son n\'est pas un avertissement de fin d\'envoi');
  const without = sendReport(context, snapshot([{ exemplarId: 'x-x', step: 'done', progress: 100, reason: null }]));
  assert.deepEqual(without.notices, []);
  const refused = sendReport(context, snapshot([{ exemplarId: 'x-x', step: 'refused', progress: 0, reason: { code: 'STORYTELLER_SOUND_UNREADABLE_UNNAMED', params: {} }, notices: [notice] }]));
  assert.deepEqual(refused.notices, []);
});
