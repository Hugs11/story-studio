import test from 'node:test';
import assert from 'node:assert/strict';
import { projectRitual, ritualSourceSummary, RITUAL_ENTRY_ID, RITUAL_EXIT_STAGE_TYPE } from '../src/store/bedtimeRitual.js';
import { normalizeProjectData, projectToRustExport, walkProjectMediaReferences } from '../src/store/projectModel.js';
import { getProjectValidationIssues } from '../src/store/projectValidation.js';
import { applyGeneratedAudioToTarget } from '../src/store/generatedAudioTarget.js';
import { collectMediaLibrary, isMediaHeldByProject } from '../src/store/mediaLibrary.js';
import { clearMediaField } from '../src/store/projectModel/operations.js';
import { buildStructureProjection } from '../src/components/diagram/diagram/structurePresentation.js';
import { packFlatGraph } from '../src/tabs/EmulatorTab/flatGraph.js';
import { autoAdvanceMode } from '../src/tabs/EmulatorTab/autoAdvance.js';

const story = (id) => ({ id, type: 'story', name: id, audio: `/media/${id}.mp3`, itemAudio: '/media/title.mp3', itemImage: '/media/title.png' });
const settings = {
  enabled: true, count: 10, sourceMenuId: 'calm', title: 'Rituel', message: 'Bonne nuit',
  titleAudio: '/media/ritual.mp3', titleImage: '/media/ritual.png',
  messageAudio: '/media/night.mp3', messageImage: '/media/night.png',
};
const fixture = (ritual = settings) => normalizeProjectData({
  projectType: 'pack', rootAudio: '/media/root.mp3', rootImage: '/media/root.png',
  rootEntries: [
    { id: 'calm', type: 'menu', name: 'Calmes', audio: '/media/menu.mp3', image: '/media/menu.png', children: [story('fox')] },
    story('outside'),
  ],
  globalOptions: { ritual },
});

test('ritual settings and their media survive project encoding and become a last, virtual menu choice', () => {
  const project = fixture();
  assert.deepEqual(projectRitual(project), settings);
  assert.deepEqual(projectToRustExport(project).globalOptions.ritual, settings);
  const refs = [...walkProjectMediaReferences(project)].filter(({ obj }) => obj === project.globalOptions.ritual);
  assert.deepEqual(refs.map(({ key, path }) => [key, path]), ['titleAudio', 'titleImage', 'messageAudio', 'messageImage'].map((key) => [key, settings[key]]));
  assert.equal(buildStructureProjection(project).children.at(-1).id, RITUAL_ENTRY_ID);
  assert.equal(buildStructureProjection(project).children.at(-1).entry.image, settings.titleImage);
  assert.equal(project.rootEntries.length, 2);
  assert.notEqual(buildStructureProjection(fixture({ ...settings, enabled: false })).children.at(-1).id, RITUAL_ENTRY_ID);
  const media = collectMediaLibrary({ project }).find(({ path }) => path === settings.titleAudio);
  assert.ok(isMediaHeldByProject(media), 'la médiathèque protège un son encore associé au rituel');
  const cleared = clearMediaField(project, { kind: 'bedtimeRitual', field: 'titleAudio' }, settings.titleAudio);
  assert.equal(cleared.globalOptions.ritual.titleAudio, null);
  assert.equal(cleared.globalOptions.ritual.messageAudio, settings.messageAudio);
});

test('selection counts nested authored stories, rejects a removed folder and caps the number of copies', () => {
  const inside = Array.from({ length: 510 }, (_, rank) => story(`story-${rank}`));
  const entries = [{ type: 'menu', id: 'outer', children: [
    { type: 'menu', id: 'inner', children: inside },
    { type: 'zip', zipPath: '/opaque.zip' },
    { type: 'story', id: 'silent' },
  ] }, story('outside')];
  const capped = ritualSourceSummary(entries, 'outer', 10);
  assert.deepEqual(capped, { sourceExists: true, candidates: 510, poolSize: 500, count: 1, paths: inside.slice(0, 500).map(({ audio }) => audio) });
  assert.deepEqual(ritualSourceSummary(entries, 'removed', 3), { sourceExists: false, candidates: 0, poolSize: 0, count: 0, paths: [] });
  assert.equal(ritualSourceSummary(entries, 'inner', 7).candidates, 510);
  assert.equal(ritualSourceSummary(entries, null, 3).candidates, 511);
});

test('an active ritual requires its source and all four media, while disabling it permits generation', () => {
  assert.deepEqual(getProjectValidationIssues(fixture()), []);
  assert.equal(getProjectValidationIssues(fixture({ ...settings, sourceMenuId: 'missing' })).length, 1);
  assert.equal(getProjectValidationIssues(fixture({ ...settings, messageAudio: null })).length, 1);
  assert.equal(getProjectValidationIssues(fixture(), { [settings.messageAudio]: false }).length, 1);
  assert.deepEqual(getProjectValidationIssues(fixture({ ...settings, enabled: false, messageAudio: null, sourceMenuId: 'missing' })), []);
});

test('late ritual narration does not replace a more recent recording or alter another project', () => {
  let state = { ...settings };
  const store = {
    workEpochRef: { current: 1 },
    updateGlobalOption(key, update) {
      assert.equal(key, 'ritual');
      state = update(state);
    },
  };
  const target = { kind: 'bedtimeRitual', field: 'message', previousText: settings.message, previousPath: settings.messageAudio, projectEpoch: 1 };
  applyGeneratedAudioToTarget({ target, path: '/first.flac', store });
  assert.equal(state.messageAudio, '/first.flac');
  applyGeneratedAudioToTarget({ target, path: '/second.flac', store });
  assert.equal(state.messageAudio, '/first.flac');
  state = { ...settings };
  store.workEpochRef.current = 2;
  applyGeneratedAudioToTarget({ target, path: '/other-project.flac', store });
  assert.equal(state.messageAudio, settings.messageAudio);
});

test('the simulator waits for the goodnight audio before exiting and never treats an arbitrary dead end as a ritual exit', () => {
  const terminal = { uuid: 'end', type: RITUAL_EXIT_STAGE_TYPE, audio: 'goodnight.mp3', okTransition: null, controlSettings: { autoplay: true } };
  const finale = packFlatGraph({ stageNodes: [terminal] }, 'pack.zip').stages.get('end');
  assert.equal(finale.exitsPack, true);
  assert.equal(autoAdvanceMode({ stage: finale, autoPlaybackEnabled: true }), 'audio');
  assert.equal(autoAdvanceMode({ stage: finale, autoPlaybackEnabled: false }), 'none');
  const unknown = packFlatGraph({ stageNodes: [{ ...terminal, type: 'stage' }] }, 'pack.zip').stages.get('end');
  assert.equal(autoAdvanceMode({ stage: unknown, autoPlaybackEnabled: true }), 'none');
});
