// état du vérificateur : journal en direct, ligne de correction, notices
// et erreurs gardés comme références, relus dans la langue active (vrai hook).
import test from 'node:test';
import assert from 'node:assert/strict';
import i18next from 'i18next';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import { presentUserMessage } from '../src/i18n/userMessage.js';
import fr from '../src/locales/fr/checker.json' with { type: 'json' };
import en from '../src/locales/en/checker.json' with { type: 'json' };
import it from '../src/locales/it/checker.json' with { type: 'json' };
const { useCommunityPackChecker } = await import('../src/components/CommunityPackChecker/useCommunityPackChecker.js');
const { formatTechnicalLog, formatDiagnosticJson } = await import('../src/components/CommunityPackChecker/communityPackExports.js');

i18next.init({ ...createTestI18n().options, lng: 'fr' });
const catalogues = { fr, en, it };
const envelope = { code: 'FILES_INVALID_LEVEL_MEASUREMENT', params: {}, detail: '_RAW_DETAIL_' };
const report = { packName: '_AUTHOR_PACK_', issues: [], audioItems: [], imageItems: [], technicalLog: ['_RAW_RUST_LINE_'] };

for (const fails of [false, true]) {
  test(fails ? 'Une réanalyse échouée écarte le rapport source' : 'Le rapport disponible après correction vient de la seconde analyse', async () => {
    const paths = [];
    const disk = await createDiskHarness({ commands: {
      analyze_community_pack: async ({ zipPath }) => {
        paths.push(zipPath);
        if (fails && zipPath === '/fixed.zip') throw envelope;
        return { ...report, packName: zipPath };
      },
      create_fixed_community_pack: async () => ({ fixedZipPath: '/fixed.zip' }),
    } });
    let checker;
    const hook = runner(() => { checker = useCommunityPackChecker(); });
    try {
      hook.render();
      await checker.analyzePath('/original.zip');
      hook.render();
      assert.equal(checker.report.packName, '/original.zip');
      await checker.fixPack();
      hook.render();
      assert.equal(checker.fixedResult.fixedZipPath, '/fixed.zip');
      assert.deepEqual(paths, ['/original.zip', '/fixed.zip']);
      if (fails) assert.equal(checker.report, null);
      else assert.equal(checker.report.packName, '/fixed.zip');
    } finally { hook.unmount(); await disk.dispose(); }
  });
}

for (const catalogue of [false, true]) {
  test(`Correction d’un son saturé : le rapport ouvert et l’export le disent encore${catalogue ? ', depuis le catalogue aussi' : ''}`, async () => {
    const sound = (filePath, status) => ({ filePath, label: 'La forêt', itemType: 'Histoire', status });
    const clipped = { category: 'audio', code: 'CHECKER_AUDIO_CLIPPED', severity: 'warning', label: 'La forêt', itemType: 'Histoire', filePath: 'avant.mp3', message: '_CLIPPED_' };
    const disk = await createDiskHarness({ commands: {
      analyze_community_pack: async ({ zipPath }) => (zipPath === '/fixed.zip'
        ? { ...report, audioItems: [sound('apres.mp3', 'ok')], audioSummary: { total: 1, ok: 1 } }
        : { ...report, issues: [clipped], audioItems: [sound('avant.mp3', 'warning')], audioSummary: { total: 1, warnings: 1 } }),
      create_fixed_community_pack: async () => ({ fixedZipPath: '/fixed.zip' }),
    } });
    let checker;
    const entry = catalogue ? { preparationId: 'p', zipPath: '/original.zip', contentToken: 'c' } : null;
    const lifetime = catalogue ? { retain: () => () => {}, beginTask: () => () => {} } : null;
    const hook = runner(() => { checker = useCommunityPackChecker(entry, lifetime); });
    try {
      hook.render();
      await checker.analyzePath('/original.zip'); hook.render();
      await checker.fixPack(); hook.render();
      assert.deepEqual(checker.report.issues.map((issue) => issue.filePath), ['apres.mp3']);
      assert.equal(formatDiagnosticJson(checker.report).includes('CHECKER_AUDIO_CLIPPED'), true);
    } finally { hook.unmount(); await disk.dispose(); }
  });
}

test('Vérificateur : journal, ligne de correction et notices suivent la langue, sans muter le rapport', async () => {
  let analyses = 0;
  const disk = await createDiskHarness({ commands: {
    analyze_community_pack: async (args) => { assert.equal(args.sourceLabel, null); analyses += 1; return structuredClone(report); },
    create_fixed_community_pack: async () => ({ fixedZipPath: '/_AUTHOR_OUT_.zip', automaticCorrectionsApplied: 1, optionalAudioSilencesFixed: 1000000 }),
  } });
  try {
    await i18next.changeLanguage('fr');
    let checker;
    const hook = runner(() => { checker = useCommunityPackChecker(); });
    hook.render();
    await checker.analyzePath('/_AUTHOR_PACK_.zip'); hook.render();
    // Progression : « ... » → « … » (correction typographique explicite), FR sinon identique.
    assert.deepEqual(checker.liveLog, ['Analyse du pack demandée…', '_RAW_RUST_LINE_', 'Analyse terminée.']);
    await checker.fixPack(null, { outputDir: '/_AUTHOR_DIR_' }); hook.render();
    assert.equal(analyses, 2);
    assert.deepEqual(checker.liveLog, ['Correction du pack demandée…', 'ZIP corrigé créé : /_AUTHOR_OUT_.zip', 'Réanalyse automatique du ZIP corrigé…', 'Analyse du ZIP corrigé…', '_RAW_RUST_LINE_', 'Analyse terminée.']);
    const stored = JSON.stringify({ ...checker.report, technicalLog: checker.report.technicalLog.length });
    // Le presse-papiers absent du banc donne le chemin d'erreur, gardé en référence.
    await checker.copyLog(); hook.render();
    const seen = [];
    for (const language of ['fr', 'en', 'it']) {
      await i18next.changeLanguage(language); hook.render();
      const t = (key, params = {}) => catalogues[language][key].replace(/{{(\w+)}}/g, (_, name) => params[name]);
      const plural = (key, count) => catalogues[language][`${key}_${new Intl.PluralRules(language).select(count)}`].replace('{{count}}', count);
      const correction = t('log.fix.applied', { automatic: plural('log.fix.automaticCount', 1), optional: plural('log.fix.optionalCount', 1000000) });
      assert.equal(formatTechnicalLog(checker.report), `_RAW_RUST_LINE_\n${correction}`);
      assert.equal(JSON.parse(formatDiagnosticJson(checker.report)).technicalLog.at(-1), correction);
      assert.deepEqual(checker.exportFeedback, { kind: 'copy', failed: true, message: t('log.copy.failed') });
      assert.equal(checker.liveLog[1], t('log.fix.created', { path: '/_AUTHOR_OUT_.zip' }));
      assert.ok(checker.liveLog.every((line) => typeof line === 'string' && !line.includes('checker:') && !line.includes('[object Object]')));
      seen.push([formatTechnicalLog(checker.report), checker.exportFeedback.message, checker.liveLog.join('\n')]);
    }
    assert.match(seen[0][0], /\[OK\] Correction appliquée : 1 automatique, 1000000 suggestions facultatives sélectionnées\./);
    for (let i = 0; i < 3; i++) { assert.notEqual(seen[0][i], seen[1][i]); assert.notEqual(seen[0][i], seen[2][i]); }
    assert.equal(JSON.stringify({ ...checker.report, technicalLog: checker.report.technicalLog.length }), stored, 'langue sans effet sur les données du rapport');
    hook.unmount();
  } finally { await disk.dispose(); await i18next.changeLanguage('fr'); }
});

test('Vérificateur : le dossier source accompagne le ZIP converti lors de l’analyse', async () => {
  const folder = '/packs/3+]Mon_histoire[by_Auteur';
  const cachedZip = '/cache/hashed.zip';
  let analysisArgs;
  const disk = await createDiskHarness({ commands: {
    path_kinds: async () => ['folder'],
    convert_folder_pack_to_zip: async ({ folderPath }) => {
      assert.equal(folderPath, folder);
      return cachedZip;
    },
    analyze_community_pack: async (args) => {
      analysisArgs = args;
      return structuredClone(report);
    },
  } });
  try {
    let checker;
    const hook = runner(() => { checker = useCommunityPackChecker(); });
    hook.render();
    await checker.analyzePath(folder); hook.render();
    assert.deepEqual(analysisArgs, {
      zipPath: cachedZip,
      sourceLabel: folder,
      preparationId: null,
      expectedContentToken: null,
    });
    assert.equal(checker.report.packName, '3+]Mon_histoire[by_Auteur');
    hook.unmount();
  } finally { await disk.dispose(); }
});

test('Vérificateur : échec de correction présenté par code et paramètres, détail brut conservé', async () => {
  const disk = await createDiskHarness({ commands: {
    analyze_community_pack: async () => structuredClone(report),
    create_fixed_community_pack: async () => { throw envelope; },
  } });
  try {
    let checker;
    const hook = runner(() => { checker = useCommunityPackChecker(); });
    hook.render();
    await checker.analyzePath('/_AUTHOR_PACK_.zip'); hook.render();
    await checker.fixPack(null, { outputDir: '/_AUTHOR_DIR_' }); hook.render();
    for (const language of ['fr', 'en', 'it']) {
      await i18next.changeLanguage(language); hook.render();
      const shown = presentUserMessage(envelope);
      assert.equal(shown.code, envelope.code); assert.notEqual(shown.code, 'UNEXPECTED_ERROR'); assert.equal(shown.fallback, false);
      assert.equal(checker.error, shown.message);
      assert.equal(checker.technicalDetail, '_RAW_DETAIL_');
      assert.equal(checker.liveLog.at(-1), catalogues[language]['log.fix.interrupted'].replace('{{message}}', shown.message));
      assert.ok(!checker.liveLog.at(-1).includes('_RAW_DETAIL_'), 'détail brut replié, jamais dans la phrase');
    }
    hook.unmount();
  } finally { await disk.dispose(); await i18next.changeLanguage('fr'); }
});

test('pack checker: an export started before a new analysis does not report on the new pack', async () => {
  let chooseFile;
  const disk = await createDiskHarness({ commands: {
    analyze_community_pack: async ({ zipPath }) => ({ ...structuredClone(report), packName: zipPath }),
    'plugin:dialog|save': () => new Promise(resolve => { chooseFile = resolve; }),
  } });
  let checker;
  const hook = runner(() => { checker = useCommunityPackChecker(); });
  try {
    hook.render();
    await checker.analyzePath('/first.zip'); hook.render();
    const target = disk.dir('first.html');
    const exporting = checker.exportReport('report');
    await checker.analyzePath('/second.zip'); hook.render();
    chooseFile(target);
    await exporting; hook.render();
    assert.match(await disk.readFile(target), /first\.zip/, 'the file asked for is still written');
    assert.equal(checker.report.packName, '/second.zip');
    assert.equal(checker.exportFeedback, null);
  } finally { hook.unmount(); await disk.dispose(); }
});
