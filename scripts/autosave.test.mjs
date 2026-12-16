import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTOSAVE_ACTIONS,
  decideAutosaveAction,
  isProjectWorthAutosaving,
  selectStaleAutosaveBackups,
} from '../src/store/autosaveDecision.js';
import {
  acceptEphemeralSnapshotSeed,
  beginEphemeralSnapshotSeed,
  createEphemeralSnapshotSeedState,
  finishEphemeralSnapshotSeed,
  resetEphemeralSnapshotSeedState,
} from '../src/store/ephemeralSnapshotSeed.js';
import {
  assertProjectCanSaveInPlace,
  buildTransferPromptSignature,
  createWorkSnapshot,
  hasUnsavedWork,
  isSaveInputStillCurrent,
  shouldAbortEphemeralPromotion,
} from '../src/store/projectHelpers.js';

function snapshot(value) {
  return JSON.stringify(value);
}

const EPHEMERAL_PATH = 'D:/temp/story_studio_session_1_2/.session-recovery.mbah';

test('transfer signatures follow Windows case rules but preserve POSIX case', () => {
  assert.equal(
    buildTransferPromptSignature('C:\\WORK\\story.mbah', [{ path: 'C:\\WORK\\A.wav' }]),
    buildTransferPromptSignature('c:/work/story.mbah', [{ path: 'c:/work/a.wav' }]),
  );
  assert.notEqual(
    buildTransferPromptSignature('/home/Studio/story.mbah', [{ path: '/home/Studio/A.wav' }]),
    buildTransferPromptSignature('/home/studio/story.mbah', [{ path: '/home/studio/a.wav' }]),
  );
});

test('a completed save only resynchronizes the exact input still current in memory', () => {
  const inputAtSaveStart = { rootEntries: [] };
  assert.equal(isSaveInputStillCurrent(inputAtSaveStart, inputAtSaveStart), true);
  assert.equal(isSaveInputStillCurrent(inputAtSaveStart, { rootEntries: [] }), false);
});

test('un chemin existant ne peut pas être écrasé par un état sans projet ouvert', () => {
  assert.throws(
    () => assertProjectCanSaveInPlace({ projectType: null, rootEntries: [] }, 'D:/projets/valide.mbah'),
    (error) => error.message === 'SAVE_NO_OPEN_PROJECT'
      && error.presentationRef.key === 'production:save.error.noProject',
  );
  assert.doesNotThrow(() => assertProjectCanSaveInPlace({ projectType: 'pack' }, 'D:/projets/valide.mbah'));
  assert.doesNotThrow(() => assertProjectCanSaveInPlace({ projectType: null }, null));
});

function beginSeed(state, value, path = EPHEMERAL_PATH) {
  return beginEphemeralSnapshotSeed(state, {
    sessionMode: 'ephemeral',
    path,
    snapshot: snapshot(value),
  });
}

test('ephemeral snapshot seed starts only one write while the first is pending', () => {
  const state = createEphemeralSnapshotSeedState();
  const first = beginSeed(state, { version: 1 });
  const second = beginSeed(state, { version: 2 });

  assert.ok(first);
  assert.equal(second, null);
  assert.equal(state.inFlight, first);
  assert.equal(first.snapshot, '{"version":1}');
});

test('ephemeral snapshot seed accepts the current write and remembers its snapshot', () => {
  const state = createEphemeralSnapshotSeedState();
  const write = beginSeed(state, { version: 1 });

  assert.equal(acceptEphemeralSnapshotSeed(state, write, {
    sessionMode: 'ephemeral',
    path: EPHEMERAL_PATH,
  }), true);
  assert.equal(state.seeded, true);
  assert.equal(state.savedSnapshot, '{"version":1}');
  finishEphemeralSnapshotSeed(state, write);
  assert.equal(state.inFlight, null);
});

test('ephemeral snapshot seed releases a failed write so it can be retried', () => {
  const state = createEphemeralSnapshotSeedState();
  const failed = beginSeed(state, { version: 1 });

  finishEphemeralSnapshotSeed(state, failed);
  const retry = beginSeed(state, { version: 2 });

  assert.ok(retry);
  assert.notEqual(retry.token, failed.token);
});

test('ephemeral snapshot seed ignores a success after the snapshot path changed', () => {
  const state = createEphemeralSnapshotSeedState();
  const write = beginSeed(state, { version: 1 });

  assert.equal(acceptEphemeralSnapshotSeed(state, write, {
    sessionMode: 'ephemeral',
    path: 'D:/temp/other/.session-recovery.mbah',
  }), false);
  finishEphemeralSnapshotSeed(state, write);
  assert.equal(state.seeded, false);
  assert.equal(state.savedSnapshot, null);
});

test('an old seed cannot mark or clear a newer session seed', () => {
  const state = createEphemeralSnapshotSeedState();
  const oldWrite = beginSeed(state, { session: 'old' });
  resetEphemeralSnapshotSeedState(state);
  const newWrite = beginSeed(state, { session: 'new' }, 'D:/temp/new/.session-recovery.mbah');

  assert.equal(acceptEphemeralSnapshotSeed(state, oldWrite, {
    sessionMode: 'ephemeral',
    path: EPHEMERAL_PATH,
  }), false);
  finishEphemeralSnapshotSeed(state, oldWrite);
  assert.equal(state.inFlight, newWrite);
  assert.equal(state.seeded, false);
  assert.equal(state.savedSnapshot, null);
});

test('a completed seed skips an unchanged snapshot and accepts a later catalog mutation', () => {
  const state = createEphemeralSnapshotSeedState();
  const write = beginSeed(state, { version: 1 });
  acceptEphemeralSnapshotSeed(state, write, {
    sessionMode: 'ephemeral',
    path: EPHEMERAL_PATH,
  });
  finishEphemeralSnapshotSeed(state, write);

  assert.equal(beginSeed(state, { version: 1 }), null);
  assert.ok(beginSeed(state, { version: 2 }));
});

test('work snapshots include the media catalog and tags independently of the project tree', () => {
  const project = { projectType: null, projectName: '', rootEntries: [] };
  const savedSnapshot = createWorkSnapshot(project, [], {});

  assert.equal(hasUnsavedWork({ project, savedSnapshot }), false);
  assert.equal(hasUnsavedWork({
    project,
    mediaLibraryPaths: ['C:\\media\\episode.mp3'],
  }), true);
  assert.equal(hasUnsavedWork({
    project,
    mediaLibraryPaths: ['C:\\media\\episode.mp3'],
    savedSnapshot,
  }), true);
  assert.equal(hasUnsavedWork({
    project,
    mediaTags: { 'C:\\media\\episode.mp3': ['podcast'] },
    savedSnapshot,
  }), true);
});

test('work snapshots canonicalize media ordering and Windows path casing', () => {
  const project = { projectType: null, projectName: '', rootEntries: [] };
  const first = createWorkSnapshot(project, ['C:\\B.mp3', 'c:\\a.mp3'], {
    'C:\\B.mp3': ['voix', 'brut'],
  });
  const second = createWorkSnapshot(project, ['C:\\A.mp3', 'c:\\b.mp3'], {
    'c:\\b.mp3': ['brut', 'voix'],
  });

  assert.equal(first, second);
});

test('work snapshots preserve case-distinct POSIX media paths with spaces and accents', () => {
  const project = { projectType: null, projectName: '', rootEntries: [] };
  const bothFiles = createWorkSnapshot(project, [
    '/tmp/Médias de test/A.wav',
    '/tmp/Médias de test/a.wav',
  ]);
  const oneFile = createWorkSnapshot(project, [
    '/tmp/Médias de test/A.wav',
  ]);

  assert.notEqual(bothFiles, oneFile);
  assert.match(bothFiles, /Médias de test/);
});

test('periodic autosave can take over after the initial ephemeral seed', () => {
  const state = createEphemeralSnapshotSeedState();
  const initial = beginSeed(state, { version: 1 });
  acceptEphemeralSnapshotSeed(state, initial, {
    sessionMode: 'ephemeral',
    path: EPHEMERAL_PATH,
  });
  finishEphemeralSnapshotSeed(state, initial);

  const unchanged = decideAutosaveAction({
    currentSnapshot: '{"version":1}',
    savedSnapshot: null,
    isDirty: true,
    workspaceDir: 'D:/temp/story_studio_session_1_2',
    sessionMode: 'ephemeral',
    ephemeralSnapshotPath: EPHEMERAL_PATH,
    lastEphemeralSnapshot: state.savedSnapshot,
  });
  const changed = decideAutosaveAction({
    currentSnapshot: '{"version":2}',
    savedSnapshot: null,
    isDirty: true,
    workspaceDir: 'D:/temp/story_studio_session_1_2',
    sessionMode: 'ephemeral',
    ephemeralSnapshotPath: EPHEMERAL_PATH,
    lastEphemeralSnapshot: state.savedSnapshot,
  });

  assert.equal(unchanged.kind, AUTOSAVE_ACTIONS.SKIP_UNCHANGED);
  assert.equal(changed.kind, AUTOSAVE_ACTIONS.AUTOSAVE_EPHEMERAL);
});

test('decideAutosaveAction skips when the snapshot matches the last saved one', () => {
  const project = { rootEntries: [{ id: 'a', type: 'story', name: 'A' }] };
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: snapshot(project),
    savedSnapshot: snapshot(project),
    isDirty: true,
    savePath: 'D:/projet/file.mbah',
    workspaceDir: 'D:/ws',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_UNCHANGED);
});

test('decideAutosaveAction skips an empty/non-dirty project (no write)', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{}',
    savedSnapshot: null,
    isDirty: false,
    savePath: null,
    workspaceDir: 'D:/ws',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_EMPTY);
});

test('decideAutosaveAction routes a dirty project with a savePath to the explicit save handler', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":1}',
    savedSnapshot: '{"a":0}',
    isDirty: true,
    savePath: 'D:/projet/file.mbah',
    workspaceDir: 'D:/ws',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SAVE_EXPLICIT);
  assert.equal(action.path, 'D:/projet/file.mbah');
});

test('decideAutosaveAction creates a new autosave when no savePath but workspaceDir is set', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":1}',
    savedSnapshot: null,
    isDirty: true,
    savePath: null,
    workspaceDir: 'D:/ws',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.AUTOSAVE_NEW);
  assert.equal(action.workspaceDir, 'D:/ws');
});

test('decideAutosaveAction routes an ephemeral project to the session recovery snapshot', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":1}',
    savedSnapshot: null,
    isDirty: true,
    savePath: null,
    workspaceDir: 'D:/temp/story_studio_session_1_2',
    sessionMode: 'ephemeral',
    ephemeralSnapshotPath: 'D:/temp/story_studio_session_1_2/.session-recovery.mbah',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.AUTOSAVE_EPHEMERAL);
  assert.equal(action.workspaceDir, 'D:/temp/story_studio_session_1_2');
  assert.equal(action.path, 'D:/temp/story_studio_session_1_2/.session-recovery.mbah');
});

test('decideAutosaveAction skips an unchanged ephemeral snapshot without marking the project saved', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":1}',
    savedSnapshot: null,
    isDirty: true,
    savePath: null,
    workspaceDir: 'D:/temp/story_studio_session_1_2',
    sessionMode: 'ephemeral',
    ephemeralSnapshotPath: 'D:/temp/story_studio_session_1_2/.session-recovery.mbah',
    lastEphemeralSnapshot: '{"a":1}',
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_UNCHANGED);
});

test('decideAutosaveAction reuses the existing autosave file when one is already known', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":2}',
    savedSnapshot: '{"a":1}',
    isDirty: true,
    savePath: null,
    workspaceDir: 'D:/ws',
    autoSavePath: 'D:/ws/sauvegardes/mon-projet_2026-01-01_10h00m00.mbah',
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.AUTOSAVE_EXISTING);
  assert.equal(action.path, 'D:/ws/sauvegardes/mon-projet_2026-01-01_10h00m00.mbah');
});

test('decideAutosaveAction skips silently when neither savePath nor workspaceDir is set', () => {
  const action = decideAutosaveAction({
    isSaving: false,
    currentSnapshot: '{"a":1}',
    savedSnapshot: null,
    isDirty: true,
    savePath: null,
    workspaceDir: null,
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_NO_TARGET);
});

test('decideAutosaveAction skips while another save is in flight', () => {
  const action = decideAutosaveAction({
    isSaving: true,
    currentSnapshot: '{"a":1}',
    savedSnapshot: '{"a":0}',
    isDirty: true,
    savePath: 'D:/projet/file.mbah',
    workspaceDir: 'D:/ws',
    autoSavePath: null,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_BUSY);
});

test('decideAutosaveAction tolerates a missing parameter object without crashing', () => {
  // L'autosave est appelé périodiquement par un setInterval ; les arguments
  // peuvent occasionnellement être incomplets. Le helper ne doit pas lever.
  assert.doesNotThrow(() => decideAutosaveAction());
  const action = decideAutosaveAction({});
  assert.equal(action.kind, AUTOSAVE_ACTIONS.SKIP_UNCHANGED);
});

test('selectStaleAutosaveBackups keeps the N freshest and returns the rest for deletion', () => {
  // Les noms suivent le format `<base>.<ISO-timestamp>.mbah`. Le tri
  // lexicographique est donc chronologique.
  const baseName = 'projet';
  const entries = [
    { isFile: true, name: 'projet.2026-01-01T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-02T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-03T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-04T10-00-00-000Z.mbah' },
  ];

  const stale = selectStaleAutosaveBackups(entries, baseName, 3);

  assert.deepEqual(stale, ['projet.2026-01-01T10-00-00-000Z.mbah']);
});

test('selectStaleAutosaveBackups: N+1 backups → exactly one (oldest) is removed', () => {
  // Scénario explicite « créer N+1 backups consécutifs → le plus ancien
  // est supprimé, on en garde N ».
  const baseName = 'projet';
  const keep = 5;
  const timestamps = [
    '2026-01-01T10-00-00-000Z',
    '2026-01-02T10-00-00-000Z',
    '2026-01-03T10-00-00-000Z',
    '2026-01-04T10-00-00-000Z',
    '2026-01-05T10-00-00-000Z',
    '2026-01-06T10-00-00-000Z', // N+1
  ];
  const entries = timestamps.map((t) => ({ isFile: true, name: `${baseName}.${t}.mbah` }));

  const stale = selectStaleAutosaveBackups(entries, baseName, keep);

  assert.equal(stale.length, 1, `un seul backup doit être supprimé, reçu ${stale.length}`);
  assert.equal(stale[0], `${baseName}.${timestamps[0]}.mbah`);
});

test('selectStaleAutosaveBackups returns nothing when keep ≥ number of backups', () => {
  const entries = [
    { isFile: true, name: 'projet.2026-01-01T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-02T10-00-00-000Z.mbah' },
  ];
  assert.deepEqual(selectStaleAutosaveBackups(entries, 'projet', 5), []);
  assert.deepEqual(selectStaleAutosaveBackups(entries, 'projet', 2), []);
});

test('selectStaleAutosaveBackups ignores directories and unrelated files', () => {
  const entries = [
    { isFile: false, name: 'projet.2026-01-01T10-00-00-000Z.mbah' }, // dossier homonyme
    { isFile: true, name: 'autre.2026-01-01.mbah' },   // base différente
    { isFile: true, name: 'projet.2026-01-02.txt' },   // mauvaise extension
    { isFile: true, name: 'projet.2026-01-03T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-04T10-00-00-000Z.mbah' },
  ];
  assert.deepEqual(
    selectStaleAutosaveBackups(entries, 'projet', 1),
    ['projet.2026-01-03T10-00-00-000Z.mbah'],
  );
});

test('selectStaleAutosaveBackups treats keep ≤ 0 as “purge everything matching”', () => {
  const entries = [
    { isFile: true, name: 'projet.2026-01-01T10-00-00-000Z.mbah' },
    { isFile: true, name: 'projet.2026-01-02T10-00-00-000Z.mbah' },
  ];
  assert.equal(selectStaleAutosaveBackups(entries, 'projet', 0).length, 2);
  assert.equal(selectStaleAutosaveBackups(entries, 'projet', -1).length, 2);
});

// --- isProjectWorthAutosaving ------------------------------------------------

function simpleProjectWith(story = {}) {
  return {
    projectType: 'simple',
    rootAudio: null,
    rootEntries: [{ id: 's1', type: 'story', name: '', audio: null, itemAudio: null, itemImage: null, ...story }],
  };
}

test('isProjectWorthAutosaving: projet simple vierge (histoire pré-créée) → non', () => {
  assert.equal(isProjectWorthAutosaving(simpleProjectWith()), false);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({
    controlSettings: { autoplay: false, wheel: false, pause: true, ok: false, home: true },
    afterPlaybackPromptControlSettings: { autoplay: true, wheel: false, pause: false, ok: true, home: true },
    individualOptions: {},
    afterPlaybackSequence: [],
  })), false);
});

test('isProjectWorthAutosaving: histoire nommée ou avec média → oui', () => {
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ name: 'Le loup' })), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ audio: 'C:/a.mp3' })), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ itemAudio: 'C:/titre.mp3' })), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ itemImage: 'C:/a.png' })), true);
});

test('isProjectWorthAutosaving: réglage utilisateur sur placeholder simple → oui', () => {
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({
    controlSettings: { autoplay: true, wheel: false, pause: true, ok: false, home: true },
  })), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ returnAfterPlay: 'root' })), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith({ afterPlaybackSequence: [{ id: 'seq1' }] })), true);
});

test('isProjectWorthAutosaving: nom de projet ou titre de pack saisi → oui', () => {
  assert.equal(isProjectWorthAutosaving({ ...simpleProjectWith(), projectName: 'Filet' }), true);
  assert.equal(isProjectWorthAutosaving({ ...simpleProjectWith(), packMetadata: { title: 'Mon pack' } }), true);
});

test('isProjectWorthAutosaving: média racine ou bibliothèque → oui', () => {
  assert.equal(isProjectWorthAutosaving({ projectType: 'simple', rootAudio: 'C:/t.mp3', rootEntries: [] }), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith(), ['C:/lib.mp3']), true);
  assert.equal(isProjectWorthAutosaving(simpleProjectWith(), [], 3), true);
});

test('isProjectWorthAutosaving: pack avec dossier créé → oui ; pack vide → non', () => {
  assert.equal(isProjectWorthAutosaving({ projectType: 'pack', rootEntries: [{ id: 'm1', type: 'menu', name: 'Nouveau dossier', children: [] }] }), true);
  assert.equal(isProjectWorthAutosaving({ projectType: 'pack', rootEntries: [] }), false);
  assert.equal(isProjectWorthAutosaving(null), false);
});

// Projet avancé sans titre, sans média racine et sans arbre : l'inventaire Libre
// le jugeait vide et lui refusait tout snapshot de reprise.
const advancedProject = (editorState = { version: 1 }) => ({
  schemaVersion: 4,
  authoringMode: 'advanced',
  projectType: 'advanced',
  projectName: '',
  rootEntries: [],
  authoring: { payload: '{"payloadVersion":1}', editorState, mediaBindings: [] },
});

test('isProjectWorthAutosaving: projet avancé sans titre, média ni arbre → oui', () => {
  assert.equal(isProjectWorthAutosaving(advancedProject()), true);
  assert.equal(isProjectWorthAutosaving(advancedProject(), [], 0), true);
  // Le filtre du placeholder Libre vierge est intact : le mode décide avant lui.
  assert.equal(isProjectWorthAutosaving({
    projectType: 'simple',
    projectName: '',
    rootEntries: [{ id: 'story-1', type: 'story', name: '' }],
  }), false);
});

test('une disposition d’auteur seule suffit à faire écrire le snapshot de session', () => {
  const before = createWorkSnapshot(advancedProject(), [], {});
  const after = createWorkSnapshot(
    advancedProject({ version: 1, viewport: { x: -240, y: 118.5, zoom: 0.75 } }),
    [],
    {},
  );
  assert.notEqual(before, after, 'la vue persistante entre dans la signature');

  const action = decideAutosaveAction({
    currentSnapshot: after,
    savedSnapshot: null,
    isDirty: isProjectWorthAutosaving(advancedProject()),
    workspaceDir: '/tmp/story_studio_session_1_2',
    sessionMode: 'ephemeral',
    ephemeralSnapshotPath: EPHEMERAL_PATH,
    lastEphemeralSnapshot: before,
  });
  assert.equal(action.kind, AUTOSAVE_ACTIONS.AUTOSAVE_EPHEMERAL);
  assert.equal(action.path, EPHEMERAL_PATH);
});

test('shouldAbortEphemeralPromotion: bloque seulement les erreurs de transfert en session éphémère', () => {
  assert.equal(shouldAbortEphemeralPromotion({
    isEphemeralSession: true,
    transferErrors: [{ path: 'C:/Temp/session/a.mp3' }],
  }), true);
  assert.equal(shouldAbortEphemeralPromotion({
    isEphemeralSession: true,
    transferErrors: [],
  }), false);
  assert.equal(shouldAbortEphemeralPromotion({
    isEphemeralSession: false,
    transferErrors: [{ path: 'C:/Temp/session/a.mp3' }],
  }), false);
});
