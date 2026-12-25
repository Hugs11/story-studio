// Relecture et application par lot dans l'éditeur par menus. Les attentes sont écrites à la main. Le moteur de
// suggestion, le store et la voie des fichiers sont les vrais ; seul le disque est en mémoire.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { installMountedDom } from './treeMountedDom.mjs';
import './chromeBench.mjs';
import { beginProjectMediaOutput } from '../src/store/projectMediaOutput.js';
import { collectMediaLibrary } from '../src/store/mediaLibrary.js';
import { createProjectPictogramFiles } from '../src/pictograms/projectPictogramFiles.js';
import { capturePictogramWork, PICTOGRAM_ASSIGNMENT } from '../src/pictograms/pictogramAssignment.js';
import { applyPictogramBatch, writeEntryPictograms } from '../src/pictograms/pictogramBatchAssignment.js';
import { createSuggestionIndex, suggestPictograms } from '../src/pictograms/suggestions.js';
import { pictogramSuggestionContext } from '../src/pictograms/suggestionContext.js';
import { sharedDrawingAliases } from '../src/pictograms/catalog.js';
import { titleImageUpdate } from '../src/components/editors/multiEditorBatchTargets.js';
import { pictogramBatchTargets, withSuggestionContext } from '../src/pictograms/batchTargets.js';
import {
  addGroupReplacements, applyBatchResults, BATCH_FILTERS, BATCH_RESULT, batchChanges, batchMatches, batchSummary,
  chooseRowPictogram, createBatchDraft, diversifyBatch, filterBatchRows, pageOfRows, PICTOGRAM_CHOICE,
  removeGroupReplacements, setEmptyRowsChecked, setRowChecked,
} from '../src/pictograms/batchDraft.js';

registerHooks({ resolve(id, ctx, next) { return next(id.endsWith('/projectModel') ? `${id}.js` : id, ctx); } });
const { useProjectStore } = await import('../src/store/projectStore.js');

const root = new URL('../', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const manifest = read('src/pictograms/manifest.json');
const index = createSuggestionIndex({
  rules: read('src/pictograms/suggestionRules.json'), manifest, names: read('src/locales/fr/pictograms.json'),
  keywords: read('src/pictograms/keywords/fr.json'), language: 'fr',
});
const bytesOf = (key) => new Uint8Array(readFileSync(fileURLToPath(new URL(`public/pictograms/picto-${key}.png`, root))));

const LICORNE = '1f984';
const BALEINE = '1f40b';
const CREPES = '1f95e';
const OEUF = '1f95a';
const CADEAU = '1f381';
const SAPIN = '1f332';
const LOUP = '1f43a';
const CHEVRE = '1f410';
const RENARD = '1f98a';
const CHAT = '1f408';
const SOURIS = '1f401';
const TRAIN = '1f686';
const PLAGE = '1f3d6-fe0f';
const LUNE = '1f319';
const FUSEE = '1f680';
const HIBOU = '1f989';

const story = (id, name, itemImage = null) => ({ id, type: 'story', name, itemImage });
const menu = (id, name, children = [], fields = {}) => ({ id, type: 'menu', name, image: null, autoBlackImage: false, children, ...fields });
const ids = (rows) => rows.map((row) => row.id);
const rowOf = (draft, id) => draft.rows.find((row) => row.id === id);

// Brouillon d'une sélection, comme à l'ouverture de la fenêtre ; `known` : dessins reconnus par image.
function draftOf(project, selected, known = {}) {
  const { targets } = pictogramBatchTargets(project, selected);
  return createBatchDraft(withSuggestionContext(project, targets).map((item) => ({
    ...item,
    suggestions: suggestPictograms(index, item.suggestion),
    currentKeys: known[item.observed] ?? [],
  })), { aliases: sharedDrawingAliases(manifest) });
}

const LEO_TITLES = ['Le doudou', 'La baleine', 'La Chandeleur et les crêpes !', 'La chasse aux œufs', 'Noël et les cadeaux', 'Les poux', 'La balade en forêt'];
const leoProject = () => ({
  rootEntries: [menu('leo', 'Léo la licorne', LEO_TITLES.map((title, i) => story(`l${i}`, `Léo la licorne, ${title}`, i === 0 ? '/ws/perso.png' : '/ws/licorne.png')))],
});
const LEO_KNOWN = { '/ws/licorne.png': [LICORNE] };

const EVENING = [
  'Petit Ours prend le train', 'Petit Ours à la plage', 'Petit Ours sur la Lune', 'Un drôle de bruit', 'Le château du dragon',
  'Léo et son doudou', 'Le loup et les chevreaux', 'Le loup et le renard', 'Les trois petits cochons', 'Une surprise pour Léa',
  'La fusée de Zoé', 'Le bal des papillons', 'Le chat botté', 'Le chat et la souris', 'La princesse et la grenouille',
  'La forêt enchantée', 'Le grand départ', 'La baleine et le navire', 'Le cadeau de Noël', 'La rentrée à l’école',
  'Le lion et le singe', 'La danse de la pluie', 'Le ciel étoilé', 'La petite maison',
];
const EVENING_IMAGES = { 5: '/ws/licorne.png', 10: '/ws/fusee.png', 18: '/ws/sapin.png' };
const EVENING_KNOWN = { '/ws/licorne.png': [LICORNE], '/ws/fusee.png': [FUSEE], '/ws/sapin.png': ['1f384'] };
const eveningProject = () => ({
  rootEntries: [menu('soir', 'Les aventures du soir', EVENING.map((title, i) => story(`e${i}`, title, EVENING_IMAGES[i] ?? null)))],
});
const eveningDraft = () => draftOf(eveningProject(), EVENING.map((_, i) => `e${i}`), EVENING_KNOWN);

test('Léo, dossier entier : sept images protégées, une sans proposition, six remplacements possibles', () => {
  const draft = draftOf(leoProject(), LEO_TITLES.map((_, i) => `l${i}`), LEO_KNOWN);
  const summary = batchSummary(draft);
  assert.equal(summary.total, 7);
  assert.equal(summary.illustrated, 7);
  assert.equal(summary.kept, 7);
  assert.equal(summary.withoutProposal, 1);
  assert.equal(rowOf(draft, 'l5').proposal, null);
  assert.equal(summary.changes, 0);
  assert.equal(summary.duplicates, 0);
  assert.equal(summary.replacementsLeft, 6);
  // La case globale ne porte que sur les champs vides : ici, aucun.
  assert.equal(summary.emptySelectable, 0);
  assert.equal(batchSummary(setEmptyRowsChecked(draft, true)).changes, 0);
});

test('Léo, plage manuelle : pistes dans l’ordre, deux remplacements choisis, choix annulable', () => {
  const selected = ['l6', 'l1', 'l4', 'l2', 'l5', 'l3'];
  let draft = draftOf(leoProject(), selected, LEO_KNOWN);
  assert.deepEqual(ids(draft.rows), ['l1', 'l2', 'l3', 'l4', 'l5', 'l6'], 'ordre du projet, pas des clics');
  assert.deepEqual(draft.rows.map((row) => row.proposal), [BALEINE, CREPES, OEUF, CADEAU, null, SAPIN]);
  assert.equal(batchSummary(draft).changes, 0);
  assert.equal(batchSummary(draft).replacementsLeft, 5);
  draft = setRowChecked(setRowChecked(draft, 'l1', true), 'l4', true);
  assert.equal(batchSummary(draft).duplicates, 0);
  assert.deepEqual(batchChanges(draft).map(({ id, observed, key }) => [id, observed, key]), [
    ['l1', '/ws/licorne.png', BALEINE], ['l4', '/ws/licorne.png', CADEAU],
  ]);
});

test('même proposition en fiche, en sélection partielle et en lot entier', () => {
  const project = leoProject();
  const fiche = suggestPictograms(index, pictogramSuggestionContext(project, 'l5'));
  assert.equal(fiche.reliableKey, null);
  assert.ok(fiche.candidates.some((candidate) => candidate.key === LICORNE && !candidate.reliable), 'la licorne reste une idée');
  assert.equal(rowOf(draftOf(project, ['l5']), 'l5').proposal, null);
  assert.equal(rowOf(draftOf(project, ['l1', 'l5']), 'l5').proposal, null);
  for (const selected of [['l1'], LEO_TITLES.map((_, i) => `l${i}`)]) assert.equal(rowOf(draftOf(project, selected), 'l1').proposal, BALEINE);
});

test('24 histoires : 17 → 0 → 17, 19 avec les remplacements, 18 puis 1 avec un remplacement manuel', () => {
  const opened = eveningDraft();
  const changes = (draft) => batchSummary(draft).changes;
  const start = batchSummary(opened, BATCH_FILTERS.NO_PROPOSAL);
  assert.deepEqual(
    [start.changes, start.withoutProposal, start.illustrated, start.kept, start.leftEmpty, start.hidden, start.emptyState],
    [17, 4, 3, 3, 4, 17, 'all'],
  );
  const cleared = setEmptyRowsChecked(opened, false);
  assert.equal(changes(cleared), 0);
  assert.equal(batchSummary(cleared).emptyState, 'none');
  assert.equal(changes(setEmptyRowsChecked(cleared, true)), 17);

  const grouped = addGroupReplacements(opened);
  assert.equal(start.replacementsLeft, 2, 'la fusée est déjà en place');
  assert.deepEqual([changes(grouped), batchSummary(grouped).replacements, batchSummary(grouped).groupReplacements], [19, 2, 2]);
  assert.equal(batchSummary(grouped).emptyState, 'all', 'un remplacement ne change pas l’état de la case globale');

  let manual = setRowChecked(opened, 'e18', true);
  assert.equal(changes(manual), 18);
  manual = addGroupReplacements(manual);
  assert.equal(changes(manual), 19);
  manual = removeGroupReplacements(manual);
  assert.equal(changes(manual), 18);
  manual = setEmptyRowsChecked(manual, false);
  assert.deepEqual(batchChanges(manual).map((change) => change.id), ['e18']);

  const partial = setRowChecked(opened, 'e0', false);
  assert.equal(batchSummary(partial).emptyState, 'partial');
  assert.equal(rowOf(setRowChecked(opened, 'e10', true), 'e10').checked, false, 'un dessin déjà en place ne se coche pas');
  assert.equal(rowOf(setRowChecked(opened, 'e3', true), 'e3').checked, false, 'une ligne sans proposition ne se coche pas');
});

// Attentes sans moteur : trois lignes au même dessin, dont une image conservée.
const reliable = (...keys) => ({ candidates: keys.map((key) => ({ key, reliable: true })), reliableKey: keys[0] ?? null });
const item = (id, suggestions, fields = {}) => ({
  id, target: { nodeType: 'story', entryId: id, field: 'itemImage' }, name: id, observed: null, currentKeys: [], suggestions, ...fields,
});

test('deux doublons sur deux pages, image conservée identique informative, puis zéro', () => {
  const fillers = Array.from({ length: 6 }, (_, i) => item(`vide${i}`, reliable()));
  let draft = createBatchDraft([
    item('a', reliable(LOUP)), ...fillers, item('b', reliable(LOUP)),
    item('garde', reliable(HIBOU), { observed: '/ws/loup.png', currentKeys: [LOUP] }),
    item('inconnue', reliable(HIBOU), { observed: '/ws/photo.png' }),
  ]);
  const duplicates = (value) => ids(filterBatchRows(value, BATCH_FILTERS.DUPLICATES));
  assert.deepEqual(duplicates(draft), ['a', 'b']);
  const pages = [0, 1].map((page) => ids(pageOfRows(draft.rows, page, 6).rows));
  assert.ok(pages[0].includes('a') && pages[1].includes('b'));
  assert.equal(batchMatches(draft).keptMatchOf.get('b').id, 'garde');
  assert.equal(batchSummary(draft).kept, 2);

  draft = setRowChecked(draft, 'a', false);
  assert.deepEqual(duplicates(draft), []);
  assert.equal(batchMatches(draft).keptMatchOf.get('b').id, 'garde', 'la correspondance reste signalée');
  assert.equal(batchSummary(draft).kept, 2);
  // Un choix manuel compte comme les autres.
  assert.deepEqual(duplicates(chooseRowPictogram(draft, 'vide0', LOUP)), ['vide0', 'b']);
});

test('deux clés au rendu identique font un doublon', () => {
  const aliases = sharedDrawingAliases(manifest);
  assert.equal(aliases['1f4c0'], '1f4bf');
  const draft = createBatchDraft([item('a', reliable('1f4bf')), item('b', reliable('1f4c0'))], { aliases });
  assert.equal(batchSummary(draft).duplicates, 2);
});

test('Petit Ours : trois dessins distincts ; diversifier sépare les loups et les chats', () => {
  let draft = eveningDraft();
  assert.deepEqual(draft.rows.slice(0, 3).map((row) => row.proposal), [TRAIN, PLAGE, LUNE]);
  assert.deepEqual(ids(filterBatchRows(draft, BATCH_FILTERS.DUPLICATES)), ['e6', 'e7', 'e12', 'e13']);
  draft = diversifyBatch(draft);
  assert.deepEqual(['e6', 'e7', 'e12', 'e13'].map((id) => rowOf(draft, id).proposal), [LOUP, RENARD, CHAT, SOURIS]);
  assert.equal(batchSummary(draft).duplicates, 0);
  assert.equal(batchSummary(draft).changes, 17);
  assert.equal(diversifyBatch(draft), draft, 'plus rien à séparer');
});

test('diversifier respecte choix manuels, images protégées et lignes décochées ; sans alternative, le doublon reste', () => {
  let draft = eveningDraft();
  draft = chooseRowPictogram(draft, 'e7', LOUP);
  draft = setRowChecked(draft, 'e13', false);
  draft = diversifyBatch(draft);
  assert.equal(rowOf(draft, 'e7').proposal, LOUP);
  assert.equal(rowOf(draft, 'e7').source, PICTOGRAM_CHOICE.MANUAL);
  assert.equal(rowOf(draft, 'e6').proposal, CHEVRE, 'la ligne calculée cède devant le choix manuel');
  assert.equal(rowOf(draft, 'e13').proposal, CHAT, 'ligne décochée intacte');

  const twins = createBatchDraft([item('a', reliable(LOUP)), item('b', reliable(LOUP))]);
  assert.equal(diversifyBatch(twins), twins);
  // L'alternative déjà montrée par une image conservée n'est pas reprise.
  const guarded = createBatchDraft([
    item('a', reliable(LOUP)), item('b', reliable(LOUP, RENARD)),
    item('garde', reliable(), { observed: '/ws/renard.png', currentKeys: [RENARD] }),
  ]);
  assert.equal(diversifyBatch(guarded), guarded);
});

test('choix manuel : coche la ligne, sauf dessin déjà en place ; une page vidée ramène à la dernière', () => {
  let draft = eveningDraft();
  draft = chooseRowPictogram(draft, 'e3', HIBOU);
  assert.deepEqual([rowOf(draft, 'e3').checked, batchSummary(draft).changes], [true, 18]);
  draft = chooseRowPictogram(draft, 'e10', FUSEE);
  assert.equal(rowOf(draft, 'e10').checked, false);
  const rest = filterBatchRows(draft, BATCH_FILTERS.NO_PROPOSAL);
  assert.deepEqual(ids(rest), ['e9', 'e16', 'e21']);
  assert.deepEqual([pageOfRows(rest, 1, 3).page, pageOfRows([], 4, 3).page], [0, 0]);
});

test('sélection mixte : Menu racine, Histoires et Dossiers gardés, le reste écarté et compté, jamais les enfants', () => {
  const project = {
    rootEntries: [
      menu('m1', 'Les loups', [story('s1', 'Le renard')]),
      menu('m2', 'Transparent', [story('s2', 'La chouette', '/ws/perdue.png')], { autoBlackImage: true }),
      { id: 'z1', type: 'zip', name: 'Archive' },
      story('s3', 'Le hibou'),
    ],
  };
  const { targets, ignored } = pictogramBatchTargets(project, ['end-node', 's3', 's2', 'z1', 'm2', 'm1', 'root']);
  assert.deepEqual(targets.map(({ id, target, observed }) => [id, target.field, observed]), [
    ['root', 'rootImage', null], ['m1', 'image', null], ['s2', 'itemImage', '/ws/perdue.png'], ['s3', 'itemImage', null],
  ]);
  assert.deepEqual(ignored, { archives: 1, transparent: 1, others: 1 });
  // Une image dont le fichier manque est protégée comme une autre.
  assert.equal(rowOf(draftOf(project, ['s2']), 's2').checked, false);
});

// ── Application : vrai store, vraie voie des fichiers, disque en mémoire ──

function memoryDisk({ failFor = null, onWrite = null } = {}) {
  const files = new Map();
  const log = [];
  const options = { failFor, onWrite };
  return {
    files,
    log,
    options,
    fs: {
      async join(...parts) { return parts.join('/'); },
      async mkdir() {},
      async writeFile(path, bytes, { createNew } = {}) {
        if (options.failFor && path.includes(options.failFor)) throw new Error('Disque plein (os error 112)');
        if (createNew && files.has(path)) throw new Error('Le fichier existe (os error 17)');
        log.push(`write:${path}`);
        files.set(path, new Uint8Array(bytes));
        await options.onWrite?.(path);
      },
      async readFile(path) { if (!files.has(path)) throw new Error('No such file'); return files.get(path); },
      async remove(path) { log.push(`remove:${path}`); files.delete(path); },
    },
  };
}

async function workspace(t, names, diskOptions) {
  const dom = installMountedDom();
  const rendered = {};
  function App() { rendered.store = useProjectStore(); return null; }
  const container = createRoot(dom.document.createElement('div'));
  t.after(async () => { await act(() => container.unmount()); dom.restore(); });
  await act(() => container.render(h(App)));
  await act(() => rendered.store.setProjectType('pack'));
  const entryIds = [];
  await act(() => {
    for (const name of names) {
      const id = rendered.store.addStory(null, `/ws/${name}.mp3`);
      rendered.store.updateItem(id, { name });
      entryIds.push(id);
    }
  });
  const disk = memoryDisk(diskOptions);
  const files = createProjectPictogramFiles({
    fs: disk.fs,
    expectedHash: async (key) => manifest.pictogrammes[key]?.sha256 ?? null,
    loadCatalogBytes: async (key) => bytesOf(key),
    begin: (context) => beginProjectMediaOutput(context, { invokeCommand: async () => 'Mon projet' }),
  });
  const mediaStorage = { root: '/ws', storage: rendered.store.readProject().storage, ephemeral: false };
  const host = {
    readWorkEpoch: () => rendered.store.workEpochRef.current,
    readProject: () => rendered.store.readProject(),
    readMediaStorage: () => mediaStorage,
    readMediaPaths: () => collectMediaLibrary({ project: rendered.store.readProject() }).map((entry) => entry.path),
  };
  const work = capturePictogramWork({ workEpoch: host.readWorkEpoch(), mediaStorage });
  const recents = [];
  // Application puis report des résultats, comme `applyAppPictogramBatch` et la fenêtre.
  const apply = async (draft) => {
    let outcome;
    await act(async () => {
      outcome = await applyPictogramBatch({
        work, changes: batchChanges(draft), host, files, onAssigned: (key) => recents.push(key),
        write: (items) => writeEntryPictograms(items, rendered.store.updateValidItems),
      });
    });
    const known = { [PICTOGRAM_ASSIGNMENT.ASSIGNED]: BATCH_RESULT.APPLIED, [PICTOGRAM_ASSIGNMENT.UNCHANGED]: BATCH_RESULT.APPLIED };
    const results = new Map([...outcome.results].map(([id, result]) => [id, { ...result, status: known[result.status] ?? result.status }]));
    return { ...outcome, statuses: entryIds.map((id) => outcome.results.get(id)?.status ?? null), draft: applyBatchResults(draft, results) };
  };
  const images = () => entryIds.map((id) => rendered.store.readProject().rootEntries.find((entry) => entry.id === id)?.itemImage ?? null);
  return { rendered, disk, entryIds, apply, images, recents, open: () => draftOf(host.readProject(), entryIds) };
}

const PATH = (key) => `/ws/images-generees/Mon projet/picto-${key}.png`;

test('quinze titres clairs et vides : quinze propositions, une validation, une seule étape à annuler', async (t) => {
  const names = [
    'Le loup', 'Le renard', 'Les trois petits cochons', 'La fusée', 'Le papillon', 'Le chat', 'La souris', 'La baleine',
    'Le lion', 'La grenouille', 'Le château', 'Le dragon', 'La licorne', 'La princesse', 'Le train',
  ];
  const { rendered, disk, apply, images, open } = await workspace(t, names);
  const draft = open();
  assert.equal(batchSummary(draft).changes, 15);
  assert.equal(disk.log.length, 0, 'ouvrir ou annuler ne crée aucun fichier');
  const mark = rendered.store.readHistoryMark().length;
  const { statuses } = await apply(draft);
  assert.deepEqual(statuses, Array(15).fill('assigned'));
  assert.equal(rendered.store.readHistoryMark().length, mark + 1);
  const applied = images();
  assert.ok(applied.every((path) => disk.files.has(path)));
  assert.ok(rendered.store.readProject().rootEntries.every((entry) => entry.autoGenerateImage === false));
  await act(() => { rendered.store.undo(); });
  assert.deepEqual(images(), Array(15).fill(null));
  await act(() => { rendered.store.redo(); });
  assert.deepEqual(images(), applied);
  assert.ok(!disk.log.some((line) => line.startsWith('remove:')), 'annuler ne supprime aucun média');
});

test('application : seuls les deux remplacements cochés changent, une annulation rend les licornes', async (t) => {
  const { rendered, apply, images, entryIds, open } = await workspace(t, LEO_TITLES.map((title) => `Léo la licorne, ${title}`));
  const before = ['/ws/perso.png', ...Array(6).fill('/ws/licorne.png')];
  await act(() => { entryIds.forEach((id, i) => rendered.store.updateItem(id, { itemImage: before[i] })); });
  const opened = open();
  assert.equal(batchSummary(opened).changes, 0);
  const mark = rendered.store.readHistoryMark().length;
  await apply(setRowChecked(setRowChecked(opened, entryIds[4], true), entryIds[1], true));
  const after = [
    '/ws/perso.png', PATH(BALEINE), '/ws/licorne.png', '/ws/licorne.png', PATH(CADEAU), '/ws/licorne.png', '/ws/licorne.png',
  ];
  assert.deepEqual(images(), after);
  assert.equal(rendered.store.readHistoryMark().length, mark + 1);
  await act(() => { rendered.store.undo(); });
  assert.deepEqual(images(), before);
  await act(() => { rendered.store.redo(); });
  assert.deepEqual(images(), after);
});

test('un PNG pour deux lignes au même dessin, un récent par dessin affecté', async (t) => {
  const { disk, apply, images, recents, open } = await workspace(t, ['Le loup', 'Le loup', 'La baleine']);
  await apply(open());
  assert.deepEqual(images(), [PATH(LOUP), PATH(LOUP), PATH(BALEINE)]);
  assert.deepEqual(disk.log, [`write:${PATH(LOUP)}`, `write:${PATH(BALEINE)}`]);
  assert.deepEqual(recents, [BALEINE, LOUP], 'le premier du lot arrive en tête des récents');
});

test('échec au milieu du lot : le reste est appliqué, la relance ne refait pas les succès', async (t) => {
  const { rendered, disk, apply, images, recents, open } = await workspace(t, ['Le loup', 'La baleine', 'Le renard'], { failFor: BALEINE });
  const mark = rendered.store.readHistoryMark().length;
  const first = await apply(open());
  assert.deepEqual(first.statuses, ['assigned', 'failed', 'assigned']);
  assert.deepEqual(images(), [PATH(LOUP), null, PATH(RENARD)]);
  assert.deepEqual(recents, [RENARD, LOUP]);
  assert.equal(rendered.store.readHistoryMark().length, mark + 1);
  assert.equal(batchSummary(first.draft).failed, 1);
  assert.deepEqual(batchChanges(first.draft).map((change) => change.key), [BALEINE]);

  disk.options.failFor = null;
  disk.log.length = 0;
  const second = await apply(first.draft);
  assert.deepEqual(second.statuses, [null, 'assigned', null]);
  assert.deepEqual(disk.log, [`write:${PATH(BALEINE)}`]);
  assert.equal(batchSummary(second.draft).changes, 0);
  assert.equal(batchSummary(second.draft).failed, 0);
  assert.deepEqual(recents, [RENARD, LOUP, BALEINE]);
});

test('image changée et cible supprimée pendant l’écriture : refus signalés, sans écrasement', async (t) => {
  const space = await workspace(t, ['Le loup', 'La baleine', 'Le renard']);
  const { rendered, disk, entryIds, apply, images, open } = space;
  const draft = open();
  let done = false;
  disk.options.onWrite = async () => {
    if (done) return;
    done = true;
    rendered.store.updateItem(entryIds[0], { itemImage: '/ws/photo.png' });
    rendered.store.deleteItem(entryIds[1]);
  };
  const result = await apply(draft);
  assert.deepEqual(result.statuses, ['conflict', 'missing', 'assigned']);
  assert.deepEqual(images(), ['/ws/photo.png', null, PATH(RENARD)]);
  assert.deepEqual([...disk.files.keys()], [PATH(RENARD)], 'les PNG sans usage sont retirés');
  // L'image arrivée entre-temps est désormais protégée ; la cible disparue ne se coche plus.
  const [changed, gone] = result.draft.rows;
  assert.deepEqual([changed.observed, changed.checked], ['/ws/photo.png', false]);
  assert.equal(rowOf(setRowChecked(result.draft, gone.id, true), gone.id).checked, false);
  // Un remplacement explicite repart de la nouvelle image.
  const again = await apply(setRowChecked(result.draft, changed.id, true));
  assert.equal(again.statuses[0], 'assigned');
});

test('tout refusé : aucun changement, aucune étape, aucun récent, aucun fichier', async (t) => {
  const { rendered, disk, entryIds, apply, recents, open } = await workspace(t, ['Le loup', 'La baleine']);
  const draft = open();
  await act(() => { for (const id of entryIds) rendered.store.updateItem(id, { itemImage: `/ws/${id}.png` }); });
  const before = rendered.store.readProject();
  const mark = rendered.store.readHistoryMark();
  const { statuses } = await apply(draft);
  assert.deepEqual(statuses, ['conflict', 'conflict']);
  assert.equal(rendered.store.readProject(), before);
  assert.equal(rendered.store.readHistoryMark(), mark);
  assert.deepEqual([recents.length, disk.files.size], [0, 0]);
});

test('projet changé pendant l’écriture : rien n’est affecté, le PNG créé est retiré', async (t) => {
  const { rendered, disk, apply, recents, open } = await workspace(t, ['Le loup', 'La baleine']);
  const draft = open();
  disk.options.onWrite = async () => { rendered.store.resetProject(); };
  const result = await apply(draft);
  assert.equal(result.stale, true);
  assert.deepEqual(result.statuses, [null, null]);
  assert.equal(rendered.store.canUndo, false);
  assert.deepEqual([recents.length, disk.files.size], [0, 0]);
});

test('un PNG encore désigné par une autre histoire n’est jamais retiré par un refus', async (t) => {
  const { rendered, disk, entryIds, apply, open } = await workspace(t, ['Le loup', 'La baleine']);
  await apply(open());
  const draft = chooseRowPictogram(open(), entryIds[1], LOUP);
  await act(() => rendered.store.updateItem(entryIds[1], { itemImage: '/ws/photo.png' }));
  const { statuses } = await apply(draft);
  assert.equal(statuses[1], 'conflict');
  assert.ok(disk.files.has(PATH(LOUP)));
});

test('updateValidItems : Dossier et enfant dans le même lot, entrées non retenues intactes', async (t) => {
  const { rendered } = await workspace(t, ['Seule']);
  let folder;
  let child;
  await act(() => {
    folder = rendered.store.addMenu();
    child = rendered.store.addStory(folder, '/ws/enfant.mp3');
  });
  const alone = rendered.store.readProject().rootEntries[0];
  let updated;
  await act(() => {
    updated = rendered.store.updateValidItems([alone.id, folder, child, 'inconnu'], (entry) => (entry.id === alone.id ? null
      : { [entry.type === 'menu' ? 'image' : 'itemImage']: `/ws/${entry.type}.png` }));
  });
  assert.deepEqual([...updated].sort(), [folder, child].sort());
  const [first, second] = rendered.store.readProject().rootEntries;
  assert.equal(first.itemImage ?? null, null);
  assert.equal(second.image, '/ws/menu.png');
  assert.equal(second.children[0].itemImage, '/ws/story.png');
});

test('300 lignes : ouverture, bilan et diversification restent rapides', () => {
  const words = ['loup', 'renard', 'château', 'train', 'dragon', 'hibou'];
  const project = { rootEntries: [menu('m', 'Contes', Array.from({ length: 300 }, (_, i) => story(`s${i}`, `Le ${words[i % 6]} et le ${words[(i * 5 + 1) % 6]} ${i}`)))] };
  const draft = draftOf(project, project.rootEntries[0].children.map((entry) => entry.id));
  assert.equal(draft.rows.length, 300);
  const started = performance.now();
  batchSummary(draft);
  diversifyBatch(draft);
  assert.ok(performance.now() - started < 200, 'moins de 200 ms par geste');
});

test('Menu racine et histoires : le titre du pack propose le dessin, une seule étape à annuler', async (t) => {
  const { rendered, entryIds, apply, images } = await workspace(t, ['Le loup']);
  await act(() => rendered.store.setProject((p) => ({
    ...p, rootName: 'Au dodo', packMetadata: { ...p.packMetadata, title: 'Les aventures de la licorne' },
  })));
  const open = () => draftOf(rendered.store.readProject(), [entryIds[0], 'root']);
  const draft = open();
  assert.deepEqual(draft.rows.map((row) => [row.id, row.name, row.proposal, row.checked]), [
    ['root', 'Les aventures de la licorne', LICORNE, true], [entryIds[0], 'Le loup', LOUP, true],
  ]);
  const mark = rendered.store.readHistoryMark().length;
  const { results } = await apply(draft);
  assert.deepEqual([results.get('root').status, results.get(entryIds[0]).status], ['assigned', 'assigned']);
  assert.equal(rendered.store.readHistoryMark().length, mark + 1);
  const covers = () => { const { rootImage, thumbnailImage } = rendered.store.readProject(); return [rootImage, thumbnailImage]; };
  assert.deepEqual([covers(), images()], [[PATH(LICORNE), PATH(LICORNE)], [PATH(LOUP)]]);
  await act(() => { rendered.store.undo(); });
  assert.deepEqual([covers(), images()], [[null, null], [null]]);

  // Image posée entre-temps : la racine est refusée, l’histoire passe.
  await act(() => rendered.store.updateRootMedia('rootImage', '/ws/couverture.png'));
  const late = await apply(draft);
  assert.deepEqual([late.results.get('root').status, late.results.get(entryIds[0]).status], ['conflict', 'assigned']);
  assert.equal(covers()[0], '/ws/couverture.png');
  assert.equal(open().rows[0].checked, false, 'une image existante n’est jamais cochée d’office');
});

test('images-titres groupées : Menu racine et histoire écrits et annulés ensemble', async (t) => {
  const { rendered, entryIds, images } = await workspace(t, ['Le loup']);
  const mark = rendered.store.readHistoryMark().length;
  await act(() => rendered.store.bulkUpdateItems(['root', entryIds[0]], (entry) => titleImageUpdate(entry, `/ws/${entry.type}.png`, true)));
  assert.deepEqual([rendered.store.readProject().rootImage, images()], ['/ws/root.png', ['/ws/story.png']]);
  assert.equal(rendered.store.readHistoryMark().length, mark + 1);
  await act(() => { rendered.store.undo(); });
  assert.deepEqual([rendered.store.readProject().rootImage, images()], [null, [null]]);
});
