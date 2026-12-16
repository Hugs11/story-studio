// Un graphe neuf ou un pack importé non enregistré n'a ni chemin de
// sauvegarde ni dossier de session : la vue n'a nulle part où se ranger.
// La session ne doit alors ni lire ni écrire le cache de vue, et donc
// n'afficher aucun avis « Vue précédente illisible ». Un vrai échec de lecture,
// lui, garde son avis.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAdvancedViewSession,
  DOCUMENT_EVENTS,
  VIEW_EVENTS,
} from '../src/store/advancedGraphView/advancedViewSession.js';

const path = (id) => `/stageNodes/@uuid=${id}#0`;
const graph = () => ({
  viewVersion: 1,
  documentFingerprint: 'sha256:neuf',
  entry: { status: 'unique', stagePath: path('a') },
  stages: [{ uuid: 'a', path: path('a'), layout: { x: 0, y: 0 } }],
  actions: [], edges: [], mediaRefs: [], diagnostics: [],
});

// Le double reproduit le refus de Rust (`cache_key`) : sans ancrage, la
// commande échoue au lieu de rendre une entrée.
function refusesWithoutAnchor(project) {
  if (!project?.savePath && !project?.sessionDir) {
    throw new Error("Une vue avancée s'ancre sur le chemin du projet ou sur son dossier de session.");
  }
}

function bench({ readViewCache } = {}) {
  const reads = [];
  const writes = [];
  const timers = new Map();
  let handle = 0;
  const session = createAdvancedViewSession({
    readGraphView: async () => graph(),
    readViewCache: async (args) => {
      reads.push(args);
      refusesWithoutAnchor(args.project);
      return readViewCache ? readViewCache(args) : null;
    },
    writeViewCache: async (args) => {
      writes.push(args);
      refusesWithoutAnchor(args.project);
    },
    now: () => 0,
    setTimer: (callback) => { timers.set(++handle, callback); return handle; },
    clearTimer: (id) => timers.delete(id),
  });
  return {
    session, reads, writes,
    async fire() {
      const pending = [...timers.values()];
      timers.clear();
      for (const callback of pending) callback();
      for (let i = 0; i < 30; i += 1) await Promise.resolve();
    },
  };
}

const NEW_GRAPH = { packIdentity: null, savePath: null, sessionDir: null };

test('graphe neuf sans emplacement : ni lecture du cache ni avis', async () => {
  const h = bench();
  const opened = await h.session.open({ projectEpoch: 1, project: NEW_GRAPH });
  assert.equal(opened.installed, true);
  assert.equal(h.reads.length, 0, 'aucune lecture du cache sans emplacement');
  assert.deepEqual(h.session.state.notices, [], 'aucun avis « Vue précédente illisible »');
});

test('graphe neuf sans emplacement : ni ecriture du cache ni avis d ecriture', async () => {
  const h = bench();
  await h.session.open({ projectEpoch: 1, project: NEW_GRAPH });
  h.session.noteViewEvent(VIEW_EVENTS.PAN, { viewport: { x: 5, y: 5, zoom: 1 } });
  await h.session.noteDocumentEvent(DOCUMENT_EVENTS.AUTHOR_GESTURE);
  h.session.noteViewEvent(VIEW_EVENTS.ZOOM, { viewport: { x: 5, y: 5, zoom: 2 } });
  await h.fire();
  const flushed = await h.session.flush();
  await h.fire();
  assert.equal(h.writes.length, 0, 'aucune ecriture du cache sans emplacement');
  assert.equal(flushed.flushed, false);
  assert.deepEqual(h.session.state.notices, []);
  // La vue reste celle que l'auteur manipule.
  assert.deepEqual(h.session.state.viewport, { x: 5, y: 5, zoom: 2 });
});

test('un dossier de session suffit comme emplacement', async () => {
  const h = bench();
  await h.session.open({ projectEpoch: 1, project: { ...NEW_GRAPH, sessionDir: '/tmp/session-1' } });
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.session.state.notices, []);
});

test('un vrai echec de lecture garde son avis', async () => {
  const h = bench({ readViewCache: () => { throw new Error('cache inaccessible'); } });
  const opened = await h.session.open({
    projectEpoch: 1,
    project: { packIdentity: 'p', savePath: '/tmp/vrai.mbah', sessionDir: null },
  });
  assert.equal(opened.installed, true);
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.session.state.notices.map((notice) => notice.kind), ['cache-unreadable']);
});

test('un graphe neuf enregistre ensuite memorise sa vue au nouvel emplacement', async () => {
  const h = bench();
  await h.session.open({ projectEpoch: 1, project: NEW_GRAPH });
  h.session.noteViewEvent(VIEW_EVENTS.PAN, { viewport: { x: 7, y: 3, zoom: 1 } });
  h.session.rebindProject({ ...NEW_GRAPH, savePath: '/tmp/enregistre.mbah' });
  await h.fire();
  await h.session.flush();
  assert.ok(h.writes.length >= 1, 'la vue est ecrite une fois l emplacement connu');
  assert.ok(h.writes.every((write) => write.project.savePath === '/tmp/enregistre.mbah'));
  assert.deepEqual(h.writes.at(-1).view.viewport, { x: 7, y: 3, zoom: 1 });
  assert.deepEqual(h.session.state.notices, []);
});
