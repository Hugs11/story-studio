// Menus clic droit de l'atelier et raccourcis des gestes du montage : sans collision, aux bons libellés.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SHORTCUTS, SHORTCUT_DEFINITIONS, findShortcutAction, findShortcutConflict,
} from '../src/store/keyboardShortcuts.js';
import { blockMenu, gapMenu, poseMenu, rulerMenu } from '../src/components/AudioWorkshop/workshopMenus.js';

const t = (key, params = {}) => `${key}${params.track ? `:${params.track}` : ''}`;
const keys = { audioSplit: 'S', audioCopyBlock: 'Ctrl+C', audioPasteBlock: 'Ctrl+V', audioDeleteBlock: 'Suppr', audioPlaceEnd: 'E', audioPlaceInsert: 'W', audioPlaceOverwrite: 'D' };

test('menu d’un bloc : Couper au curseur, Copier, Coller, Supprimer, raccourcis à droite ; Coller grisé sans copie', () => {
  const items = blockMenu({ t, keys, hasClip: false });
  // La maquette ajoute, après un séparateur, Fondu d’entrée et Fondu de sortie (changement voulu).
  const actions = items.filter((item) => !item.sep);
  // Fondus = objets attachés (changement voulu) : « Fondu enchaîné » passe au clic droit de la jonction.
  assert.deepEqual(actions.map((item) => item.action), ['split', 'copy', 'paste', 'delete', 'fadeIn', 'fadeOut']);
  assert.deepEqual(items.map((item) => item.key).slice(0, 4), ['S', 'Ctrl+C', 'Ctrl+V', 'Suppr']);
  assert.equal(items[4].sep, true);
  assert.equal(items.find((item) => item.action === 'paste').disabled, true);
  assert.equal(items.find((item) => item.action === 'delete').sub, 'workshop:menu.delete.sub');
  assert.equal(blockMenu({ t, keys, hasClip: true }).find((item) => item.action === 'paste').disabled, false);
});

test('menu d’un vide : « Refermer le vide » avec Suppr', () => {
  assert.deepEqual(gapMenu({ t, keys }), [{ action: 'closeGap', label: 'workshop:menu.closeGap', key: 'Suppr' }]);
});

test('menu de la règle : retirer le repère touché, sinon en poser un', () => {
  assert.deepEqual(rulerMenu({ t, nearMarker: 44100 }).map((item) => item.action), ['markerRemove']);
  assert.deepEqual(rulerMenu({ t, nearMarker: null }).map((item) => item.action), ['markerAdd']);
});

test('menu Poser : en-tête de la piste cible, E, W, D', () => {
  const items = poseMenu({ t, keys, trackName: 'Piste 2' });
  assert.deepEqual(items.map((item) => item.action ?? item.head), ['workshop:menu.pose.head:Piste 2', 'E', 'W', 'D']);
  assert.deepEqual(items.slice(1).map((item) => item.key), ['E', 'W', 'D']);
});

const event = (key, extra = {}) => ({ key, code: extra.code ?? `Key${key.toUpperCase()}`, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...extra });
const action = (e) => findShortcutAction(e, DEFAULT_SHORTCUTS, 'audioWorkshop');

test('raccourcis des gestes dans la portée de l’atelier, par défaut', () => {
  assert.equal(action(event('e')), 'audioPlaceEnd');
  assert.equal(action(event('w')), 'audioPlaceInsert');
  assert.equal(action(event('d')), 'audioPlaceOverwrite');
  assert.equal(action(event('s')), 'audioSplit');
  assert.equal(action(event('m')), 'audioMarker');
  assert.equal(action(event('z')), 'audioZoomRange');
  assert.equal(action(event('Delete', { code: 'Delete' })), 'audioDeleteBlock');
  assert.equal(action(event('Backspace', { code: 'Backspace' })), 'audioDeleteBlock');
  assert.equal(action(event('c', { ctrlKey: true })), 'audioCopyBlock');
  assert.equal(action(event('v', { ctrlKey: true })), 'audioPasteBlock');
  assert.equal(action(event('z', { ctrlKey: true })), 'audioUndo');
  assert.equal(action(event('y', { ctrlKey: true })), 'audioRedo');
  assert.equal(action(event('ArrowLeft', { code: 'ArrowLeft', altKey: true })), 'audioMarkerPrev');
  assert.equal(action(event('ArrowRight', { code: 'ArrowRight', altKey: true })), 'audioMarkerNext');
  assert.equal(action(event('ArrowLeft', { code: 'ArrowLeft', shiftKey: true })), 'audioNudgeBackFar');
  assert.equal(action(event('ArrowRight', { code: 'ArrowRight' })), 'audioNudgeFwd');
});

test('aucune collision : chaque nouvelle commande de l’atelier est libre dans la portée, y compris en AZERTY', () => {
  const ids = ['audioRedo', 'audioPlaceEnd', 'audioPlaceInsert', 'audioPlaceOverwrite', 'audioSplit', 'audioDeleteBlock', 'audioCopyBlock', 'audioPasteBlock', 'audioMarker', 'audioMarkerPrev', 'audioMarkerNext', 'audioZoomRange', 'audioNudgeBackFar', 'audioNudgeFwdFar'];
  for (const id of ids) {
    const definition = SHORTCUT_DEFINITIONS.find((candidate) => candidate.id === id);
    assert.ok(definition, id);
    assert.equal(findShortcutConflict(DEFAULT_SHORTCUTS, id, DEFAULT_SHORTCUTS[id]), null, `${id} entre en collision`);
  }
  // AZERTY : W et Z sont sur la place de Z et W du QWERTY ; la lettre tapée (`key`) fait foi, pas la touche physique.
  assert.equal(action({ key: 'w', code: 'KeyZ', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }), 'audioPlaceInsert');
  assert.equal(action({ key: 'z', code: 'KeyW', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }), 'audioZoomRange');
  assert.equal(action({ key: 'z', code: 'KeyW', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }), 'audioUndo');
});

// Fondus = objets attachés (changement voulu) : le menu d'un bloc ne retire plus de fondu ni ne pose
// d'enchaîné (menus du fondu et de la jonction) ; « Fondu d'entrée / de sortie » ne fait que poser, grisé avec la raison.
test('clic droit d’un bloc : « Fondu d’entrée/de sortie » pose seulement, grisé quand tous l’ont ou bord enchaîné', () => {
  const plain = blockMenu({ t, keys, hasClip: false });
  assert.equal(plain.find((item) => item.action === 'fadeIn').label, 'workshop:bar.fadeIn');
  assert.equal(plain.find((item) => item.action === 'fadeIn').disabled, false);
  const faded = blockMenu({ t, keys, hasClip: false, fadeIn: 'present', fadeOut: 'crossfade' });
  const fadeIn = faded.find((item) => item.action === 'fadeIn');
  const fadeOut = faded.find((item) => item.action === 'fadeOut');
  assert.deepEqual([fadeIn.disabled, fadeIn.sub], [true, 'workshop:menu.fade.present']);
  assert.deepEqual([fadeOut.disabled, fadeOut.sub], [true, 'workshop:refusal.fadeOnCrossfade']);
  assert.ok(!faded.some((item) => item.action === 'crossfade'), 'plus d’enchaîné dans le menu du bloc');
});
