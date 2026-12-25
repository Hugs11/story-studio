// « Simuler depuis ici » sur une liste de choix : le dialogue qui fait choisir
// l'occurrence de départ.
//
// Un Écran peut figurer deux fois dans la même liste (A, B, A), ou dans deux
// listes. Le départ n'est donc pas un Écran mais **une occurrence** : la liste
// et son rang. C'est ce que la Lunii fait — elle arrive toujours sur un Écran par
// une liste et un rang, et la molette défile depuis là. Le dialogue réel est
// rendu ; seul l'ordonnanceur de hooks est doublé.

import test from 'node:test';
import assert from 'node:assert/strict';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';

const { setI18n } = await import('react-i18next');
setI18n(createTestI18n());
const { ListenFromActionDialog, actionDestinations, listenStartFrom } = await import(
  '../src/components/AdvancedWorkspace/ListenFromActionDialog.jsx'
);

const LIST = '/actionNodes/@id=a1#0';

function listIndex(edges) {
  return {
    byPath: new Map([
      ['/s1', { kind: 'stage', path: '/s1', label: { label: 'Forêt', isFallback: false }, node: {} }],
      ['/s2', { kind: 'stage', path: '/s2', label: { label: 'Rivière', isFallback: false }, node: {} }],
      [LIST, { kind: 'action', path: LIST, node: { id: 'a1' } }],
    ]),
    outgoing: new Map([[LIST, edges]]),
    entries: [],
  };
}

// A, B, A : « Forêt » aux rangs 0 et 2.
const A_B_A = [
  { edgeId: 'e0', to: '/s1', ordinal: 0 },
  { edgeId: 'e1', to: '/s2', ordinal: 1 },
  { edgeId: 'e2', to: '/s1', ordinal: 2 },
];

function elementsOf(dialog) {
  openNotebook();
  try {
    dialog.render();
    return closeNotebook();
  } catch (error) {
    closeNotebook();
    throw error;
  }
}

test('le départ choisi est l’occurrence, pas l’Écran seul', () => {
  const destinations = actionDestinations(listIndex(A_B_A), LIST);
  assert.deepEqual(listenStartFrom(LIST, destinations[2]), {
    stagePath: '/s1',
    origin: { actionNodeId: LIST, optionIdx: 2 },
  });
  assert.deepEqual(listenStartFrom(LIST, destinations[0]).origin, { actionNodeId: LIST, optionIdx: 0 });
  assert.equal(listenStartFrom(LIST, { ...destinations[0], state: 'null', targetPath: null }), null);
});

test('choisir la dernière occurrence d’un Écran présent deux fois part de ce rang', () => {
  const started = [];
  const dialog = runner(() => ListenFromActionDialog({
    index: listIndex(A_B_A),
    inspected: { path: LIST, label: { label: 'Choix', isFallback: false } },
    onCancel: () => {},
    onListen: (...args) => started.push(args),
  }));
  let radios = elementsOf(dialog).filter((element) => element.props?.type === 'radio');
  assert.equal(radios.length, 3);
  assert.equal(new Set(radios.map((radio) => radio.props.value)).size, 3,
    'deux occurrences vers le même Écran sont deux choix distincts');

  radios[2].props.onChange();
  const elements = elementsOf(dialog);
  radios = elements.filter((element) => element.props?.type === 'radio');
  assert.deepEqual(radios.map((radio) => radio.props.checked), [false, false, true],
    'seule l’occurrence choisie est cochée');

  elements.find((element) => typeof element.props?.onConfirm === 'function').props.onConfirm();
  assert.deepEqual(started, [['/s1', { actionNodeId: LIST, optionIdx: 2 }]]);
});
