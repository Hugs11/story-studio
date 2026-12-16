// Cibles de la médiathèque. L'atelier conserve ses cibles audio et son exclusion du champ remplacé.
import { audioFieldTargets } from './audioProjectActions.js';
import { hasVisibleEndNode, isEndPromptActive, isEndSequenceActive, isEndHomeStepActive } from './generatedNavigation.js';
import { visitProjectEntries, findEntryById } from './projectModel/index.js';
import { pathKey } from '../utils/fileUtils.js';
import { translateMedia as t } from '../i18n/mediaPresentation.js';
import { createStoryAudioUpdate, createRootMediaUpdate, createEntryMediaUpdate, createSequenceMediaUpdate, createHomeStepMediaUpdate } from './mediaFieldUpdates.js';

export function suggestMediaTarget(targets, selectedId) {
  const suggestion = targets.find(target => target.entryId === selectedId && !target.disabled)
    ?? targets.find(target => !target.disabled && !target.current) ?? targets.find(target => !target.disabled);
  return targets.map(target => ({ ...target, suggested: target === suggestion }))
    .sort((a, b) => Number(b.suggested) - Number(a.suggested));
}

export function mediaFieldTargets(project, { kind, mediaPath, selectedId } = {}) {
  if (kind !== 'audio' && kind !== 'image') return [];
  const targets = kind === 'audio' ? audioFieldTargets(project, { mediaPath }) : [];
  const add = (entryId, field, storyName, current, nodeType) => targets.push({
    entryId, field, storyName, current: current || null, nodeType,
    disabled: current && pathKey(current) === pathKey(mediaPath) ? 'same' : null,
  });
  add('root', kind === 'audio' ? 'rootAudio' : 'rootImage', project.rootName || t('media:usage.label.home'),
    project[kind === 'audio' ? 'rootAudio' : 'rootImage'], 'root');
  if (kind === 'audio' && hasVisibleEndNode(project)) add('root', 'nightModeAudio', t('media:usage.label.nightMode'), project.nightModeAudio, 'root');
  visitProjectEntries(project, entry => {
    if (entry.type === 'menu' && !(kind === 'image' && entry.autoBlackImage)) add(entry.id, kind, entry.name, entry[kind], 'menu');
    if (kind === 'image' && entry.type === 'story') add(entry.id, 'itemImage', entry.name, entry.itemImage, 'story');
    if (entry.type === 'story') {
      if (kind === 'audio' && isEndPromptActive(entry, project)) add(entry.id, 'afterPlaybackPromptAudio', t('media:association.prompt', { name: entry.name }), entry.afterPlaybackPromptAudio, 'story');
      for (const step of isEndSequenceActive(entry, project) ? entry.afterPlaybackSequence : []) {
        if (kind !== 'audio') continue; // Les étapes de fin proposent un champ audio ; l'image n'y est pas éditable.
        add(entry.id, 'audio', step.name
          ? t('media:association.namedStep', { name: entry.name, step: step.name })
          : t('media:association.endStep', { name: entry.name }), step.audio, 'story');
        Object.assign(targets.at(-1), { scope: 'storySequence', stepId: step.id });
      }
      if (entry.afterPlaybackHomeStep && isEndHomeStepActive(entry, project)) {
        const step = entry.afterPlaybackHomeStep;
        add(entry.id, kind, t('media:usage.label.homeStep', { label: entry.name }), step[kind], 'story');
        targets.at(-1).scope = 'storyHomeStep';
      }
    }
  });
  return suggestMediaTarget(targets, selectedId);
}

// Même mutation que les onPick des champs (et donc leur glisser), sans deuxième écriture du projet.
export async function assignMediaTarget({ updateItem, updateMenu, updateRootMedia, updateGlobalEndMessage, readProject, extractAudioEmbeddedImage }, target, path) {
  const field = target.field === 'recit' ? 'audio' : target.field === 'selection' ? 'itemAudio' : target.field;
  if (target.scope) {
    const entry = findEntryById(readProject(), target.entryId);
    if (!entry) return false;
    if (target.scope === 'storySequence') {
      if (!entry.afterPlaybackSequence?.some(step => step.id === target.stepId)) return false;
      updateItem(target.entryId, createSequenceMediaUpdate(entry.afterPlaybackSequence, target.stepId, path));
    } else updateItem(target.entryId, createHomeStepMediaUpdate(entry.afterPlaybackHomeStep, field, path));
  } else if (field === 'nightModeAudio') updateGlobalEndMessage(createEntryMediaUpdate(field, path));
  else if (target.entryId === 'root') updateRootMedia(createRootMediaUpdate(readProject(), field, path));
  else {
    const fields = field === 'audio' && target.nodeType !== 'menu'
      ? await createStoryAudioUpdate(findEntryById(readProject(), target.entryId), path, extractAudioEmbeddedImage)
      : createEntryMediaUpdate(field, path);
    if (target.nodeType === 'menu') updateMenu(target.entryId, fields);
    else updateItem(target.entryId, fields);
  }
  return true;
}
