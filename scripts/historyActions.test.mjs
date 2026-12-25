// Annulation visible : chaque type d'étape a son libellé (FR/EN/IT), aucune étape
// n'est poussée sans type, Annuler et Rétablir sont symétriques, et une rafale
// ne produit qu'une notification.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runner } from './reactHookDriver.mjs';
import { createTestI18n } from './i18nTestSetup.mjs';
import './tauriDiskHarness.mjs';

const { useProjectStore } = await import('../src/store/projectStore.js');
const { normalizeProjectData, findEntryById } = await import('../src/store/projectModel.js');
const { ADVANCED_GESTURE_NAMES, advancedGestures, presence } = await import('../src/store/projectModel/advancedGestures.js');
const actions = await import('../src/store/historyActions.js');
const { createHistoryNoticeController, HISTORY_NOTICE_DURATION_MS } = await import('../src/store/historyNotice.js');
const { HISTORY_ACTION_TYPES, GENERIC_HISTORY_TYPE, historyAction, describeHistoryStep, translateHistoryStep, graphHistoryAction } = actions;

// ── Table complète : type -> paramètres d'essai -> phrases FR attendues ─────
// L'oracle est écrit ici, indépendamment de la table de production.
const N = { name: 'Hayate' };
const C = { count: 3 };
const EXPECTED_FR = {
  'project-rename': [N, 'renommage du projet en “Hayate”'],
  'root-rename': [N, 'renommage de la racine en “Hayate”'],
  'end-rename': [N, 'renommage du message de fin en “Hayate”'],
  'project-update': [{}, 'modification du projet'],
  'pack-metadata': [{}, 'modification des informations du pack'],
  'story-audio': [{}, 'choix de l’audio du récit'],
  'root-media': [{}, 'modification de l’image ou du son de la racine'],
  'global-option': [{}, 'modification d’une option du pack'],
  'end-message-edit': [{}, 'modification du message de fin'],
  'end-message-playback': [{}, 'modification de la lecture du message de fin'],
  'end-message-add': [{}, 'ajout du message de fin'],
  'end-message-attach': [{}, 'rattachement de la fin d’une histoire au message de fin global'],
  'end-message-remove': [{}, 'suppression du message de fin'],
  'pack-sheet': [{}, 'modification de la fiche du pack'],
  'menu-add': [{}, 'ajout d’un dossier'],
  'entry-rename': [N, 'renommage de “Hayate”'],
  'menu-update': [N, 'modification du dossier “Hayate”'],
  'item-update': [N, 'modification de “Hayate”'],
  'menu-delete': [N, 'suppression du dossier “Hayate”'],
  'entry-delete': [N, 'suppression de “Hayate”'],
  'menu-promote': [N, 'promotion du dossier “Hayate” à la racine'],
  'root-demote': [{}, 'regroupement de la racine dans un dossier'],
  'story-add': [N, 'ajout de l’histoire “Hayate”'],
  'zip-add': [N, 'ajout du pack “Hayate”'],
  'items-update': [C, 'modification de 3 éléments'],
  'entries-delete': [C, 'suppression de 3 éléments'],
  'stories-assemble': [{}, 'assemblage des histoires'],
  'zip-extract': [{}, 'extraction d’un pack en éléments modifiables'],
  'entries-paste': [C, 'collage de 3 éléments'],
  'entries-move': [C, 'déplacement de 3 éléments'],
  'entry-duplicate': [N, 'duplication de “Hayate”'],
  'entries-reorder': [{}, 'réorganisation des éléments'],
  'media-unlink': [{}, 'retrait d’un média des éléments'],
  'media-relink': [{}, 'reliaison de médias manquants'],
  'media-move': [{}, 'déplacement d’un média'],
  'media-list-import': [{}, 'import d’une liste de médias'],
  'media-follow': [{}, 'ajout d’un abonnement média'],
  'pack-import': [{}, 'import d’un pack'],
  'audio-trim': [{}, 'coupe des sons'],
  'audio-replace-all': [C, 'remplacement d’un son à 3 endroits'],
  'audio-assign-recit': [N, 'association du récit de “Hayate”'],
  'audio-assign-selection': [N, 'association de l’audio de sélection de “Hayate”'],
  'audio-replace-recit': [N, 'remplacement du récit de “Hayate”'],
  'audio-replace-selection': [N, 'remplacement de l’audio de sélection de “Hayate”'],
  'set-stage-controls': [{}, 'modification des commandes d’un Écran'],
  'set-stages-controls': [C, 'modification des commandes de 3 Écrans'],
  'set-stage-transition': [{}, 'modification d’une transition d’Écran'],
  'connect-stage-to-empty-action': [{}, 'raccordement d’un Écran à une liste de choix'],
  'insert-action-option': [{}, 'ajout d’une option à une liste de choix'],
  'set-action-option-target': [{}, 'changement de destination d’une option'],
  'reorder-action-options': [{}, 'réorganisation des options d’une liste de choix'],
  'remove-action-option': [{}, 'retrait d’une option d’une liste de choix'],
  'repoint-media': [{}, 'changement de fichier d’un média'],
  'set-stage-media': [{}, 'changement de média d’un Écran'],
  'stage-pictograms': [{}, 'application de pictogrammes à des Écrans'],
  'create-stage': [{}, 'création d’un Écran'],
  'create-action': [{}, 'création d’une liste de choix'],
  'create-construction': [{}, 'création d’un groupe d’éléments'],
  'create-linked-node': [{}, 'création d’un élément relié'],
  'paste-subgraph': [C, 'collage de 3 éléments'],
  'delete-stage': [{}, 'suppression d’un Écran'],
  'delete-action': [{}, 'suppression d’une liste de choix'],
  'delete-subgraph': [C, 'suppression de 3 éléments'],
  'set-document-metadata': [{}, 'modification des informations du document'],
  'set-node-name': [N, 'renommage de “Hayate”'],
  'clear-node-name': [{}, 'effacement du nom d’un élément'],
  'set-node-color': [C, 'changement de couleur de 3 éléments'],
  'set-square-one': [{}, 'choix de l’Écran d’entrée'],
  'set-authored-position': [{}, 'déplacement d’un élément'],
  'set-authored-positions': [C, 'déplacement de 3 éléments'],
  'apply-view-layout': [{}, 'application d’une disposition'],
  'apply-layout-to-authoring': [{}, 'enregistrement de la disposition dans le document'],
  'set-position-export-disposition': [{}, 'choix d’export pour la position d’un élément'],
  'set-opaque-export-disposition': [{}, 'choix d’export pour un champ conservé'],
  'flatten-known-group': [{}, 'mise à plat d’un groupe'],
  'insert-example': [{}, 'insertion d’un exemple'],
};

test('chaque type d’étape a son libellé FR, Annulé puis Rétabli', () => {
  const types = Object.keys(HISTORY_ACTION_TYPES).filter((type) => type !== GENERIC_HISTORY_TYPE);
  assert.deepEqual([...types].sort(), Object.keys(EXPECTED_FR).sort(), 'table de production et oracle couvrent les mêmes types');
  for (const [type, [params, phrase]] of Object.entries(EXPECTED_FR)) {
    const action = historyAction(type, params);
    assert.equal(action.type, type);
    assert.equal(translateHistoryStep(action, 'undo'), `Annulé : ${phrase}`, type);
    assert.equal(translateHistoryStep(action, 'redo'), `Rétabli : ${phrase}`, type);
  }
});

test('un nombre au singulier utilise la forme singulière', () => {
  assert.equal(translateHistoryStep(historyAction('entries-delete', { count: 1 }), 'undo'), 'Annulé : suppression de 1 élément');
  assert.equal(translateHistoryStep(historyAction('set-node-color', { count: 1 }), 'redo'), 'Rétabli : changement de couleur d’un élément');
});

test('une étape sans type connu ou sans nombre valide affiche le libellé générique', () => {
  assert.equal(translateHistoryStep(null, 'undo'), 'Annulé : dernière modification');
  assert.equal(translateHistoryStep(undefined, 'redo'), 'Rétabli : dernière modification');
  assert.equal(translateHistoryStep(historyAction('type-inconnu'), 'undo'), 'Annulé : dernière modification');
  assert.equal(translateHistoryStep({ type: 'type-inconnu', params: {} }, 'redo'), 'Rétabli : dernière modification');
  assert.equal(translateHistoryStep(historyAction('entries-delete'), 'undo'), 'Annulé : dernière modification');
  assert.equal(translateHistoryStep(historyAction('entries-delete', { count: 0 }), 'undo'), 'Annulé : dernière modification');
});

test('un élément sans nom est dit « sans nom », jamais une paire de guillemets vide', () => {
  assert.equal(translateHistoryStep(historyAction('entry-delete', { name: '   ' }), 'undo'), 'Annulé : suppression de “sans nom”');
  assert.equal(describeHistoryStep(historyAction('entry-rename', { name: 'a'.repeat(200) }), 'undo').params.name.length, 40);
});

test('les trois langues ont chaque clé du tableau, sans paramètre non résolu', () => {
  const i18n = createTestI18n();
  for (const language of ['fr', 'en', 'it']) {
    const fixed = i18n.getFixedT(language);
    for (const [type, [params]] of Object.entries(EXPECTED_FR)) {
      for (const direction of ['undo', 'redo']) {
        const { key, params: resolved } = describeHistoryStep(historyAction(type, params), direction);
        const namespace = key.split(':')[0];
        const text = fixed(key.slice(namespace.length + 1), { ns: namespace, ...resolved });
        assert.ok(text && !text.includes('{{') && text !== key.slice(namespace.length + 1), `${language} ${type} ${direction}: ${text}`);
        assert.ok(text.includes(resolved.name ?? ''), `${language} ${type}: ${text}`);
        assert.ok(resolved.count === undefined || resolved.count === 1 || text.includes(String(resolved.count)), `${language} ${type}: ${text}`);
      }
    }
    assert.match(fixed('history.generic.undone', { ns: 'tree' }), /\S/);
    assert.match(fixed('history.unnamed', { ns: 'tree' }), /\S/);
  }
});

// ── Graphe : un type par geste d'auteur ─────────────────────────────────────

test('tout geste d’auteur du graphe a un type d’étape', () => {
  for (const name of ADVANCED_GESTURE_NAMES) {
    assert.ok(Object.hasOwn(HISTORY_ACTION_TYPES, name), `geste sans type d’étape : ${name}`);
    const action = graphHistoryAction({ gesture: name, stageUuids: ['a', 'b'], paths: ['p'], positions: [1, 2], subgraph: { stages: [1], actions: [] }, update: presence.value('X') }, null);
    assert.equal(action.type, name, name);
  }
  assert.equal(graphHistoryAction(null, { kind: 'insert-example' }).type, 'insert-example');
  assert.equal(graphHistoryAction(null, null).type, GENERIC_HISTORY_TYPE);
});

test('les paramètres du geste voyagent : nombre de nœuds, nom saisi, nom effacé', () => {
  assert.deepEqual(graphHistoryAction(advancedGestures.setStagesControls(['a', 'b', 'c'], { wheel: presence.value(true) })).params, { count: 3 });
  assert.deepEqual(graphHistoryAction(advancedGestures.setNodeColor(['x', 'y'], 'red')).params, { count: 2 });
  assert.deepEqual(graphHistoryAction(advancedGestures.deleteSubgraph({ stages: ['a'], actions: ['b', 'c'], options: [], transitions: [] })).params, { count: 3 });
  assert.deepEqual(graphHistoryAction(advancedGestures.setNodeName({ kind: 'stage', uuid: 'u' }, presence.value('Hayate'))).params, { name: 'Hayate' });
  assert.equal(graphHistoryAction(advancedGestures.setNodeName({ kind: 'stage', uuid: 'u' }, presence.null())).type, 'clear-node-name');
  assert.equal(graphHistoryAction(advancedGestures.setNodeName({ kind: 'stage', uuid: 'u' }, presence.value('  '))).type, 'clear-node-name');
});

// ── Aucune étape poussée sans type : analyse du source ──────────────────────

function sources(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(js|jsx)$/.test(name) ? [path] : [];
  });
}

// Texte de l'appel dont la parenthèse ouvrante est à `open` (chaînes et commentaires ignorés).
function callText(source, open) {
  let depth = 0;
  let quote = null;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = null;
    } else if (char === '/' && source[index + 1] === '/') {
      index = source.indexOf('\n', index);
      if (index < 0) break;
    } else if (char === '/' && source[index + 1] === '*') {
      index = source.indexOf('*/', index) + 1;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(open, index + 1);
    }
  }
  return source.slice(open);
}

// Arguments de premier niveau d'un texte d'appel `(a, b, c)`.
function topLevelArguments(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char.charCodeAt(0) === 92) index += 1;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) {
      depth -= 1;
      if (depth === 0) { parts.push(text.slice(start, index).trim()); break; }
    } else if (char === ',' && depth === 1) { parts.push(text.slice(start, index).trim()); start = index + 1; }
  }
  return parts.filter((part, index, all) => part !== '' || index < all.length - 1);
}

const TYPED_ACTION = /^(?:graphHistoryAction|historyAction)\(|^action$/;
// Un appel est typé si l'action est au bon endroit et construite par historyAction
// (ou transmise sous le nom `action`). Une phrase « action » ailleurs ne compte pas.
export function untypedCall(name, text) {
  const args = topLevelArguments(text);
  if (name === 'setProject') {
    const options = args[1] ?? '';
    return !(/^\{/.test(options)
      && (/(?:^|[{,]\s*)action\s*:\s*(?:graphHistoryAction|historyAction)\(/.test(options) || /[{,]\s*action\s*[,}]/.test(options)));
  }
  const position = name === 'commitDepthMutation' ? 2 : 1;
  return !TYPED_ACTION.test(args[position] ?? '');
}

test('le détecteur refuse une étape sans type réel', () => {
  assert.equal(untypedCall('setProject', '(x)'), true);
  assert.equal(untypedCall('setProject', '(x, { historyGroup })'), true);
  assert.equal(untypedCall('setProject', '(x, historyAction(HISTORY_TYPE.ROOT_MEDIA))'), true, 'forme positionnelle : le libellé tomberait sur le générique');
  assert.equal(untypedCall('setProject', '(p => ({ ...p, action: 1 }))'), true, 'un mot « action » dans l’updater ne compte pas');
  assert.equal(untypedCall('setProject', '(x, { action: null })'), true);
  assert.equal(untypedCall('setProject', '(x, { action: historyAction(HISTORY_TYPE.ROOT_MEDIA) })'), false);
  assert.equal(untypedCall('setProject', '(x, { historyGroup, action, ...options })'), false);
  assert.equal(untypedCall('commitDepthMutation', '(diagnostic, (v) => v)'), true);
  assert.equal(untypedCall('commitDepthMutation', '(diagnostic, (v) => v, null)'), true);
  assert.equal(untypedCall('commitDepthMutation', '(diagnostic, (v) => v, historyAction(HISTORY_TYPE.MENU_ADD))'), false);
  assert.equal(untypedCall('setProjectWithDepthGuard', '(project)'), true);
  assert.equal(untypedCall('setProjectWithDepthGuard', '(project, historyAction(HISTORY_TYPE.PACK_IMPORT))'), false);
  assert.equal(untypedCall('setProjectWithDepthGuard', '(updater, action)'), false);
});

test('aucun point qui empile une étape d’historique n’arrive sans type', () => {
  const root = join(import.meta.dirname, '..', 'src');
  // Appels qui ouvrent une étape : setProject (store et appelants), garde de profondeur.
  const pattern = /\b(?:store\.|liveStore\.|currentStore\.)?(setProject|setProjectWithDepthGuard|commitDepthMutation)\(/g;
  const missing = [];
  let seen = 0;
  for (const file of sources(root)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      const before = source.slice(Math.max(0, match.index - 20), match.index);
      // Déclarations et rappels, pas des appels.
      if (/(?:function|const)\s+$/.test(before) || /\buse(?:Callback|Memo)\($/.test(before)) continue;
      const open = match.index + match[0].length - 1;
      const text = callText(source, open);
      const line = source.slice(0, match.index).split('\n').length;
      seen += 1;
      if (untypedCall(match[1], text)) missing.push(`${relative(root, file)}:${line} ${match[1]}`);
    }
  }
  assert.ok(seen >= 40, `le balayage doit trouver les points d’empilement (${seen})`);
  assert.deepEqual(missing, []);
});

test('un point de commit du graphe note le geste résolu', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'hooks', 'useAdvancedAuthoring.js'), 'utf8');
  assert.match(source, /store\.setProject\(project, \{ action: graphHistoryAction\(gesture, intent\) \}\)/);
});

// ── Store : Annuler / Rétablir rendent l'étape, symétriques ─────────────────

function loaded() {
  const driver = runner(() => useProjectStore());
  let store = driver.render();
  store.loadProject(normalizeProjectData({
    projectType: 'pack', projectName: 'Recueil',
    packMetadata: { uuid: '88888888-8888-4888-8888-888888888888' },
    rootEntries: [
      { id: 'dossier', type: 'menu', name: 'Contes du soir', children: [
        { id: 'conte', type: 'story', name: 'Conte', audio: 'C:/sons/conte.mp3' },
      ] },
      { id: 'hayate', type: 'story', name: 'Hayate', audio: 'C:/sons/h.mp3' },
      { id: 'autre', type: 'story', name: 'Autre', audio: 'C:/sons/a.mp3' },
    ],
  }));
  store = driver.render();
  return { driver, store };
}

const sentence = (step) => translateHistoryStep(step.action, step.direction);

test('Annuler puis Rétablir disent la même étape, dans les deux sens', () => {
  let { driver, store } = loaded();
  store.deleteItem('hayate');
  store = driver.render();
  store.updateItem('autre', { name: 'Renommé' });
  store = driver.render();
  store.bulkDeleteItems(['autre', 'conte']);
  store = driver.render();

  const undone = [];
  for (let n = 0; n < 3; n += 1) { undone.push(sentence(store.undo())); store = driver.render(); }
  assert.deepEqual(undone, [
    'Annulé : suppression de 2 éléments',
    'Annulé : renommage de “Renommé”',
    'Annulé : suppression de “Hayate”',
  ]);
  assert.equal(store.undo(), null, 'rien à annuler : pas de notification');

  const redone = [];
  for (let n = 0; n < 3; n += 1) { redone.push(sentence(store.redo())); store = driver.render(); }
  assert.deepEqual(redone, [
    'Rétabli : suppression de “Hayate”',
    'Rétabli : renommage de “Renommé”',
    'Rétabli : suppression de 2 éléments',
  ]);
  assert.equal(store.redo(), null);

  // Un aller-retour supplémentaire reste juste.
  assert.equal(sentence(store.undo()), 'Annulé : suppression de 2 éléments');
  store = driver.render();
  assert.equal(sentence(store.redo()), 'Rétabli : suppression de 2 éléments');
});

test('la frappe d’un nom en rafale reste un seul « renommage », avec le nom final du groupe', () => {
  let { driver, store } = loaded();
  for (const text of ['H', 'Ha', 'Hay']) {
    store.updateItem('hayate', { name: text });
    store = driver.render();
  }
  // Changement d'attente explicite : la note suit la dernière frappe du groupe (avant : première frappe, “H”).
  assert.equal(sentence(store.undo()), 'Annulé : renommage de “Hay”');
  store = driver.render();
  assert.equal(findEntryById(store.project, 'hayate').name, 'Hayate');
  assert.equal(store.canUndo, false);
});

test('une nouvelle modification après un Annuler remplace l’étape à rétablir', () => {
  let { driver, store } = loaded();
  store.deleteItem('hayate');
  store = driver.render();
  store.undo();
  store = driver.render();
  store.deleteItem('autre');
  store = driver.render();
  assert.equal(store.redo(), null);
  assert.equal(sentence(store.undo()), 'Annulé : suppression de “Autre”');
});

test('une étape poussée sans type retombe sur le libellé générique, dans les deux sens', () => {
  let { driver, store } = loaded();
  store.setProject((project) => ({ ...project, projectName: 'Autre nom' }));
  store = driver.render();
  assert.equal(sentence(store.undo()), 'Annulé : dernière modification');
  store = driver.render();
  assert.equal(sentence(store.redo()), 'Rétabli : dernière modification');
});

test('la relocalisation de l’historique garde les libellés', () => {
  let { driver, store } = loaded();
  store.deleteItem('hayate');
  store = driver.render();
  store.relocateHistory((project) => ({ ...project }));
  store = driver.render();
  assert.equal(sentence(store.undo()), 'Annulé : suppression de “Hayate”');
});

// ── Une seule notification en rafale ────────────────────────────────────────

test('une rafale de Ctrl+Z met à jour la même notification et renouvelle sa séquence', () => {
  let shown = null;
  let shows = 0;
  const controller = createHistoryNoticeController({
    show: (notice) => { shown = notice; shows += 1; },
    hide: () => { shown = null; },
  });
  const step = (name) => ({ direction: 'undo', action: historyAction('entry-delete', { name }) });
  for (const name of ['A', 'B', 'C', 'D', 'E']) controller.announce(step(name));
  assert.equal(shows, 5);
  assert.equal(shown.action.params.name, 'E', 'le texte suit le dernier geste');
  assert.equal(shown.sequence, 5);
  controller.announce(step('E'));
  assert.equal(shown.sequence, 6, 'un texte identique redémarre aussi le minuteur de la carte');
  controller.close();
  assert.equal(shown, null);
});

test('une étape absente (rien à défaire) n’annonce rien, et Rétablir suit la même notification', () => {
  const shown = [];
  const controller = createHistoryNoticeController({ show: (notice) => shown.push(notice), hide: () => {} });
  controller.announce(null);
  assert.equal(shown.length, 0);
  controller.announce({ direction: 'undo', action: historyAction('menu-add') });
  controller.announce({ direction: 'redo', action: historyAction('menu-add') });
  assert.deepEqual(shown.map((notice) => notice.direction), ['undo', 'redo']);
});

test('la notification Annuler / Rétablir garde quatre secondes de visibilité', () => {
  assert.equal(HISTORY_NOTICE_DURATION_MS, 4000);
});
