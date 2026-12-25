import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';

import { runner } from './reactHookDriver.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

// Doublés : le runtime JSX, les commandes natives, le contexte projet, le lecteur audio natif (routage,
// arbitre) et les composants d'habillage. La machine d'états de la modale est celle de production.
const jsxRuntime = 'export const Fragment = "fragment"; export function jsx(type, props, key) { return { type, props, key }; } export const jsxs = jsx;';
const stubs = new Map([
  ['/ProjectContext', 'export function useProjectContext() { return { mediaStorage: null }; }'],
  ['/useEscapeKey', 'export function useEscapeKey(_enabled, handler) { globalThis.__flow.escape = handler; }'],
  ['/LucideLocal', 'export const Mic = "mic";'],
  ['/common/Button', 'export const Button = "button";'],
  ['/common/Dialog', 'export const Dialog = "dialog";'],
  ['/projectMediaOutput', 'export function beginProjectMediaOutput() { return { arguments: async () => ({ workspaceDir: "/w", projectDestination: null }), release() { globalThis.__flow.releases += 1; } }; }'],
  ['/transportRouting', 'export const USAGE_RECORDING = "recording"; export function createRoutedAudioPlayer(...a) { return globalThis.__flow.createPlayer(...a); }'],
  ['/playbackArbiter', 'export const playbackArbiter = { stopAll: (...a) => globalThis.__flow.stopAll(...a) };'],
  ['/nativeTransport', 'export function describeAudioError(e) { return String(e?.detail ?? e?.message ?? e); }'],
  ['/recordingCommands', `const f = () => globalThis.__flow;
export const prepareTake = (...a) => f().prepare(...a);
export const startTake = (...a) => f().start(...a);
export const stopTake = (...a) => f().stop(...a);
export const setTakePaused = (...a) => f().setPaused(...a);
export const cancelTake = (...a) => { f().cancels += 1; f().order.push('cancel'); return Promise.resolve(); };
export const commitTake = (...a) => f().commit(...a);
export const takeFileName = (name) => name + '.flac';`],
]);
const data = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react/jsx-runtime') return { url: data(jsxRuntime), shortCircuit: true };
    for (const [suffix, source] of stubs) {
      if (specifier.endsWith(suffix) && context.parentURL?.includes('/RecordModal')) return { url: data(source), shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      return { format: 'module', shortCircuit: true, source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code };
    }
    return next(url, context);
  },
});

const { default: i18next } = await import('i18next');
await i18next.init({ lng: 'fr', resources: createTestI18n().options.resources, initAsync: false, keySeparator: false, interpolation: { escapeValue: false } });
const { RecordModal } = await import('../src/components/RecordModal/RecordModal.jsx');

const settle = () => new Promise((resolve) => setImmediate(resolve));
function flatten(node) {
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (!node || typeof node !== 'object' || !node.props) return [];
  return [node, ...flatten(node.props.children)];
}
function text(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return text(node.props?.children);
}

// Lecteur natif simulé : chaque geste est noté dans `flow.order` ; la libération se résout au tour
// suivant, comme la réponse d'`audio_output_unload`.
function fakePlayer(flow, usage, source, options) {
  const player = {
    usage, source, options, paused: true, currentTime: 0, error: null, plays: 0, destroyed: false,
    play() { player.plays += 1; flow.order.push('play'); player.paused = false; player.onplay?.(); return Promise.resolve(); },
    pause() { flow.order.push('pause'); player.paused = true; player.onpause?.(); return Promise.resolve(); },
    destroy() {
      player.destroyed = true;
      flow.order.push('destroy');
      return settle().then(() => { flow.order.push('released'); });
    },
  };
  flow.players.push(player);
  return player;
}

function mount(overrides = {}, props = {}) {
  const flow = {
    cancels: 0, releases: 0, saved: [], closed: 0, events: null, players: [], order: [],
    prepare: async () => {},
    start: async (args, onEvent) => { flow.order.push('start'); flow.events = onEvent; return { sampleRate: 48000 }; },
    stop: async () => ({ path: '/w/enregistrements/.prise-x.apercu.flac', samples: 96000, sampleRate: 48000, interruption: null }),
    setPaused: async (paused) => { flow.order.push(paused ? 'pause-take' : 'resume-take'); },
    commit: async (name) => { flow.order.push('commit'); return `/w/enregistrements/${name}`; },
    createPlayer: (...a) => fakePlayer(flow, ...a),
    stopAll: () => { flow.order.push('stopAll'); },
    ...overrides,
  };
  globalThis.__flow = flow;
  const view = runner(() => RecordModal({ workspaceDir: '/w', onSaved: (path) => flow.saved.push(path), onClose: () => { flow.closed += 1; }, ...props }));
  const ui = {
    flow, view,
    async refresh() { await settle(); view.flush(); await settle(); ui.tree = view.render(); view.flush(); return ui.tree; },
    nodes: () => flatten(ui.tree),
    button: (label) => ui.nodes().find((node) => node.type === 'button' && text(node) === label),
    hints: () => ui.nodes().filter((node) => node.props?.className === 'record-hint').map(text),
  };
  ui.tree = view.render();
  return ui;
}

async function reachPreview(ui) {
  await ui.refresh();
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  await ui.refresh();
  ui.button('⏹ Arrêter').props.onClick();
  await ui.refresh();
  assert.ok(ui.button('✓ Utiliser'), 'aperçu affiché');
}

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
test.afterEach(() => mock.timers.reset());

test('the microphone is checked before the countdown, then the take starts and is previewed', async () => {
  const order = [];
  const ui = mount({
    prepare: async () => { order.push('prepare'); },
    start: async (args, onEvent) => { order.push('start'); ui.flow.events = onEvent; },
  });
  await ui.refresh();
  assert.deepEqual(order, ['prepare']);
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  await ui.refresh();
  assert.deepEqual(order, ['prepare', 'start']);
  ui.flow.events({ kind: 'progress', samples: 96000, sampleRate: 48000, silent: false });
  await ui.refresh();
  assert.ok(ui.nodes().some((node) => node.props?.className === 'record-timer' && text(node) === '00:02'));
  ui.button('⏹ Arrêter').props.onClick();
  await ui.refresh();
  assert.ok(ui.hints().includes('Durée : 00:02'));
});

test('the keyboard enters the window and stays in it, so no tool below can replace the take', async () => {
  const ui = mount();
  const box = () => ui.nodes().find((node) => String(node.props?.className).includes('record-modal')).props;
  const focused = [];
  box().ref.current = { contains: () => false, focus: () => focused.push('box') };
  globalThis.document = { activeElement: {} };
  try {
    await reachPreview(ui);
    assert.ok(focused.length > 0);
    assert.equal(box().tabIndex, -1);
    const [first, last] = ['first', 'last'].map((name) => ({ focus: () => focused.push(name) }));
    const tab = (target, shiftKey = false) => {
      let prevented = false;
      box().onKeyDown({ key: 'Tab', shiftKey, target, currentTarget: { querySelectorAll: () => [first, last] }, preventDefault: () => { prevented = true; } });
      return prevented && focused.at(-1);
    };
    assert.equal(tab(last), 'first');
    assert.equal(tab(first, true), 'last');
    assert.equal(tab(first), false);
  } finally { delete globalThis.document; }
});

test('silence takes precedence over clipping and clears with the next clean progress', async () => {
  const ui = mount();
  await ui.refresh();
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  await ui.refresh();
  const statuses = () => ui.nodes().filter((node) => node.props?.className === 'record-hint' && node.props?.role === 'status').map(text);

  ui.flow.events({ kind: 'progress', samples: 96000, sampleRate: 48000, silent: true, clipping: false });
  await ui.refresh();
  assert.deepEqual(statuses(), ['Aucun son ne vient du micro. Vérifie qu’il n’est pas coupé et que Story Studio a le droit de l’utiliser.']);

  ui.flow.events({ kind: 'progress', samples: 108000, sampleRate: 48000, silent: true, clipping: true });
  await ui.refresh();
  assert.deepEqual(statuses(), ['Aucun son ne vient du micro. Vérifie qu’il n’est pas coupé et que Story Studio a le droit de l’utiliser.']);

  ui.flow.events({ kind: 'progress', samples: 132000, sampleRate: 48000, silent: false, clipping: true });
  await ui.refresh();
  assert.deepEqual(statuses(), ['Le son est saturé : baisse le volume d’entrée du micro dans les réglages du système.']);

  ui.flow.events({ kind: 'progress', samples: 156000, sampleRate: 48000, silent: false, clipping: false });
  await ui.refresh();
  assert.deepEqual(statuses(), []);
});

test('a refused microphone shows its message and never starts', async () => {
  let started = false;
  const ui = mount({
    prepare: async () => { throw { code: 'AUDIO_MICROPHONE_PERMISSION_DENIED', params: {} }; },
    start: async () => { started = true; },
  });
  await ui.refresh();
  assert.ok(ui.hints().some((hint) => /^Impossible d’accéder au micro/.test(hint)));
  mock.timers.tick(5000);
  await ui.refresh();
  assert.equal(started, false);
});

test('a failed “Utiliser” goes back to the preview with the message and never cancels the take', async () => {
  let attempts = 0;
  const ui = mount({
    commit: async (name) => {
      attempts += 1;
      if (attempts === 1) throw { code: 'AUDIO_RECORDING_NAME_EXHAUSTED', params: { directory: 'x' } };
      return `/w/enregistrements/${name}`;
    },
  });
  await reachPreview(ui);
  ui.button('✓ Utiliser').props.onClick();
  await ui.refresh();
  assert.ok(ui.button('✓ Utiliser'), 'toujours en aperçu');
  assert.ok(ui.nodes().some((node) => node.props?.role === 'alert' && /Écriture du fichier impossible/.test(text(node))));
  assert.equal(ui.flow.cancels, 0, 'la prise n’est jamais annulée après un commit raté');
  assert.equal(ui.flow.releases, 0, 'le dossier du projet reste réservé tant que la prise attend');
  assert.deepEqual(ui.flow.saved, []);
  ui.button('✓ Utiliser').props.onClick();
  await ui.refresh();
  assert.equal(ui.flow.saved.length, 1);
  assert.equal(ui.flow.releases, 1, 'la réservation est rendue une fois la prise nommée');
});

test('a double click on “Utiliser” commits once', async () => {
  let commits = 0;
  const ui = mount({ commit: async (name) => { commits += 1; await settle(); return `/w/${name}`; } });
  await reachPreview(ui);
  const click = ui.button('✓ Utiliser').props.onClick;
  click();
  click();
  await ui.refresh();
  assert.equal(commits, 1);
  assert.equal(ui.flow.saved.length, 1);
});

test('closing while the take is being finished discards it and never reports a save', async () => {
  let release;
  const ui = mount({ stop: () => new Promise((resolve) => { release = resolve; }) });
  await ui.refresh();
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  await ui.refresh();
  ui.button('⏹ Arrêter').props.onClick();
  await ui.refresh();
  const close = ui.nodes().find((node) => node.type === 'button' && text(node) === '×');
  close.props.onClick();
  assert.equal(ui.flow.cancels, 1);
  assert.equal(ui.flow.closed, 1);
  release({ path: '/w/.prise-x.apercu.flac', samples: 1, sampleRate: 48000, interruption: null });
  await ui.refresh();
  assert.deepEqual(ui.flow.saved, []);
});

test('an interruption reported by the engine stops the take once, even after a manual stop', async () => {
  let stops = 0;
  const ui = mount({ stop: async () => { stops += 1; return { path: '/w/.prise-x.apercu.flac', samples: 48000, sampleRate: 48000, interruption: { code: 'AUDIO_MICROPHONE_DISCONNECTED', params: {} } }; } });
  await ui.refresh();
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  ui.flow.events({ kind: 'interrupted', message: { code: 'AUDIO_MICROPHONE_DISCONNECTED', params: {} } });
  ui.flow.events({ kind: 'interrupted', message: { code: 'AUDIO_MICROPHONE_DISCONNECTED', params: {} } });
  await ui.refresh();
  assert.equal(stops, 1);
  assert.ok(ui.hints().some((hint) => /débranché/.test(hint)), 'le message de l’interruption est montré');
});

async function countdownToRecording(ui) {
  for (let second = 0; second < 3; second += 1) { mock.timers.tick(1000); await ui.refresh(); }
  await ui.refresh();
}

test('a take is paused and resumed in place, without a new countdown', async () => {
  const ui = mount();
  await ui.refresh();
  await countdownToRecording(ui);
  const pulse = () => ui.nodes().find((node) => node.props?.className?.startsWith('record-pulse')).props.className;
  ui.flow.events({ kind: 'progress', samples: 96000, sampleRate: 48000, silent: false, clipping: true });
  ui.flow.order.length = 0;
  await ui.refresh();
  const pause = ui.button('⏸ Pause').props.onClick;
  // Double clic : le second clic ne reprend pas ce que le premier vient de mettre en pause.
  pause({ detail: 1 });
  pause({ detail: 2 });
  await ui.refresh();
  ui.button('▶ Reprendre').props.onClick({ detail: 2 });
  await ui.refresh();
  assert.deepEqual(ui.flow.order, ['pause-take']);
  assert.deepEqual(ui.hints(), ['Enregistrement en pause'], 'la saturation d’avant la pause n’est plus signalée');
  assert.equal(pulse(), 'record-pulse is-paused');
  assert.ok(ui.nodes().some((node) => node.props?.className === 'record-timer' && text(node) === '00:02'));
  assert.ok(ui.button('⏹ Arrêter'));

  ui.button('▶ Reprendre').props.onClick({ detail: 1 });
  await ui.refresh();
  assert.deepEqual(ui.flow.order, ['pause-take', 'resume-take']);
  assert.equal(pulse(), 'record-pulse');
  assert.ok(!ui.hints().includes('Enregistrement en pause'));
  assert.equal(ui.flow.cancels, 0);
});

test('the discard question keeps a paused take paused, and stopping gives the usual preview', async () => {
  const ui = mount();
  await ui.refresh();
  await countdownToRecording(ui);
  ui.flow.events({ kind: 'progress', samples: 480000, sampleRate: 48000, silent: false, clipping: false });
  await ui.refresh();
  ui.button('⏸ Pause').props.onClick();
  await ui.refresh();
  ui.flow.order.length = 0;
  ui.flow.escape();
  await ui.refresh();
  const question = ui.nodes().find((node) => node.type === 'dialog');
  assert.equal(question.props.entry.dialog.message, 'Durée : 00:10');
  question.props.onAction('keep');
  await ui.refresh();
  assert.ok(ui.hints().includes('Enregistrement en pause'));
  assert.deepEqual(ui.flow.order, []);
  ui.button('⏹ Arrêter').props.onClick();
  await ui.refresh();
  assert.ok(ui.button('✓ Utiliser'));
});

test('a refused pause changes nothing, and a pause answered after the stop is ignored', async () => {
  let answer;
  const ui = mount({ setPaused: async () => { throw { code: 'AUDIO_MICROPHONE_NOT_RECORDING', params: {} }; } });
  await ui.refresh();
  await countdownToRecording(ui);
  ui.button('⏸ Pause').props.onClick();
  await ui.refresh();
  assert.ok(ui.button('⏸ Pause'), 'toujours en enregistrement');
  ui.flow.setPaused = () => new Promise((resolve) => { answer = resolve; });
  ui.button('⏸ Pause').props.onClick();
  ui.button('⏹ Arrêter').props.onClick();
  answer();
  await ui.refresh();
  assert.ok(ui.button('✓ Utiliser'), 'la prise finie est là');
  assert.equal(ui.flow.cancels, 0);
});

test('the take is previewed by the native engine: play, pause, resume and position shown', async () => {
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  assert.equal(ui.flow.players.length, 1);
  const [player] = ui.flow.players;
  assert.equal(player.usage, 'recording', 'usage routé vers le transport natif');
  assert.deepEqual(player.source, { path: '/w/enregistrements/.prise-x.apercu.flac' }, 'le FLAC est lu par son chemin, sans URL blob');
  assert.equal(player.options.durationSeconds, 2);
  player.currentTime = 1.4;
  player.ontimeupdate();
  await ui.refresh();
  assert.ok(ui.hints().includes('Lecture : 00:01 / 00:02'));
  ui.button('⏸ Pause').props.onClick();
  await ui.refresh();
  assert.ok(ui.hints().includes('En pause à 00:01'));
  ui.button('▶ Reprendre').props.onClick();
  await ui.refresh();
  assert.equal(ui.flow.players.length, 1, 'la reprise garde le même lecteur');
  assert.equal(player.plays, 2);
  player.onended();
  await ui.refresh();
  assert.ok(ui.hints().includes('Lecture terminée'));
  assert.equal(player.destroyed, true, 'la fin de lecture libère le lecteur');
});

test('a gesture cancelled without sound makes the listen button available again', async () => {
  const ui = mount({
    createPlayer: (...a) => {
      const player = fakePlayer(globalThis.__flow, ...a);
      player.play = () => Promise.resolve();
      return player;
    },
  });
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  assert.equal(ui.button('▶ Écouter').props.disabled, false);
});

test('an engine error is shown once and frees the player', async () => {
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  const [player] = ui.flow.players;
  player.onerror({ error: { code: 'AUDIO_OUTPUT_SOURCE_UNREADABLE', params: {}, detail: 'illisible' } });
  await ui.refresh();
  assert.ok(ui.nodes().some((node) => node.props?.role === 'alert' && text(node) === 'Lecture impossible : illisible'));
  assert.equal(player.destroyed, true);
});

test('“Recommencer” stops the preview, discards the take after the engine released it, stops every sound, and never replays during capture', async () => {
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  const [player] = ui.flow.players;
  ui.flow.order.length = 0;
  ui.button('↺ Recommencer').props.onClick();
  await ui.refresh();
  assert.deepEqual(ui.flow.order, ['destroy', 'released', 'cancel'], 'le FLAC n’est supprimé qu’une fois le décodeur arrêté');
  await countdownToRecording(ui);
  assert.deepEqual(ui.flow.order, ['destroy', 'released', 'cancel', 'stopAll', 'start'], 'tout son est arrêté avant la capture');
  assert.ok(ui.button('⏹ Arrêter'), 'capture en cours');
  assert.equal(player.plays, 1, 'l’aperçu ne rejoue jamais pendant la capture');
  assert.equal(ui.flow.players.length, 1);
});

test('a new take waits for the previous discard, so a late cancel never cuts it', async () => {
  let finishRelease;
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  const flow = ui.flow;
  // La libération du lecteur traîne : l'abandon, puis le départ, l'attendent.
  flow.players[0].destroy = () => new Promise((resolve) => { finishRelease = resolve; });
  flow.order.length = 0;
  ui.button('↺ Recommencer').props.onClick();
  await ui.refresh();
  await countdownToRecording(ui);
  assert.deepEqual(flow.order, [], 'ni abandon ni départ tant que le lecteur n’est pas libéré');
  finishRelease();
  await ui.refresh();
  await ui.refresh();
  assert.deepEqual(flow.order, ['cancel', 'stopAll', 'start']);
  assert.ok(ui.button('⏹ Arrêter'), 'capture en cours');
});

test('closing the window frees the player before the take is discarded', async () => {
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  ui.flow.order.length = 0;
  ui.nodes().find((node) => node.type === 'button' && text(node) === '×').props.onClick();
  // Les parents démontent la modale sur `onClose` : l'abandon du démontage attend lui aussi.
  ui.view.unmount();
  await settle();
  await settle();
  assert.equal(ui.flow.closed, 1);
  assert.deepEqual(ui.flow.order, ['destroy', 'released', 'cancel', 'cancel'], 'aucun abandon avant la libération du lecteur');
});

test('after an engine error, “Recommencer” discards the take only once the player is released', async () => {
  let finishRelease;
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  const flow = ui.flow;
  const [player] = flow.players;
  // Le décodeur meurt lentement après l'erreur : la libération lancée par `onerror` traîne.
  player.destroy = () => { flow.order.push('destroy'); return new Promise((resolve) => { finishRelease = () => { flow.order.push('released'); resolve(); }; }); };
  flow.order.length = 0;
  player.onerror({ error: { code: 'AUDIO_OUTPUT_SOURCE_UNREADABLE', params: {}, detail: 'illisible' } });
  await ui.refresh();
  ui.button('↺ Recommencer').props.onClick();
  await ui.refresh();
  assert.deepEqual(flow.order, ['destroy'], 'pas d’abandon tant que le lecteur n’est pas libéré');
  finishRelease();
  await ui.refresh();
  assert.deepEqual(flow.order, ['destroy', 'released', 'cancel']);
});

test('after the preview ended, “Utiliser” waits for the release started by the end of playback', async () => {
  let finishRelease;
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  const flow = ui.flow;
  const [player] = flow.players;
  player.destroy = () => { flow.order.push('destroy'); return new Promise((resolve) => { finishRelease = () => { flow.order.push('released'); resolve(); }; }); };
  flow.order.length = 0;
  player.onended();
  await ui.refresh();
  ui.button('✓ Utiliser').props.onClick();
  await ui.refresh();
  assert.deepEqual(flow.order, ['destroy'], 'pas de renommage tant que le lecteur n’est pas libéré');
  finishRelease();
  await ui.refresh();
  assert.deepEqual(flow.order, ['destroy', 'released', 'commit']);
  assert.equal(flow.saved.length, 1);
});

test('“Utiliser” waits for the engine to release the file before renaming it', async () => {
  const ui = mount();
  await reachPreview(ui);
  ui.button('▶ Écouter').props.onClick();
  await ui.refresh();
  ui.flow.order.length = 0;
  ui.button('✓ Utiliser').props.onClick();
  await ui.refresh();
  assert.deepEqual(ui.flow.order, ['destroy', 'released', 'commit']);
  assert.equal(ui.flow.saved.length, 1);
});

// ── Rien ne s'efface sans question ───────────────────────────────────────────

const takeOf = (seconds) => async () => ({ path: '/w/enregistrements/.prise-x.apercu.flac', samples: seconds * 48000, sampleRate: 48000, interruption: null });
const question = (ui) => ui.nodes().filter((node) => node.type === 'dialog');
const closeCross = (ui) => ui.nodes().find((node) => node.type === 'button' && text(node) === '×').props.onClick();
async function record(ui, seconds) {
  await ui.refresh();
  await countdownToRecording(ui);
  ui.flow.events({ kind: 'progress', samples: seconds * 48000, sampleRate: 48000, silent: false, clipping: false });
  await ui.refresh();
}

test('below five seconds, closing and “Recommencer” act at once, however long the take was listened to', async () => {
  const recording = mount();
  await record(recording, 4.9);
  closeCross(recording);
  assert.equal(recording.flow.closed, 1);
  assert.equal(recording.flow.cancels, 1);

  const preview = mount({ stop: takeOf(4) });
  await reachPreview(preview);
  preview.button('▶ Écouter').props.onClick();
  preview.flow.players[0].currentTime = 60;
  preview.flow.players[0].ontimeupdate();
  await preview.refresh();
  preview.button('↺ Recommencer').props.onClick();
  await preview.refresh();
  assert.equal(question(preview).length, 0);
  assert.equal(preview.flow.cancels, 1);
});

test('from five seconds, closing asks once, keeps capturing, and “Le garder” is the default', async () => {
  const ui = mount();
  await record(ui, 5);
  ui.flow.escape({ repeat: false });
  ui.flow.escape({ repeat: true });
  closeCross(ui);
  await ui.refresh();
  assert.equal(question(ui).length, 1);
  assert.equal(ui.flow.closed, 0);
  assert.equal(ui.flow.cancels, 0);
  const { entry, onClose } = question(ui)[0].props;
  assert.equal(entry.dialog.title, 'Supprimer cet enregistrement ?');
  assert.deepEqual(entry.dialog.actions.filter((action) => action.autoFocus).map((action) => action.label), ['Le garder']);
  // La capture continue : la durée avance sous la question.
  ui.flow.events({ kind: 'progress', samples: 9 * 48000, sampleRate: 48000, silent: false, clipping: false });
  await ui.refresh();
  assert.equal(question(ui)[0].props.entry.dialog.message, 'Durée : 00:09');
  // Échap maintenu ne répond pas ; un nouvel Échap garde la prise.
  onClose({ repeat: true });
  await ui.refresh();
  assert.equal(question(ui).length, 1);
  onClose({ repeat: false });
  await ui.refresh();
  assert.equal(question(ui).length, 0);
  assert.ok(ui.button('⏹ Arrêter'), 'capture toujours en cours');
  assert.equal(ui.flow.cancels, 0);
});

test('“Supprimer” carries out the gesture that asked: close, or start over', async () => {
  const closing = mount();
  await record(closing, 30);
  closeCross(closing);
  await closing.refresh();
  question(closing)[0].props.onAction('discard');
  assert.equal(closing.flow.closed, 1);
  assert.equal(closing.flow.cancels, 1);

  const again = mount({ stop: takeOf(30) });
  await reachPreview(again);
  again.button('↺ Recommencer').props.onClick();
  await again.refresh();
  assert.equal(again.flow.cancels, 0);
  question(again)[0].props.onAction('discard');
  await again.refresh();
  assert.equal(again.flow.closed, 0);
  assert.equal(again.flow.cancels, 1);
  assert.ok(again.nodes().some((node) => node.props?.className === 'record-countdown'));
  assert.equal(question(again).length, 0);
});

test('a microphone lost during the question keeps the captured take on offer', async () => {
  const lost = { code: 'AUDIO_MICROPHONE_DISCONNECTED', params: {} };
  const ui = mount({ stop: async () => ({ path: '/w/.prise-x.apercu.flac', samples: 8 * 48000, sampleRate: 48000, interruption: lost }) });
  await record(ui, 8);
  closeCross(ui);
  ui.flow.events({ kind: 'interrupted', message: lost });
  await ui.refresh();
  assert.equal(question(ui).length, 1);
  question(ui)[0].props.onAction('keep');
  await ui.refresh();
  assert.ok(ui.button('✓ Utiliser'));
  assert.equal(ui.flow.cancels, 0);
});

test('a take that cannot be finished replaces the question with its error', async () => {
  const ui = mount({ stop: async () => { throw { code: 'AUDIO_MICROPHONE_NOT_RECORDING', params: {} }; } });
  await record(ui, 8);
  closeCross(ui);
  ui.flow.events({ kind: 'interrupted', message: {} });
  await ui.refresh();
  await ui.refresh();
  assert.equal(question(ui).length, 0);
  assert.ok(ui.button('Fermer'));
});

// ── Nommer et enchaîner ──────────────────────────────────────────────────────

const nameInput = (ui) => ui.nodes().find((node) => node.type === 'input');

test('a field proposes its own name; without one the technical name stays, and there is no “next”', async () => {
  const named = mount({}, { defaultName: 'Le loup, titre' });
  await reachPreview(named);
  assert.equal(nameInput(named).props.value, 'Le loup, titre');
  assert.equal(named.button('Utiliser et enregistrer la suivante'), undefined);
  const unnamed = mount({}, { defaultName: '' });
  await reachPreview(unnamed);
  assert.match(nameInput(unnamed).props.value, /^rec_\d+$/);
});

test('two stories in a row: both are kept, titles stay as typed, files are cleaned', async () => {
  const saved = [];
  const files = [];
  const ui = mount({ commit: async (name) => { files.push(name); return `/w/enregistrements/${name}`; } }, {
    defaultStoryName: 'Histoire enregistrée 1',
    onSaved: (path, details) => saved.push([path, details]),
  });
  await reachPreview(ui);
  assert.equal(nameInput(ui).props.value, '');
  assert.equal(nameInput(ui).props.placeholder, 'Histoire enregistrée 1');
  nameInput(ui).props.onChange({ target: { value: ' Où est le loup ? ' } });
  await ui.refresh();
  ui.button('Utiliser et enregistrer la suivante').props.onClick();
  await ui.refresh();
  assert.equal(ui.flow.closed, 0);
  assert.ok(ui.nodes().some((node) => node.props?.role === 'status' && text(node) === '« Où est le loup ? » ajoutée'));
  await countdownToRecording(ui);
  assert.equal(ui.flow.cancels, 0, 'la prise validée n’est jamais abandonnée');
  ui.button('⏹ Arrêter').props.onClick();
  await ui.refresh();
  assert.equal(nameInput(ui).props.value, '');
  ui.button('✓ Utiliser').props.onClick();
  await ui.refresh();
  assert.deepEqual(files, ['Où est le loup.flac', 'Histoire enregistrée 1.flac']);
  assert.deepEqual(saved, [
    ['/w/enregistrements/Où est le loup.flac', { name: 'Où est le loup ?', next: true }],
    ['/w/enregistrements/Histoire enregistrée 1.flac', { name: 'Histoire enregistrée 1', next: false }],
  ]);
  assert.equal(ui.flow.cancels, 0);
});

test('closing after a chained story discards only the new take', async () => {
  const ui = mount({}, { defaultStoryName: 'Histoire enregistrée 1' });
  await reachPreview(ui);
  ui.button('Utiliser et enregistrer la suivante').props.onClick();
  await ui.refresh();
  await countdownToRecording(ui);
  ui.flow.order.length = 0;
  closeCross(ui);
  assert.equal(ui.flow.saved.length, 1);
  assert.deepEqual(ui.flow.order, ['cancel']);
  assert.equal(ui.flow.closed, 1);
});
