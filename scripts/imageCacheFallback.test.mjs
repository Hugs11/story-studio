import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

// Doubles des modules natifs : seul l'ordre écriture du cache / avertissement est observé.
const stub = source => `data:text/javascript,${encodeURIComponent(source)}`;
const stubs = {
  '@tauri-apps/plugin-fs': stub(`
    export async function mkdir() {}
    export async function writeFile(path) { globalThis.__textImage.events.push('write:' + path); if (globalThis.__textImage.failCache && path.startsWith('/cache')) throw new Error('disk full'); }`),
  '@tauri-apps/api/path': stub(`
    export async function appCacheDir() { return '/cache'; }
    export async function join(...parts) { return parts.join('/'); }`),
  '../../store/projectMediaOutput': stub(`
    export function beginProjectMediaOutput() {
      return { async directory() { throw new Error('destination inaccessible'); }, release() {} };
    }`),
  '../../utils/logger': stub('export const logger = { warn() {}, info() {}, error() {} };'),
  './drawTextImage': stub('export const TEXT_IMG_W = 1; export const TEXT_IMG_H = 1; export function drawTextImage() {}'),
};
registerHooks({
  resolve(specifier, context, next) {
    if (stubs[specifier] && context.parentURL?.includes('/TextImageGenerator/')) return { url: stubs[specifier], shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL) for (const extension of ['.js', '.jsx']) {
      if (existsSync(new URL(specifier + extension, context.parentURL))) return next(specifier + extension, context);
    }
    return next(specifier, context);
  },
});
globalThis.document = {
  createElement: () => ({ getContext: () => ({}), toBlob: done => done({ arrayBuffer: async () => new ArrayBuffer(1) }) }),
};
const { generateTextImage } = await import('../src/components/TextImageGenerator/generateTextImage.js');

function storage() {
  const state = { events: [], failCache: false };
  globalThis.__textImage = state;
  return { state, mediaStorage: { root: '/projet', onFallback: () => state.events.push('fallback') } };
}

test('image conservée en cache : l’avertissement suit une écriture réussie dans le cache', async () => {
  const { state, mediaStorage } = storage();
  const path = await generateTextImage('Pluie', '/projet', { filename: 'a.png', mediaStorage });
  assert.equal(path, '/cache/story_studio_images/a.png');
  assert.deepEqual(state.events, ['write:/cache/story_studio_images/a.png', 'fallback']);
});

test('N5b : l’avertissement porte l’époque du projet capturée au départ du lot', async () => {
  const { state } = storage();
  const received = [];
  const mediaStorage = { root: '/projet', projectEpoch: 3, onFallback: epoch => received.push(epoch) };
  await generateTextImage('Pluie', '/projet', { filename: 'a.png', mediaStorage });
  assert.deepEqual(received, [3]);
  assert.deepEqual(state.events, ['write:/cache/story_studio_images/a.png']);
});

test('échec du cache : l’erreur remonte à la génération, sans avertissement d’image conservée', async () => {
  const { state, mediaStorage } = storage();
  state.failCache = true;
  await assert.rejects(generateTextImage('Pluie', '/projet', { filename: 'a.png', mediaStorage }), /disk full/);
  assert.deepEqual(state.events, ['write:/cache/story_studio_images/a.png']);
});
