import { sanitizeImportedName } from './importedNames.js';
import { basenameNoExt, pathKey } from '../utils/fileUtils.js';
import { getEffectiveEndBehavior } from './generatedNavigation.js';
import { navigationTargetEntryId } from './navigationTargets.js';
import { buildProjectIndex, findEntryById } from './projectModel/index.js';
import { mediaRefusal, translateMedia } from '../i18n/mediaPresentation.js';

const ENTRY_NAVIGATION_FIELDS = [
  'returnAfterPlay',
  'returnOnHome',
  'titleReturnOnHome',
  'afterPlaybackPromptOkTarget',
  'afterPlaybackPromptHomeTarget',
];

function trimAssemblyPartSuffix(value) {
  return String(value || '')
    .trim()
    .replace(/[\s._–—-]+(?:pt\.?|part(?:ie)?)\s*(?:n[°º]?\s*)?\d+\s*$/iu, '')
    .replace(/\s*[([]\s*\d+\s*[\])]\s*$/u, '')
    .replace(/[\s._,;:–—-]+$/u, '')
    .trim();
}

// « 1. Titre », « 02) Titre » : numéro de piste retiré seulement si tous les noms en portent un.
const TRACK_NUMBER_PREFIX = /^\d{1,3}\s*[.)–—-]\s+/u;

function stripSharedTrackNumbers(names) {
  return names.length > 1 && names.every((name) => TRACK_NUMBER_PREFIX.test(name))
    ? names.map((name) => name.replace(TRACK_NUMBER_PREFIX, '').trim()).filter(Boolean)
    : names;
}

function commonAssemblyPrefix(names) {
  if (names.length === 0) return '';
  const prefix = names.slice(1).reduce((current, name) => {
    let index = 0;
    while (
      index < current.length
      && index < name.length
      && current[index].toLocaleLowerCase() === name[index].toLocaleLowerCase()
    ) index += 1;
    return current.slice(0, index);
  }, names[0]);
  return prefix.replace(/[\s._,;:–—-]+$/u, '').trim();
}

function stripAssemblyProjectPrefix(value, projectPrefix) {
  const prefix = String(projectPrefix || '').trim();
  if (!prefix) return value;
  const marker = `${prefix}__`;
  return value.toLocaleLowerCase().startsWith(marker.toLocaleLowerCase())
    ? value.slice(marker.length)
    : value;
}

export function getAudioAssemblyLogicalFileName({ items = [], storyNames = [], projectPrefix = '' } = {}) {
  const contextualNames = stripSharedTrackNumbers(storyNames
    .map(trimAssemblyPartSuffix)
    .filter(Boolean));
  if (contextualNames.length > 0) {
    const firstKey = contextualNames[0].toLocaleLowerCase();
    const sharedName = contextualNames.every((name) => name.toLocaleLowerCase() === firstKey)
      ? contextualNames[0]
      : commonAssemblyPrefix(contextualNames);
    const stem = sanitizeImportedName(sharedName || contextualNames[0], translateMedia('media:story.unnamed'), { preserveHyphens: true });
    return sharedName ? `${stem}.flac` : `${stem}_assemble.flac`;
  }

  const mediaNames = items
    .map((item) => stripAssemblyProjectPrefix(
      basenameNoExt(item?.name || item?.path || 'audio'),
      projectPrefix,
    ))
    .filter(Boolean);
  const firstName = mediaNames[0] || 'audio';
  const commonPrefix = commonAssemblyPrefix(mediaNames);
  return `${commonPrefix || firstName}_assemble.flac`;
}

function normalizeEntryIds(entryIds) {
  return [...new Set([...(entryIds ?? [])].filter((id) => typeof id === 'string' && id))];
}

function getContainerEntries(project, parentId, projectIndex) {
  if (parentId == null) return project?.rootEntries ?? [];
  const parent = findEntryById(project, parentId, projectIndex);
  return parent?.type === 'menu' ? (parent.children ?? []) : [];
}

function isKnownMissing(path, statusByPath) {
  if (!path) return true;
  if (statusByPath?.[path] === false) return true;
  const wantedKey = pathKey(path);
  return Object.entries(statusByPath ?? {}).some(([candidate, exists]) => (
    exists === false && pathKey(candidate) === wantedKey
  ));
}

function sourceSignatureRows(project, entryIds) {
  const index = buildProjectIndex(project);
  const rows = [];
  for (const id of entryIds) {
    const entry = index.entryById.get(id);
    if (!entry) {
      rows.push([id, null]);
      continue;
    }
    const parentId = index.parentMenuById.get(id) ?? null;
    const siblings = getContainerEntries(project, parentId, index);
    rows.push([
      id,
      parentId,
      siblings.findIndex((candidate) => candidate.id === id),
      entry.type,
      pathKey(entry.audio ?? ''),
      entry,
    ]);
  }
  return rows;
}

export function createMediaToolSourceSignature(project, entryIds) {
  return JSON.stringify(sourceSignatureRows(project, normalizeEntryIds(entryIds)));
}

export function resolveAudioStoriesInProjectOrder(project, entryIds, statusByPath = {}) {
  const requestedIds = normalizeEntryIds(entryIds);
  if (requestedIds.length === 0) {
    return mediaRefusal({ valid: false, code: 'empty-selection', stories: [] }, 'media:tool.refusal.emptySelection');
  }

  const requested = new Set(requestedIds);
  const projectIndex = buildProjectIndex(project);
  const selectedEntries = projectIndex.flatEntries
    .filter(({ id }) => requested.has(id))
    .map(({ entry }) => entry);

  if (selectedEntries.length !== requestedIds.length || selectedEntries.some((entry) => entry.type !== 'story')) {
    return mediaRefusal({ valid: false, code: 'mixed-selection', stories: [] }, 'media:tool.refusal.mixedSelection');
  }

  const withoutAudio = selectedEntries.find((entry) => !entry.audio);
  if (withoutAudio) {
    return mediaRefusal({ valid: false, code: 'missing-audio', stories: [] }, 'media:tool.refusal.missingAudio', {
      name: withoutAudio.name || { key: 'media:story.unnamed' },
    });
  }

  const inaccessible = selectedEntries.find((entry) => isKnownMissing(entry.audio, statusByPath));
  if (inaccessible) {
    return mediaRefusal({ valid: false, code: 'inaccessible-audio', stories: [] }, 'media:tool.refusal.inaccessibleAudio', {
      name: inaccessible.name || { key: 'media:story.unnamed' },
    });
  }

  return {
    valid: true,
    code: null,
    reason: '',
    stories: selectedEntries,
    entryIds: selectedEntries.map((entry) => entry.id),
    sourcePaths: selectedEntries.map((entry) => entry.audio),
    projectIndex,
  };
}

export function buildMediaAudioToolRequest({
  project,
  entryIds,
  statusByPath = {},
  origin,
  tool,
  requestId,
}) {
  const resolved = resolveAudioStoriesInProjectOrder(project, entryIds, statusByPath);
  if (!resolved.valid) return resolved;
  if (tool === 'split' && resolved.stories.length !== 1) {
    return mediaRefusal({ valid: false, code: 'split-count' }, 'media:tool.refusal.splitCount');
  }
  if (tool === 'assemble' && resolved.stories.length < 2) {
    return mediaRefusal({ valid: false, code: 'assemble-count' }, 'media:tool.refusal.assembleCount');
  }

  return {
    valid: true,
    request: {
      requestId,
      origin,
      tool,
      ...(tool === 'assemble' ? { mode: 'assemble' } : {}),
      entryIds: resolved.entryIds,
      sourcePaths: resolved.sourcePaths,
      sourceSignature: createMediaToolSourceSignature(project, resolved.entryIds),
      // Ces noms forment le nom du fichier assemblé : repli dans la langue de création.
      storyNames: resolved.stories.map((entry) => entry.name || translateMedia('media:story.unnamed')),
    },
  };
}

export function validateMediaAudioToolRequest(project, request, statusByPath = {}) {
  if (!request?.requestId || request.origin === 'media') {
    return mediaRefusal({ valid: false, code: 'missing-context' }, 'media:tool.refusal.missingContext');
  }
  const resolved = resolveAudioStoriesInProjectOrder(project, request.entryIds, statusByPath);
  if (!resolved.valid) return resolved;
  if (resolved.sourcePaths.some((path, index) => pathKey(path) !== pathKey(request.sourcePaths?.[index]))) {
    return mediaRefusal({ valid: false, code: 'source-changed' }, 'media:tool.refusal.sourceChanged');
  }
  if (createMediaToolSourceSignature(project, request.entryIds) !== request.sourceSignature) {
    return mediaRefusal({ valid: false, code: 'source-changed' }, 'media:tool.refusal.projectChanged');
  }
  return { valid: true, code: null, reason: '', stories: resolved.stories, projectIndex: resolved.projectIndex };
}

function navigationTargetsForEntry(entry) {
  const targets = ENTRY_NAVIGATION_FIELDS.map((field) => entry?.[field]);
  for (const step of entry?.afterPlaybackSequence ?? []) {
    targets.push(step?.okTarget, step?.homeTarget);
  }
  if (entry?.afterPlaybackHomeStep) {
    targets.push(entry.afterPlaybackHomeStep.okTarget, entry.afterPlaybackHomeStep.homeTarget);
  }
  return targets.filter(Boolean);
}

function preservedAssemblyTargets(firstStory, lastStory) {
  const targets = [firstStory?.titleReturnOnHome];
  for (const field of [
    'returnAfterPlay',
    'returnOnHome',
    'afterPlaybackPromptOkTarget',
    'afterPlaybackPromptHomeTarget',
  ]) {
    targets.push(lastStory?.[field]);
  }
  for (const step of lastStory?.afterPlaybackSequence ?? []) {
    targets.push(step?.okTarget, step?.homeTarget);
  }
  if (lastStory?.afterPlaybackHomeStep) {
    targets.push(lastStory.afterPlaybackHomeStep.okTarget, lastStory.afterPlaybackHomeStep.homeTarget);
  }
  return targets.filter(Boolean);
}

function findExternalNavigationToEntries(project, targetIds, removedSourceIds = new Set()) {
  const targets = new Set(targetIds ?? []);
  if (targets.size === 0) return [];
  const usages = [];
  for (const [field, target] of [
    ['nightModeReturn', project?.nightModeReturn],
    ['nightModeHomeReturn', project?.nightModeHomeReturn],
  ]) {
    const targetId = navigationTargetEntryId(target);
    if (targetId && targets.has(targetId)) usages.push({ sourceId: 'root', field, targetId });
  }
  const index = buildProjectIndex(project);
  for (const { entry } of index.flatEntries) {
    if (removedSourceIds.has(entry.id)) continue;
    for (const target of navigationTargetsForEntry(entry)) {
      const targetId = navigationTargetEntryId(target);
      if (targetId && targets.has(targetId)) usages.push({ sourceId: entry.id, targetId });
    }
  }
  return usages;
}

export function getAssemblyReplacementEligibility(project, entryIds) {
  const resolved = resolveAudioStoriesInProjectOrder(project, entryIds);
  if (!resolved.valid) return resolved;
  if (resolved.stories.length < 2) {
    return mediaRefusal({ valid: false, code: 'assemble-count' }, 'media:tool.refusal.twoStoriesNeeded');
  }

  const parentIds = resolved.stories.map((story) => resolved.projectIndex.parentMenuById.get(story.id) ?? null);
  if (new Set(parentIds).size !== 1) {
    return mediaRefusal({ valid: false, code: 'multiple-parents' }, 'media:tool.refusal.multipleParents');
  }
  const parentId = parentIds[0];
  const siblings = getContainerEntries(project, parentId, resolved.projectIndex);
  const positions = resolved.stories.map((story) => siblings.findIndex((entry) => entry.id === story.id));
  if (positions.some((position, index) => index > 0 && position !== positions[0] + index)) {
    return mediaRefusal({ valid: false, code: 'not-consecutive' }, 'media:tool.refusal.notConsecutive');
  }

  for (let index = 0; index < resolved.stories.length - 1; index += 1) {
    const story = resolved.stories[index];
    const nextStory = resolved.stories[index + 1];
    const parent = parentId == null ? null : resolved.projectIndex.entryById.get(parentId);
    const behavior = getEffectiveEndBehavior(story, parent, project, project?.rootEntries ?? []);
    const explicitRootMatchesRootDefault = parentId == null
      && story.returnAfterPlay === 'root'
      && behavior.finalTargetId === 'root';
    const hasAmbiguousReturn = !!story.returnAfterPlay
      && behavior.finalTargetId !== `story_play:${nextStory.id}`
      && !explicitRootMatchesRootDefault;
    const hasStoryHomeOverride = !!story.returnOnHome || !!story.returnOnHomeNone;
    if (behavior.usesEndStep || hasAmbiguousReturn || hasStoryHomeOverride) {
      return mediaRefusal({ valid: false, code: 'ambiguous-navigation' }, 'media:tool.refusal.ambiguousNavigation');
    }
  }

  // L'histoire fusionnée garde l'identité de la première et la fin de la dernière : une dernière qui relance
  // directement la première (fin de lecture ou Accueil) donnerait une histoire qui se relance elle-même,
  // refusée à la génération (`port_rules.rs`, `OkLoopsToSelf` / `HomeLoopsToSelf`).
  const firstPlayTarget = `story_play:${resolved.stories[0].id}`;
  const lastStory = resolved.stories.at(-1);
  const lastParent = parentId == null ? null : resolved.projectIndex.entryById.get(parentId);
  const lastBehavior = getEffectiveEndBehavior(lastStory, lastParent, project, project?.rootEntries ?? []);
  if (
    (!lastBehavior.usesEndStep && lastBehavior.finalTargetId === firstPlayTarget)
    || lastBehavior.navigation.storyHome.effectiveTargetId === firstPlayTarget
  ) {
    return mediaRefusal({ valid: false, code: 'ambiguous-navigation' }, 'media:tool.refusal.ambiguousNavigation');
  }

  const removedIds = new Set(resolved.entryIds.slice(1));
  const selectedIds = new Set(resolved.entryIds);
  const incoming = findExternalNavigationToEntries(project, removedIds, selectedIds);
  for (const target of preservedAssemblyTargets(resolved.stories[0], resolved.stories.at(-1))) {
    const targetId = navigationTargetEntryId(target);
    if (targetId && removedIds.has(targetId)) {
      incoming.push({ sourceId: resolved.stories[0].id, targetId });
    }
  }
  if (incoming.length > 0) {
    return mediaRefusal({ valid: false, code: 'incoming-navigation', incoming }, 'media:tool.refusal.incomingNavigation');
  }

  return { ...resolved, valid: true, parentId, positions };
}
