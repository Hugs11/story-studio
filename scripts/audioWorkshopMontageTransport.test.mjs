// Transport du montage vide (depuis la médiathèque) : supprimer le premier son ne recrée pas le lecteur.
// Le lecteur est remplacé par un faux (pas de moteur natif) ; le transport, son hook et la règle du chemin
// direct sont ceux de production.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { runner } from './reactHookDriver.mjs';

const players = [];
globalThis.__montageTransportPlayer = (path) => {
  const player = Object.assign(new EventTarget(), {
    path,
    currentTime: 0,
    paused: true,
    play() { this.paused = false; this.dispatchEvent(new Event('play')); },
    pause() { this.paused = true; this.dispatchEvent(new Event('pause')); },
    destroy() { this.destroyed = true; },
    updateRecipe(recipe) { this.recipe = recipe; },
  });
  players.push(player);
  return player;
};
registerHooks({
  resolve(name, context, next) {
    const stub = name.endsWith('/transportRouting.js')
      ? 'export const USAGE_WORKSHOP = "atelier"; export const createRoutedAudioPlayer = (usage, { path }) => globalThis.__montageTransportPlayer(path);'
      : name.endsWith('/nativeTransport.js') ? 'export const getNativeTransport = () => ({ warm() {} });'
        : null;
    return stub ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(name, context);
  },
});
const { useMontageTransport } = await import('../src/components/AudioWorkshop/useMontageTransport.js');

const RATE = 44100;
const source = (id, path) => ({ id, path });
const block = (id, sourceId, at) => ({ id, sourceId, at, sourceIn: 0, sourceOut: 10 * RATE });
// A puis B, dix secondes chacun ; sans A, B reste à 10 s (les sources inutilisées sont retirées de la recette).
const withAB = {
  length: 20 * RATE,
  sources: [source('s1', '/a.mp3'), source('s2', '/b.mp3')],
  tracks: [{ id: 't1', blocks: [block('b1', 's1', 0), block('b2', 's2', 10 * RATE)] }],
};
const withB = {
  length: 20 * RATE,
  sources: [source('s2', '/b.mp3')],
  tracks: [{ id: 't1', blocks: [block('b2', 's2', 10 * RATE)] }],
};
const withA = {
  length: 10 * RATE,
  sources: [source('s1', '/a.mp3')],
  tracks: [{ id: 't1', blocks: [block('b1', 's1', 0)] }],
};
const empty = { length: 0, sources: [], tracks: [{ id: 't1', blocks: [] }] };
const pathsOf = (recipe) => Object.fromEntries(recipe.sources.map((entry) => [entry.id, entry.path]));

function mount(initial, fieldFile = null) {
  players.length = 0;
  let recipe = initial;
  let transport;
  const view = runner(() => {
    transport = useMontageTransport({ fieldFile, recipe, sources: pathsOf(recipe) });
  });
  const render = () => { for (let i = 0; i < 3; i += 1) { view.render(); view.flush(); } };
  render();
  return {
    get transport() { return transport; },
    setRecipe(next) { recipe = next; render(); },
    render,
  };
}

test('montage vide : supprimer le premier son pendant la lecture ne coupe pas la lecture et garde l\'aiguille', () => {
  const ui = mount(withAB);
  ui.transport.seek(15);
  ui.transport.playPause();
  ui.render();
  assert.deepEqual([ui.transport.playing, ui.transport.time], [true, 15]);
  const player = players.at(-1);

  ui.setRecipe(withB);

  assert.equal(players.length, 1, 'aucun nouveau lecteur');
  assert.equal(player.destroyed, undefined);
  assert.equal(player.recipe, withB, 'la nouvelle recette est transmise au lecteur en cours');
  assert.deepEqual([ui.transport.playing, ui.transport.time], [true, 15]);
});

test('montage vide : supprimer le premier son pendant la pause garde l\'aiguille', () => {
  const ui = mount(withAB);
  ui.transport.seek(15);
  ui.render();
  ui.setRecipe(withB);
  assert.equal(players.length, 1);
  assert.deepEqual([ui.transport.playing, ui.transport.time], [false, 15]);
});

test('montage vide : supprimer un son après l\'aiguille garde la lecture (inchangé)', () => {
  const ui = mount(withAB);
  ui.transport.seek(5);
  ui.transport.playPause();
  ui.render();
  ui.setRecipe(withA);
  assert.equal(players.length, 1);
  assert.equal(players[0].recipe, withA);
  assert.deepEqual([ui.transport.playing, ui.transport.time], [true, 5]);
});

test('montage vide : sans aucun son le lecteur est relâché, le son suivant en crée un nouveau', () => {
  const ui = mount(withA);
  ui.setRecipe(empty);
  assert.equal(players[0].destroyed, true);
  ui.setRecipe(withB);
  assert.equal(players.length, 2);
  assert.equal(players[1].path, '/b.mp3');
});

test('champ : le chemin direct reste le son du champ', () => {
  mount(withAB, '/champ.mp3');
  assert.equal(players.length, 1);
  assert.equal(players[0].path, '/champ.mp3');
});
