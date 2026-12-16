import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';

// Les composants, le hook d'écoute, le routage, le lecteur et l'arbitre sont réels.
// Seuls l'habillage, les services étrangers à l'écoute et l'IPC du moteur sont doublés.
const data = source => `data:text/javascript,${encodeURIComponent(source)}`;
const values = {
  useHomeTranslation: '() => ({ t: key => key })',
  translateAi: 'key => key',
  useProjectContext: '() => ({})',
  aggregateSteps: '() => [{ key: "audio" }]',
  defaultMetadataForPacks: '() => ({})',
  refreshAggregateMetadata: 'value => value',
  buildAggregateProject: '() => ({})',
  useLocalFile: 'path => { globalThis.__audioFlow.localFiles.push(path); return ""; }',
  pickAudio: 'async () => globalThis.__audioFlow.nextPath ?? "/session/menu.flac"',
  // Les messages restent ceux du chemin commun : ici, le code Rust présenté tel quel suffit à les suivre.
  presentUserMessage: 'error => ({ message: error?.code ?? "", technicalDetail: "" })',
  presentStoredError: 'value => value?.userMessage?.code ?? ""',
  logger: '{ warn: (...args) => globalThis.__audioFlow.warnings.push(args), error() {}, info() {}, debug() {} }',
  getIntlLocale: '() => "fr-FR"',
  basename: 'path => path.split("/").at(-1)',
  useQueueColumnWidths: '() => ({ colWidths: {}, colWidthsRef: { current: {} } })',
  resolveQueueGrid: '() => ({})',
  QUEUE_COLUMNS: '[]',
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'react/jsx-runtime') return { shortCircuit: true, url: data('export const Fragment = "fragment"; export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx;') };
    if (specifier === '@tauri-apps/api/core') return { shortCircuit: true, url: data('export const invoke = (...args) => globalThis.__audioFlow.invoke(...args);') };
    if (specifier === '@tauri-apps/api/event') return { shortCircuit: true, url: data('export const listen = async (_name, handler) => { globalThis.__audioHandler = handler; return () => {}; };') };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith('/SDQueuePanel.jsx') && !url.endsWith('/AggregatePacksFunnel.jsx')) return next(url, context);
    const path = fileURLToPath(url);
    let source = readFileSync(path, 'utf8').replace(/import\s*\{([\s\S]*?)\}\s*from\s*(['"])(.*?)\2;/g, (statement, bindings, _quote, specifier) => {
      if (specifier === 'react' || specifier.includes('/audio/') || specifier === '@tauri-apps/api/core') return statement;
      const exports = bindings.split(',').filter(part => part.trim()).map(part => {
        const [name, alias] = part.trim().split(/\s+as\s+/);
        return `export const ${alias ?? name} = ${values[name] ?? '() => undefined'};`;
      }).join('\n');
      // Reconstituer les alias locaux directement dans le composant.
      return `import { ${bindings.split(',').filter(part => part.trim()).map(part => part.trim().split(/\s+as\s+/).at(-1)).join(',')} } from ${JSON.stringify(data(exports))};`;
    }).replace(/import ['"].*?\.css['"];?/g, '');
    return { shortCircuit: true, format: 'module', source: transformSync(path, source, { jsx: { runtime: 'automatic' } }).code };
  },
});

globalThis.requestAnimationFrame = () => 1;
globalThis.cancelAnimationFrame = () => {};
const { SDQueuePanel } = await import('../src/components/SDQueuePanel/SDQueuePanel.jsx');
const { AggregatePacksFunnel } = await import('../src/components/AggregatePacks/AggregatePacksFunnel.jsx');
const { createRoutedAudioPlayer } = await import('../src/audio/transportRouting.js');
const { playbackArbiter } = await import('../src/audio/playbackArbiter.js');
const settle = () => new Promise(resolve => setImmediate(resolve));
const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];

function engine() {
  const flow = {
    calls: [], localFiles: [], warnings: [], revision: 0, active: null, unloadGate: null, openGate: null, openFailure: null, evictedPosition: 0,
    emit(event) { globalThis.__audioHandler?.({ payload: event }); },
    async invoke(name, args) {
      flow.calls.push({ name, args });
      const revision = ++flow.revision;
      if (name === 'audio_output_claim') {
        const previous = flow.active;
        flow.active = args.loadId;
        if (previous) flow.emit({ loadId: args.loadId, revision, evicted: { loadId: previous, positionFrames: flow.evictedPosition } });
      }
      if (name === 'audio_output_open_file') {
        if (flow.openGate) await flow.openGate;
        if (flow.openFailure) throw flow.openFailure;
      }
      if (name === 'audio_output_unload') {
        if (flow.unloadGate) await flow.unloadGate;
        if (flow.active === args.loadId) flow.active = null;
        flow.calls.push({ name: 'released' });
      }
      if (name === 'create_session_workspace') return '/session';
      return { revision, applied: true, durationFrames: 441000, durationExact: true };
    },
    holdOpen() {
      let finish;
      flow.openGate = new Promise(resolve => { finish = resolve; });
      return () => { flow.openGate = null; finish(); };
    },
    holdUnload() {
      let finish;
      flow.unloadGate = new Promise(resolve => { finish = resolve; });
      return () => { flow.unloadGate = null; finish(); };
    },
  };
  globalThis.__audioFlow = flow;
  return flow;
}

function mount(component, props = {}) {
  const view = runner(() => component(props));
  const ui = {
    view, props, tree: null,
    render() { ui.tree = view.render(); view.flush(); return ui.tree; },
    async refresh() { await settle(); ui.render(); await settle(); ui.render(); },
    find: predicate => nodes(ui.tree).find(predicate),
    class: value => ui.find(node => node.props.className === value),
  };
  ui.render();
  return ui;
}

function queue(flow, ids = ['a', 'b']) {
  const ui = mount(SDQueuePanel, {
    audioJobs: ids.map(id => ({ id, kind: 'audio', status: 'done', resultPath: `/queue/${id}.flac` })),
    onRemoveAudio: id => flow.calls.push({ name: `remove:${id}` }),
    onClearDone: () => flow.calls.push({ name: 'clear' }),
    onClose: () => flow.calls.push({ name: 'close' }),
  });
  const rows = nodes(ui.tree).filter(node => node.props.job);
  ui.buttons = rows.map(row => {
    const rowUi = mount(row.type, row.props);
    const cell = rowUi.find(node => node.props.job);
    const cellUi = mount(cell.type, cell.props);
    const button = cellUi.find(node => node.props.jobId);
    return mount(button.type, button.props);
  });
  ui.play = async index => { ui.buttons[index].find(node => node.props.onClick).props.onClick({ stopPropagation() {} }); await ui.buttons[index].refresh(); };
  ui.remove = id => rows.find(row => row.props.job.id === id).props.onRemove(id);
  ui.unmount = () => { ui.buttons.forEach(button => button.view.unmount()); ui.view.unmount(); };
  return ui;
}

async function aggregate(flow) {
  const ui = mount(AggregatePacksFunnel, { onClose: () => flow.calls.push({ name: 'close' }) });
  const choose = ui.find(node => node.props.children === 'home:aggregate.audio.choose');
  await choose.props.onClick();
  await ui.refresh();
  ui.play = () => ui.class('aggregate-play-btn').props.onClick();
  ui.close = () => ui.tree.props.onClose();
  // Crée le workspace que la fermeture devra supprimer après le déchargement.
  await ui.find(node => node.props.children === 'home:aggregate.audio.record').props.onClick();
  await ui.refresh();
  return ui;
}

test('file IA : B évince A ; atelier, champ et écoute rapide se coupent avec la file dans les deux sens', async () => {
  const flow = engine();
  const ui = queue(flow);
  await ui.play(0);
  assert.equal(ui.buttons[0].find(node => node.props.title)?.props.title, 'ai:queue.audio.stop');
  await ui.play(1);
  await ui.buttons[0].refresh();
  assert.equal(ui.buttons[0].find(node => node.props.title)?.props.title, 'ai:queue.audio.play');
  assert.equal(playbackArbiter.activeCount(), 1);
  for (const usage of ['workshop', 'field', 'library']) {
    const other = createRoutedAudioPlayer(usage, { path: `/${usage}.flac` });
    await other.play();
    await ui.buttons[1].refresh();
    assert.equal(ui.buttons[1].find(node => node.props.title)?.props.title, 'ai:queue.audio.play');
    await ui.play(1);
    assert.equal(other.paused, true);
    assert.equal(playbackArbiter.activeCount(), 1);
    await other.destroy();
  }
  assert.deepEqual(flow.calls.filter(call => call.name === 'audio_output_open_file').slice(0, 2).map(call => call.args.path), ['/queue/a.flac', '/queue/b.flac']);
  assert.deepEqual(flow.localFiles, [], 'aucune URL audio ni lecture WebAudio');
  ui.unmount();
  await settle();
  assert.equal(playbackArbiter.activeCount(), 0);
});

for (const status of ['playing', 'ended', 'error']) {
  for (const action of ['remove', 'clear', 'close']) {
  test(`file IA : ${action} attend destroy après ${status}`, async () => {
    const flow = engine();
    const ui = queue(flow, ['a']);
    await ui.play(0);
    const finish = flow.holdUnload();
    if (status === 'ended') flow.emit({ loadId: flow.active, revision: ++flow.revision, state: { status: 'ended', positionFrames: 441000, durationFrames: 441000, timelineRate: 44100 } });
    if (status === 'error') flow.emit({ loadId: flow.active, revision: ++flow.revision, error: { code: 'AUDIO_OUTPUT_SOURCE_UNREADABLE', params: {} } });
    await settle();
    const pending = action === 'remove' ? ui.remove('a') : action === 'clear'
      ? ui.find(node => node.props.children === 'ai:queue.completed.clear').props.onClick()
      : ui.class('modal-close').props.onClick();
    await settle();
    assert.ok(!flow.calls.some(call => call.name === (action === 'remove' ? 'remove:a' : action)));
    finish();
    await pending;
    assert.deepEqual(flow.calls.slice(-2).map(call => call.name), ['released', action === 'remove' ? 'remove:a' : action]);
    ui.unmount();
  });
  }
}

test('agrégateur : natif par chemin, pause/reprise, éviction par la file et fermeture avant nettoyage', async () => {
  const flow = engine();
  const ui = await aggregate(flow);
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.pause');
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.play');
  await ui.play();
  const list = queue(flow, ['a']);
  await list.play(0);
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.play');
  await ui.play();
  await list.buttons[0].refresh();
  assert.equal(list.buttons[0].find(node => node.props.title)?.props.title, 'ai:queue.audio.play');
  assert.ok(flow.calls.some(call => call.name === 'audio_output_open_file' && call.args.path === '/session/menu.flac'));
  assert.ok(!flow.localFiles.includes('/session/menu.flac'));
  const finish = flow.holdUnload();
  const closing = ui.close();
  ui.view.unmount();
  await settle();
  assert.ok(!flow.calls.some(call => call.name === 'cleanup_session_workspace' || call.name === 'close'));
  finish();
  await closing;
  assert.ok(flow.calls.findIndex(call => call.name === 'released') < flow.calls.findIndex(call => call.name === 'cleanup_session_workspace'));
  assert.equal(flow.calls.at(-1).name, 'close');
  list.unmount();
  await settle();
});

test('démontage direct des deux surfaces : déchargement et aucun son actif', async () => {
  const flow = engine();
  const list = queue(flow, ['a']);
  await list.play(0);
  list.unmount();
  await settle();
  assert.equal(flow.active, null);
  const ui = await aggregate(flow);
  await ui.play();
  const finish = flow.holdUnload();
  ui.view.unmount();
  await settle();
  assert.ok(!flow.calls.some(call => call.name === 'cleanup_session_workspace'));
  finish();
  await settle();
  assert.equal(flow.active, null);
  assert.equal(playbackArbiter.activeCount(), 0);
  assert.equal(flow.calls.at(-1).name, 'cleanup_session_workspace');
});

test('changement de fichier : libération du précédent ; un clic en attente ne survit pas au démontage', async () => {
  const flow = engine();
  const ui = await aggregate(flow);
  await ui.play();
  const finish = flow.holdUnload();
  flow.nextPath = '/session/replacement.flac';
  await ui.find(node => node.props.children === 'home:aggregate.audio.choose').props.onClick();
  await ui.refresh();
  const pending = ui.play();
  await settle();
  assert.equal(flow.calls.filter(call => call.name === 'audio_output_open_file').length, 1);
  ui.view.unmount();
  finish();
  await pending;
  await settle();
  assert.equal(flow.calls.filter(call => call.name === 'audio_output_open_file').length, 1, 'aucune reprise tardive');
  assert.equal(playbackArbiter.activeCount(), 0);
});

const named = (flow, name) => flow.calls.filter(call => call.name === name);
const queueTitle = (ui, index = 0) => ui.buttons[index].find(node => node.props.title)?.props.title;
const queueAlert = (ui, index = 0) => ui.buttons[index].find(node => node.props.role === 'alert');

test('file IA : un fichier illisible est signalé sur la ligne et journalisé, puis effacé au clic suivant', async () => {
  const flow = engine();
  const ui = queue(flow, ['a', 'b']);
  flow.openFailure = { code: 'AUDIO_OUTPUT_SOURCE_UNREADABLE', params: { path: '/queue/a.flac' } };
  await ui.play(0);
  await ui.buttons[0].refresh();
  assert.equal(queueAlert(ui)?.props.children, 'AUDIO_OUTPUT_SOURCE_UNREADABLE', 'message du code Rust sur la ligne');
  assert.equal(queueAlert(ui, 1), undefined, 'les autres lignes restent muettes');
  assert.equal(queueTitle(ui), 'ai:queue.audio.play');
  assert.ok(flow.warnings.some(args => args.includes('/queue/a.flac') && args.at(-1)?.code === 'AUDIO_OUTPUT_SOURCE_UNREADABLE'));
  flow.openFailure = null;
  await ui.play(0);
  await ui.buttons[0].refresh();
  assert.equal(queueAlert(ui), undefined);
  assert.equal(queueTitle(ui), 'ai:queue.audio.stop');
  // Échec signalé par le moteur pendant l'écoute (sortie perdue) : même chemin.
  flow.emit({ loadId: flow.active, revision: ++flow.revision, error: { code: 'AUDIO_OUTPUT_NO_DEVICE', params: {} } });
  await ui.buttons[0].refresh();
  assert.equal(queueAlert(ui)?.props.children, 'AUDIO_OUTPUT_NO_DEVICE');
  assert.equal(queueTitle(ui), 'ai:queue.audio.play');
  ui.unmount();
  await settle();
  assert.equal(playbackArbiter.activeCount(), 0);
});

test('agrégateur : un échec de lecture passe dans la zone d\'erreur du parcours, effacé au clic suivant', async () => {
  const flow = engine();
  const ui = await aggregate(flow);
  flow.openFailure = { code: 'AUDIO_OUTPUT_OPEN_FAILED', params: {} };
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('funnel-error')?.props.children[0], 'AUDIO_OUTPUT_OPEN_FAILED');
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.play');
  assert.ok(flow.warnings.some(args => args.includes('/session/menu.flac') && args.at(-1)?.code === 'AUDIO_OUTPUT_OPEN_FAILED'));
  flow.openFailure = null;
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('funnel-error'), undefined);
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.pause');
  ui.view.unmount();
  await settle();
});

test('second clic pendant l\'ouverture du fichier : file et agrégateur annulent, aucun son ne part', async () => {
  const flow = engine();
  const list = queue(flow, ['a']);
  let finish = flow.holdOpen();
  const first = list.buttons[0].find(node => node.props.onClick).props.onClick({ stopPropagation() {} });
  await settle();
  assert.equal(named(flow, 'audio_output_open_file').length, 1);
  await list.play(0);
  finish();
  await first;
  await list.buttons[0].refresh();
  assert.equal(named(flow, 'audio_output_play').length, 0, 'la file n\'a pas démarré');
  assert.equal(queueTitle(list), 'ai:queue.audio.play');
  assert.equal(playbackArbiter.activeCount(), 0);
  list.unmount();
  await settle();

  const ui = await aggregate(flow);
  finish = flow.holdOpen();
  const pending = ui.play();
  await settle();
  await ui.play();
  finish();
  await pending;
  await ui.refresh();
  assert.equal(named(flow, 'audio_output_play').length, 0, 'l\'agrégateur n\'a pas démarré');
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.play');
  assert.equal(playbackArbiter.activeCount(), 0);
  ui.view.unmount();
  await settle();
});

test('file IA : Arrêter puis Lire repart du début du fichier', async () => {
  const flow = engine();
  const ui = queue(flow, ['a']);
  await ui.play(0);
  assert.equal(queueTitle(ui), 'ai:queue.audio.stop');
  await ui.play(0);
  await ui.buttons[0].refresh();
  assert.equal(queueTitle(ui), 'ai:queue.audio.play');
  assert.equal(named(flow, 'released').length, 1, 'Arrêter libère le fichier');
  await ui.play(0);
  assert.equal(queueTitle(ui), 'ai:queue.audio.stop');
  assert.equal(named(flow, 'audio_output_open_file').length, 2, 'nouvelle ouverture');
  const plays = named(flow, 'audio_output_play');
  assert.equal(plays.length, 2);
  assert.ok(!plays[1].args.fromFrame, 'aucune position reprise');
  ui.unmount();
  await settle();
});

test('agrégateur : reprise après éviction à la position gardée', async () => {
  const flow = engine();
  const ui = await aggregate(flow);
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.pause');
  flow.evictedPosition = 132300;
  const list = queue(flow, ['a']);
  await list.play(0);
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.play');
  await ui.play();
  await ui.refresh();
  assert.equal(ui.class('aggregate-play-btn').props['aria-label'], 'home:aggregate.audio.pause');
  const resumed = named(flow, 'audio_output_play').at(-1);
  assert.equal(resumed.args.fromFrame, 132300);
  assert.equal(named(flow, 'audio_output_open_file').at(-1).args.path, '/session/menu.flac');
  list.unmount();
  ui.view.unmount();
  await settle();
});
