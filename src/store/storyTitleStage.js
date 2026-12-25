export const TITLE_CONTROL_DEFAULTS = Object.freeze({
  autoplay: false,
  ok: true,
  home: true,
  pause: false,
  wheel: true,
});

export function hasPath(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Les contrôles de titre importés préservent le comportement du stage, mais ne
// rendent jamais l'audio optionnel. Seule l'action dédiée de l'éditeur porte
// cette intention explicite.
export function isExplicitSilentStoryTitle(entry) {
  return !hasPath(entry?.itemAudio) && !!entry?.silentTitleStage;
}

export function isStorySelectionAudioRequired(entry) {
  return !hasPath(entry?.itemAudio) && !isExplicitSilentStoryTitle(entry);
}

export function createSilentStoryTitleSettings(currentSettings) {
  return { ...TITLE_CONTROL_DEFAULTS, ...currentSettings };
}

export function createSilentStoryTitleUpdate(currentSettings) {
  return {
    itemAudio: null,
    silentTitleStage: true,
    titleControlSettings: createSilentStoryTitleSettings(currentSettings),
  };
}

export function createStorySelectionAudioUpdate(itemAudio) {
  return {
    itemAudio: itemAudio || null,
    silentTitleStage: false,
  };
}

export function missingTitleMedia(node, kind = node?.type) {
  if (kind === 'root') return { audio: !hasPath(node.rootAudio), image: !hasPath(node.rootImage) };
  if (kind === 'menu') return {
    audio: !node.importedContinuation && !hasPath(node.audio),
    image: !node.autoBlackImage && !hasPath(node.image),
  };
  if (kind === 'story') return { audio: isStorySelectionAudioRequired(node), image: !hasPath(node.itemImage) };
  return { audio: false, image: false };
}
