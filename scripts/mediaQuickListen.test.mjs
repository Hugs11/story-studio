import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createQuickListen, quickLookKeyAction, quickLookNeighbour, seekRatio, tileDoubleClickAction,
} from '../src/components/MediaExplorer/quickListen.js';
import { createRoutedAudioPlayer, USAGE_LIBRARY, transportFor } from '../src/audio/transportRouting.js';

// Double clic d'un son = atelier ; écoute rapide à la manière du Coup d'œil (D4) sur le
// transport natif de la médiathèque, sans URL blob ; le lecteur flottant d'avant (fausse forme d'onde) disparaît.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

const audio = (id, exists = true) => ({ id, kind: 'audio', exists, path: `/w/${id}.wav` });
const image = (id) => ({ id, kind: 'image', exists: true, path: `/w/${id}.png` });

test('#15 : le double clic ouvre l\'atelier pour un son présent, l\'aperçu pour une image ou un son manquant', () => {
  assert.equal(tileDoubleClickAction(audio('a')), 'workshop');
  assert.equal(tileDoubleClickAction(image('i')), 'preview');
  assert.equal(tileDoubleClickAction(audio('m', false)), 'preview');
  assert.equal(tileDoubleClickAction({ kind: 'archive', exists: true }), 'preview');
  assert.equal(tileDoubleClickAction(null), 'preview');
});

test('#15 : la tuile route le double clic par la médiathèque, qui ouvre l\'atelier (source, montage vide)', () => {
  const tile = read('src/components/MediaExplorer/MediaTile.jsx');
  assert.match(tile, /onDoubleClick=\{\(\) => onOpenTile\?\.\(index\)\}/);
  const impl = read('src/components/MediaExplorer/MediaExplorerImpl.jsx');
  assert.match(impl, /function openTileAt\(idx\)[\s\S]{0,300}tileDoubleClickAction\(item\) === 'workshop'\) workshop\.openWorkshop\(item\)[\s\S]{0,40}else openPopoverAt\(idx\)/);
  assert.match(impl, /onOpenTile=\{openTileAt\}/);
  // Fermeture sans avertissement tant que rien n'est posé : seule une ligne de temps modifiée demande confirmation.
  assert.match(read('src/components/AudioWorkshop/AudioWorkshop.jsx'), /if \(montage\.modified\) \{ setDiscardAsk\(true\); return; \}/);
});

test('D4 : Espace ou Échap ferme, les flèches passent au voisin ; dans un champ de saisie, seule Échap', () => {
  assert.equal(quickLookKeyAction(' '), 'close');
  assert.equal(quickLookKeyAction('Escape'), 'close');
  assert.equal(quickLookKeyAction('ArrowDown'), 'next');
  assert.equal(quickLookKeyAction('ArrowRight'), 'next');
  assert.equal(quickLookKeyAction('ArrowUp'), 'prev');
  assert.equal(quickLookKeyAction('ArrowLeft'), 'prev');
  assert.equal(quickLookKeyAction('Enter'), null);
  assert.equal(quickLookKeyAction(' ', { typing: true }), null);
  assert.equal(quickLookKeyAction('ArrowDown', { typing: true }), null);
  assert.equal(quickLookKeyAction('Escape', { typing: true }), 'close');
});

test('D4 : depuis un son, la flèche passe au son voisin en sautant les images ; aux bords, l\'aperçu reste', () => {
  const items = [audio('a'), image('i1'), image('i2'), audio('b'), audio('c')];
  assert.equal(quickLookNeighbour(items, 0, 1), 3);
  assert.equal(quickLookNeighbour(items, 3, -1), 0);
  assert.equal(quickLookNeighbour(items, 4, 1), 4);
  assert.equal(quickLookNeighbour(items, 0, -1), 0);
  // Depuis une image : l'élément voisin, quel qu'il soit.
  assert.equal(quickLookNeighbour(items, 1, 1), 2);
  assert.equal(quickLookNeighbour(items, 1, -1), 0);
  assert.equal(quickLookNeighbour([audio('a'), image('i')], 0, 1), 0);
});

test('D4 : la position dans la barre est bornée à ses bords', () => {
  const rect = { left: 100, width: 200 };
  assert.equal(seekRatio(200, rect), 0.5);
  assert.equal(seekRatio(50, rect), 0);
  assert.equal(seekRatio(400, rect), 1);
  assert.equal(seekRatio(150, { left: 0, width: 0 }), 0);
});

function fakePlayer() {
  const player = new EventTarget();
  Object.assign(player, {
    paused: true, currentTime: 0, duration: Number.NaN, plays: 0, pauses: 0, destroyed: 0,
    play() { this.plays += 1; this.paused = false; this.dispatchEvent(new Event('play')); return Promise.resolve(); },
    pause() { this.pauses += 1; this.paused = true; this.dispatchEvent(new Event('pause')); return Promise.resolve(); },
    destroy() { this.destroyed += 1; },
  });
  return player;
}

test('D4 : l\'aperçu lit tout de suite, saute au clic ou au glisser, et libère le lecteur à la fermeture', () => {
  const calls = [];
  let player;
  const states = [];
  const listen = createQuickListen('/w/a.wav', {
    durationSeconds: 20,
    onState: (state) => states.push(state),
    createPlayer: (source, options) => { calls.push({ source, options }); player = fakePlayer(); return player; },
  });
  assert.deepEqual(calls, [{ source: { path: '/w/a.wav' }, options: { durationSeconds: 20 } }]);
  assert.equal(player.plays, 1, 'lecture automatique gardée');
  assert.equal(listen.state.playing, true);
  assert.equal(listen.state.duration, 20);

  listen.seekToRatio(0.25);
  assert.equal(player.currentTime, 5);
  assert.equal(listen.state.current, 5);
  listen.seekToRatio(2);
  assert.equal(player.currentTime, 20, 'saut borné à la fin');

  player.duration = 30;
  player.currentTime = 12;
  player.dispatchEvent(new Event('timeupdate'));
  assert.equal(listen.state.current, 12);
  assert.equal(listen.state.duration, 30, 'durée du moteur prioritaire sur la sonde');

  listen.toggle();
  assert.equal(player.pauses, 1);
  assert.equal(listen.state.playing, false);
  listen.toggle();
  assert.equal(player.plays, 2);

  const error = new Event('error');
  error.error = { key: 'workshop:error.unknown' };
  player.dispatchEvent(error);
  assert.deepEqual(listen.state.error, { key: 'workshop:error.unknown' });
  assert.equal(listen.state.playing, true, 'une erreur ne touche pas à l\'état de lecture');

  const count = states.length;
  listen.destroy();
  assert.equal(player.destroyed, 1);
  assert.equal(player.pauses, 2);
  player.dispatchEvent(new Event('timeupdate'));
  assert.equal(states.length, count, 'aucun état publié après la fermeture');
  listen.seekToRatio(0.5);
  assert.equal(player.currentTime, 12);
});

test('D4 : sans durée connue, aucun saut ; la durée arrive par le moteur', () => {
  let player;
  const listen = createQuickListen('/w/a.wav', { autoplay: false, onState: () => {}, createPlayer: () => { player = fakePlayer(); return player; } });
  assert.equal(player.plays, 0);
  listen.seekToRatio(0.5);
  assert.equal(player.currentTime, 0);
  player.duration = 8;
  player.dispatchEvent(new Event('durationchange'));
  listen.seekToRatio(0.5);
  assert.equal(player.currentTime, 4);
  listen.destroy();
});

test('D4 : l\'écoute rapide est routée vers le transport natif (usage `library`), par un chemin de fichier', () => {
  assert.equal(USAGE_LIBRARY, 'library');
  assert.equal(transportFor(USAGE_LIBRARY), 'native');
  const stub = { newToken: () => 't', warm() {} };
  const player = createRoutedAudioPlayer(USAGE_LIBRARY, { path: '/w/a.wav' }, { transport: stub });
  assert.equal(player.transportKind, 'native');
  assert.equal(player.path, '/w/a.wav');
  player.destroy();
  assert.match(read('src/components/MediaExplorer/quickListen.js'), /createRoutedAudioPlayer\(USAGE_LIBRARY, source, playerOptions\)/);
});

// Attente changée volontairement : le lecteur flottant d'avant (fausse forme d'onde, URL blob
// par `useLocalFile`, WebAudio) disparaît sans repli ; l'aperçu d'un son passe par `createQuickListen`.
test('D4 : le lecteur flottant d\'avant a disparu, sans blob ni WebAudio pour le son', () => {
  const popover = read('src/components/MediaExplorer/MediaPopover.jsx');
  assert.doesNotMatch(popover, /PopoverAudioPlayer|waveHeights|createAudioPlayer|disposeAudioPlayerRef|mp-wave-bar/);
  assert.match(popover, /createQuickListen\(path/);
  // `useLocalFile` ne sert plus qu'à l'image.
  assert.deepEqual([...popover.matchAll(/useLocalFile\(([^)]*)\)/g)].map((match) => match[1]), ["item.kind === 'image' ? item.path : null"]);
  assert.match(popover, /quickLookKeyAction\(e\.key, \{ typing \}\)/);
  assert.match(read('src/components/MediaExplorer/MediaExplorerImpl.jsx'), /quickLookNeighbour\(sortedVisible, activePopover\.idx, delta\)[\s\S]{0,400}setSelectedIds\(new Set\(\[sortedVisible\[next\]\.id\]\)\)/);
});
