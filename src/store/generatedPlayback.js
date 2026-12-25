function hasNonEmptyValue(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

const GENERATED_GLOBAL_END_CONTROLS = Object.freeze({
  wheel: false,
  ok: true,
  home: true,
  pause: false,
  autoplay: true,
});

// Miroir de `night_story_controls` / `prompt_controls_from_settings` Rust.
// Une projection technique garde ses controles importes ; un message global
// sans projection emet les controles configures du night bridge.
export function getGeneratedEndMessageControls(entry, {
  usePromptControls = false,
  globalAutoplay = GENERATED_GLOBAL_END_CONTROLS.autoplay,
} = {}) {
  if (!usePromptControls) {
    return {
      ...GENERATED_GLOBAL_END_CONTROLS,
      autoplay: globalAutoplay !== false,
    };
  }
  const controls = entry?.afterPlaybackPromptControlSettings ?? {};
  return {
    wheel: controls.wheel ?? GENERATED_GLOBAL_END_CONTROLS.wheel,
    ok: controls.ok ?? GENERATED_GLOBAL_END_CONTROLS.ok,
    home: controls.home ?? GENERATED_GLOBAL_END_CONTROLS.home,
    pause: controls.pause ?? GENERATED_GLOBAL_END_CONTROLS.pause,
    autoplay: controls.autoplay ?? GENERATED_GLOBAL_END_CONTROLS.autoplay,
  };
}

function getStoryPlaySimpleLeafPlayback(entry, parentMenu, project) {
  if (!!project?.globalOptions?.autoNext) return true;
  if (!parentMenu) return false;
  return !hasNonEmptyValue(entry?.returnAfterPlay);
}

// Fin personnelle (invite ou séquence) qui part seule, comme le message global : la bascule
// Enchaîner / Rester n'a plus de sens. Vaut aussi pour une histoire importée (`nativeStageId`) :
// une fin ajoutée par l'auteur n'est pas un réglage d'origine à préserver.
export function hasGeneratedLocalEndMessage(entry, autoNextActive) {
  return !autoNextActive
    && (hasNonEmptyValue(entry?.afterPlaybackPromptAudio)
      || (entry?.afterPlaybackSequence?.length ?? 0) > 0);
}

export function getGeneratedStoryPlayControls(entry, parentMenu, project) {
  const controls = entry?.controlSettings ?? {};
  const autoNextActive = !!project?.globalOptions?.autoNext;
  const hasEffectiveNightMode = !!project?.nightModeAudio && !autoNextActive;
  const simpleLeafPlayback = getStoryPlaySimpleLeafPlayback(entry, parentMenu, project);
  const configuredAutoplay = controls.autoplay === true;
  const configuredOk = controls.ok === true;
  const hasLocalEndMessage = hasGeneratedLocalEndMessage(entry, autoNextActive);
  const forceAutoplay = !!(
    autoNextActive
    || hasNonEmptyValue(entry?.returnAfterPlay)
    || hasEffectiveNightMode
    || hasLocalEndMessage
    || (simpleLeafPlayback && !configuredOk && !configuredAutoplay)
  );

  return {
    wheel: controls.wheel === true,
    ok: configuredOk,
    home: controls.home ?? true,
    pause: controls.pause ?? true,
    autoplay: forceAutoplay || configuredAutoplay,
    forceAutoplay,
  };
}

export function getGeneratedMenuControls(menu, parentMenu, project) {
  const controls = menu?.controlSettings ?? {};
  const isRootMenu = !parentMenu;
  const rootHasMultipleEntries = (project?.rootEntries?.length ?? 0) > 1;
  const hasMultipleChildren = (menu?.children?.length ?? 0) > 1;
  const forceChoiceNode = isRootMenu && (rootHasMultipleEntries || hasMultipleChildren);
  const isChoiceNode = !!(
    hasNonEmptyValue(menu?.returnOnHome)
    || parentMenu
    || forceChoiceNode
  );

  return {
    wheel: isChoiceNode ? (controls.wheel ?? true) : false,
    ok: controls.ok ?? true,
    home: controls.home ?? true,
    pause: controls.pause ?? false,
    autoplay: isChoiceNode ? (controls.autoplay ?? false) : true,
    isChoiceNode,
    forceAutoplay: !isChoiceNode,
  };
}
