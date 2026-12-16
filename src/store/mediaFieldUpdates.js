import { normalizeNavigationTarget } from './navigationTargets.js';
import { basename } from '../utils/fileUtils.js';
import { AUDIO_EXTENSION_SUFFIX } from '../utils/mediaFormats.js';
import { createStorySelectionAudioUpdate } from './storyTitleStage.js';

// Noms automatiques historiques persistés, indépendants de la langue active.
const AUTOMATIC_STORY_NAMES = new Set(['Nouvelle histoire', 'New story', 'Nuova storia']);

export async function createStoryAudioUpdate(node, path, extractEmbeddedImage) {
  const autoName = basename(path).replace(AUDIO_EXTENSION_SUFFIX, '').replace(/[-_]/g, ' ').trim();
  const embeddedImage = await extractEmbeddedImage?.(path);
  return {
    audio: path,
    ...(!node.name || AUTOMATIC_STORY_NAMES.has(node.name) ? { name: autoName } : {}),
    ...(!node.itemImage && embeddedImage ? { itemImage: embeddedImage } : {}),
  };
}

export function createRootMediaUpdate(project, field, path) {
  return {
    [field]: path,
    ...(field === 'rootImage' ? {
      ...(project.sameImage ? { thumbnailImage: path } : {}), autoGenerateRootImage: false,
    } : {}),
  };
}

export function createEntryMediaUpdate(field, path) {
  if (field === 'itemAudio') return createStorySelectionAudioUpdate(path);
  return { [field]: path, ...(['image', 'itemImage'].includes(field) ? { autoGenerateImage: false } : {}) };
}

export function createSequenceMediaUpdate(steps, stepId, path) {
  return { afterPlaybackSequence: steps.map(step => step.id === stepId ? { ...step, audio: path } : step) };
}

export function createHomeStepMediaUpdate(step, field, path) {
  return { afterPlaybackHomeStep: normalizeSequenceStep({ ...step, [field]: path }, 0) };
}

export const SEQUENCE_CONTROL_DEFAULTS = {
  autoplay: true,
  ok: false,
  home: true,
  pause: false,
  wheel: false,
};

export function normalizeSequenceStep(step = {}, _index = 0) {
  const controls = step.controlSettings ?? {};
  return {
    id: step.id || crypto.randomUUID(),
    name: step.name || '',
    audio: step.audio ?? null,
    image: step.image ?? null,
    controlSettings: { ...SEQUENCE_CONTROL_DEFAULTS, ...controls },
    okTarget: normalizeNavigationTarget(step.okTarget),
    okChoiceTargets: Array.isArray(step.okChoiceTargets)
      ? step.okChoiceTargets.map(normalizeNavigationTarget).filter(Boolean)
      : [],
    homeTarget: normalizeNavigationTarget(step.homeTarget),
    homeFollowsOk: !!step.homeFollowsOk,
    homeNone: !!step.homeNone,
  };
}

