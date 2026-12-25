import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Seule la frontière Tauri est doublée.
const tauri = `export const invoke = (...args) => globalThis.__takeInvoke(...args);
export class Channel { constructor() { globalThis.__takeChannel = this; } }`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return { url: `data:text/javascript,${encodeURIComponent(tauri)}`, shortCircuit: true };
    return next(specifier, context);
  },
});
const { cancelTake, commitTake, prepareTake, setTakePaused, startTake, stopTake, takeFileName } = await import('../src/components/RecordModal/recordingCommands.js');

test('the chosen name becomes a safe .flac file name', () => {
  assert.equal(takeFileName('mon histoire'), 'mon histoire.flac');
  assert.equal(takeFileName('  a:b/c\\d?  '), 'a_b_c_d_.flac');
  assert.equal(takeFileName('déjà.FLAC'), 'déjà.FLAC');
  assert.equal(takeFileName('x.webm'), 'x.webm.flac');
  assert.equal(takeFileName('   ', 42), 'rec_42.flac');
  assert.equal(takeFileName(undefined, 7), 'rec_7.flac');
});

test('start hands the output arguments and an event channel to the native recorder', async () => {
  const calls = [];
  globalThis.__takeInvoke = async (command, args) => { calls.push([command, args]); return { sampleRate: 48000 }; };
  const events = [];
  const result = await startTake({ workspaceDir: '/w', projectDestination: null }, (event) => events.push(event));
  assert.deepEqual(result, { sampleRate: 48000 });
  const [command, args] = calls[0];
  assert.equal(command, 'microphone_start');
  assert.equal(args.workspaceDir, '/w');
  assert.equal(args.projectDestination, null);
  assert.equal(args.onEvent, globalThis.__takeChannel);
  args.onEvent.onmessage({ kind: 'progress', samples: 480, sampleRate: 48000, silent: false });
  assert.deepEqual(events, [{ kind: 'progress', samples: 480, sampleRate: 48000, silent: false }]);
});

test('stop and commit call the native commands and return their payload', async () => {
  const calls = [];
  globalThis.__takeInvoke = async (command, args) => { calls.push([command, args]); return `${command}-ok`; };
  assert.equal(await stopTake(), 'microphone_stop-ok');
  assert.equal(await commitTake('conte.flac'), 'microphone_commit-ok');
  assert.equal(await prepareTake(), 'microphone_prepare-ok');
  assert.deepEqual(calls, [['microphone_stop', undefined], ['microphone_commit', { fileName: 'conte.flac' }], ['microphone_prepare', undefined]]);
});

test('pause and resume are one command with the wanted state', async () => {
  const calls = [];
  globalThis.__takeInvoke = async (command, args) => { calls.push([command, args]); };
  await setTakePaused(true);
  await setTakePaused(false);
  assert.deepEqual(calls, [['microphone_set_paused', { paused: true }], ['microphone_set_paused', { paused: false }]]);
});

test('cancelling never throws, even if the engine refuses', async () => {
  globalThis.__takeInvoke = async () => { throw new Error('indisponible'); };
  assert.equal(await cancelTake(), undefined);
});
