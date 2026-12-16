import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';

import { runner } from './reactHookDriver.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

// Seuls le runtime JSX et la frontière Tauri sont doublés : l'avis de production est rendu tel quel.
const jsxRuntime = 'export const Fragment = "fragment"; export function jsx(type, props, key) { return { type, props, key }; } export const jsxs = jsx;';
const tauri = 'export const invoke = (...args) => globalThis.__recoveryInvoke(...args);';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react/jsx-runtime') return { url: `data:text/javascript,${encodeURIComponent(jsxRuntime)}`, shortCircuit: true };
    if (specifier === '@tauri-apps/api/core') return { url: `data:text/javascript,${encodeURIComponent(tauri)}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      return {
        format: 'module', shortCircuit: true,
        source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code,
      };
    }
    return next(url, context);
  },
});

const { default: i18next } = await import('i18next');
const resources = createTestI18n().options.resources;
await i18next.init({ lng: 'fr', resources, initAsync: false, keySeparator: false, interpolation: { escapeValue: false } });
const { RecordingRecoveryNotice } = await import('../src/components/RecordingRecovery/RecordingRecoveryNotice.jsx');
const { NotificationToast } = await import('../src/components/common/NotificationToast.jsx');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function mount(answer) {
  const calls = [];
  globalThis.__recoveryInvoke = async (command, args) => { calls.push([command, args]); return answer; };
  const view = runner(() => RecordingRecoveryNotice());
  view.render();
  view.flush();
  await settle();
  return { calls, view, tree: view.render() };
}

test('asks the engine once for the launch recovery report and shows nothing when it is empty', async () => {
  const { calls, view, tree } = await mount({ recovered: [], unreadable: [], failed: [] });
  assert.equal(tree, null);
  assert.deepEqual(calls.map(([command]) => command), ['microphone_recovery_notice']);
  view.render();
  view.flush();
  await settle();
  assert.equal(calls.length, 1, 'une seule demande par lancement');
});

test('names every recovered recording, with the project folder that keeps it', async () => {
  const { tree } = await mount({
    recovered: [
      { name: 'conte.flac', path: '/w/enregistrements/conte.flac', folder: null },
      { name: 'nuit.flac', path: '/w/enregistrements/Azuro/nuit.flac', folder: 'Azuro' },
    ],
    unreadable: [],
    failed: [],
  });
  assert.equal(tree.type, NotificationToast);
  assert.equal(tree.props.severity, 'info');
  assert.equal(tree.props.autoCloseMs, undefined, 'la récupération complète utilise les 6 s du composant commun');
  assert.equal(tree.props.title, '2 enregistrements interrompus ont été récupérés');
  assert.deepEqual(tree.props.detail.split('\n'), [
    'conte.flac est dans le dossier des enregistrements.',
    'nuit.flac est dans les enregistrements du projet « Azuro ».',
  ]);
});

test('a take kept in the application folder says where it is', async () => {
  const { tree } = await mount({
    recovered: [{ name: 'conte.flac', path: '/data/rec/conte.flac', folder: null, inApp: true, dir: '/data/rec' }],
    unreadable: [],
    failed: [],
  });
  assert.equal(tree.props.detail, 'conte.flac est gardé dans le dossier de l’application : /data/rec');
});

test('a single recovery, an unreadable backup and a failure are each told plainly', async () => {
  const { tree } = await mount({
    recovered: [{ name: 'conte.flac', path: '/w/enregistrements/conte.flac', folder: null }],
    unreadable: ['.prise-x.ssrec'],
    failed: [{ name: '.prise-y.ssrec', message: { code: 'AUDIO_RECORDING_FINISH_NO_SPACE', params: {} } }],
  });
  assert.equal(tree.props.title, 'Un enregistrement interrompu a été récupéré');
  const lines = tree.props.detail.split('\n');
  assert.equal(lines[1], 'Une sauvegarde d’enregistrement illisible a été mise de côté.');
  assert.match(lines[2], /^Sauvegarde \.prise-y\.ssrec : Pas assez d’espace disque pour terminer l’enregistrement/);
  // N5 : reprise partielle = avertissement ; croix au libellé commun, sans action qui la double.
  assert.equal(tree.props.severity, 'warning');
  assert.equal(tree.props.autoCloseMs, undefined, 'la gravité warning conserve la fermeture manuelle commune');
  assert.equal(tree.props.closeLabel, undefined);
  assert.equal(tree.props.onAction, undefined);
});

test('without any recovered recording the notice says that one could not be recovered', async () => {
  const { tree } = await mount({ recovered: [], unreadable: ['.prise-x.ssrec'], failed: [] });
  assert.equal(tree.props.title, 'Un enregistrement interrompu n’a pas pu être récupéré');
  assert.equal(tree.props.severity, 'error');
  assert.equal(tree.props.autoCloseMs, undefined);
  const several = await mount({
    recovered: [],
    unreadable: ['.prise-x.ssrec'],
    failed: [{ name: '.prise-y.ssrec', message: { code: 'AUDIO_RECORDING_FINISH_NO_SPACE', params: {} } }],
  });
  assert.equal(several.tree.props.title, '2 enregistrements interrompus n’ont pas pu être récupérés');
});

test('a failing report command never breaks the app', async () => {
  globalThis.__recoveryInvoke = async () => { throw new Error('indisponible'); };
  const view = runner(() => RecordingRecoveryNotice());
  view.render();
  view.flush();
  await settle();
  assert.equal(view.render(), null);
});
