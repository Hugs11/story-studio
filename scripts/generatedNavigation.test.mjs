import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { normalizeProjectData } from '../src/store/projectModel.js';
import { getGenerateErrors } from '../src/store/projectValidation.js';

import {
  CONTEXTUAL_NEXT_STORY_TARGET,
  getDefaultPackEntryDestination,
  getEffectiveEndBehavior,
  getGeneratedEndNodeHomeNavigation,
  getGeneratedEndNodeReturnNavigation,
  getPresentedEndNodeHomeNavigation,
  getPresentedEndNodeReturnNavigation,
  getGeneratedStoryNavigation,
  getPackStartReturnLabel,
  hasGeneratedEndNode,
  hasVisibleEndNode,
  isCombinedNightStoryBypass,
  summarizeEffectiveStoryEnds,
} from '../src/store/generatedNavigation.js';
import {
  getGeneratedMenuControls,
  getGeneratedStoryPlayControls,
  hasGeneratedLocalEndMessage,
} from '../src/store/generatedPlayback.js';

function story(id, fields = {}) {
  return {
    id,
    type: 'story',
    name: id.toUpperCase(),
    audio: `${id}.mp3`,
    itemAudio: `${id}-title.mp3`,
    controlSettings: {},
    ...fields,
  };
}

function project(rootEntries, fields = {}) {
  return {
    projectType: 'pack',
    rootEntries,
    globalOptions: {},
    ...fields,
  };
}

test('folder destinations advance default stories and preserve explicit playback controls', () => {
  for (const destination of ['next_story', 'root']) {
    const children = [story('a'), story('b'), story('c')];
    const menu = { id: 'm', type: 'menu', returnAfterPlay: destination, children };
    const p = project([menu, story('z')]);
    for (const [index, entry] of children.entries()) {
      const behavior = getEffectiveEndBehavior(entry, menu, p, p.rootEntries);
      assert.equal(behavior.generatedPlayControls.autoplay, true);
      assert.equal(behavior.autoContinuation, true);
      assert.equal(behavior.finalTargetId, destination === 'root' ? 'root' : ['story:b', 'story:c', 'm'][index]);
      assert.equal(behavior.navigation.storyHome.isConfigured, false);
    }
    const stay = story('stay', { controlSettings: { ok: true, autoplay: false } });
    assert.equal(getGeneratedStoryPlayControls(stay, menu, p).autoplay, false);
    const auto = story('auto', { controlSettings: { ok: false, autoplay: true } });
    assert.equal(getGeneratedStoryPlayControls(auto, menu, p).forceAutoplay, false);
  }
});

test('direct returnAfterPlay is exposed when no end node is generated', () => {
  const a = story('a', { returnAfterPlay: 'root' });
  const nav = getGeneratedStoryNavigation(a, null, project([a]), [a]);

  assert.equal(nav.usesEndNode, false);
  assert.equal(nav.directReturn.isModified, true);
  assert.equal(nav.directReturn.targetId, 'root');
});

test('story Home remains visible even when it matches the end target', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', returnAfterPlay: 'root', children: [] };
  const a = story('a', { returnOnHome: 'root' });
  menu.children = [a];
  const nav = getGeneratedStoryNavigation(a, menu, project([menu]), [menu]);

  assert.equal(nav.storyHome.isConfigured, true);
  assert.equal(nav.storyHome.targetId, 'root');
  assert.equal(nav.directReturn.targetId, 'root');
});

test('end node does not hide a story returnOnHome override', () => {
  const a = story('a', { returnOnHome: 'root' });
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true, endNode: true },
  });

  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(nav.usesEndNode, true);
  assert.equal(nav.directReturn.isBypassedByEndNode, true);
  assert.equal(nav.endNodeReturn.targetId, 'root');
  assert.equal(nav.storyHome.isConfigured, true);
  assert.equal(nav.storyHome.targetId, 'root');
});

test('global end message controls mirror endMessageAutoplay', () => {
  const first = story('first');
  const second = story('second');
  const value = project([first, second], {
    nightModeAudio: 'night.mp3',
    globalOptions: {
      nightMode: true,
      endNode: true,
      endMessageAutoplay: false,
    },
  });

  const navigation = getGeneratedStoryNavigation(first, null, value, value.rootEntries);

  assert.equal(navigation.endMessage.controls.autoplay, false);
  assert.equal(navigation.endMessage.controls.ok, true);
});

test('returnOnHomeNone with disabled Home is a visible disabled behavior', () => {
  const a = story('a', { returnOnHomeNone: true, controlSettings: { home: false } });
  const nav = getGeneratedStoryNavigation(a, null, project([a]), [a]);

  assert.equal(nav.storyHome.isNone, true);
  assert.equal(nav.storyHome.isImplicit, false);
  assert.equal(nav.storyHome.targetId, null);
  assert.equal(nav.storyHome.effectiveTargetId, null);
});

// Le moteur n'écrit aucune transition Accueil : la Lunii revient à l'Écran
// d'entrée, pas au dossier (`document_builder.rs`,
// `active_home_without_destination_writes_no_home_transition`).
test('returnOnHomeNone with active Home returns to the pack start', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { returnOnHomeNone: true, controlSettings: { home: true } });
  menu.children = [a];
  const nav = getGeneratedStoryNavigation(a, menu, project([menu]), [menu]);

  assert.equal(nav.storyHome.isNone, false);
  assert.equal(nav.storyHome.isImplicit, true);
  assert.equal(nav.storyHome.isPackStart, true);
  assert.equal(nav.storyHome.targetId, null);
  assert.equal(nav.storyHome.effectiveTargetId, null);
});

test('nightModeReturn next_story resolves by source story and stays contextual globally', () => {
  const a = story('a');
  const b = story('b');
  const p = project([a, b], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'next_story',
    globalOptions: { nightMode: true },
  });

  const aNav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);
  const bNav = getGeneratedStoryNavigation(b, null, p, p.rootEntries);
  const endNodeReturn = getGeneratedEndNodeReturnNavigation(p);

  assert.equal(aNav.usesEndNode, true);
  assert.equal(aNav.endNodeReturn.targetId, 'story:b');
  assert.equal(bNav.endNodeReturn.targetId, 'story:b');
  assert.equal(endNodeReturn.targetId, CONTEXTUAL_NEXT_STORY_TARGET);
});

test('nightModeHomeReturn next_story is contextual on the global end node badge', () => {
  const a = story('a');
  const b = story('b');
  const p = project([a, b], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    nightModeHomeReturn: 'next_story',
    globalOptions: { nightMode: true },
  });

  const home = getGeneratedEndNodeHomeNavigation(p);

  assert.equal(home.targetId, CONTEXTUAL_NEXT_STORY_TARGET);
  assert.equal(home.isNightMode, true);
});

test('local prompt Home is distinct from end-node Home', () => {
  const a = story('a', {
    afterPlaybackPromptAudio: 'prompt.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeTarget: 'story:b',
  });
  const b = story('b');
  const p = project([a, b], {
    nightModeAudio: 'night.mp3',
    nightModeHomeReturn: 'next_story',
    globalOptions: { nightMode: true },
  });
  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(nav.usesEndNode, false);
  assert.equal(nav.promptReturn.targetId, 'root');
  assert.equal(nav.promptHome.targetId, 'story:b');
  assert.equal(getGeneratedEndNodeHomeNavigation(p).targetId, CONTEXTUAL_NEXT_STORY_TARGET);
});

test('prompt Home 3 states are exposed distinctly in the mirror (none/follow-ok/target)', () => {
  const b = story('b');

  // homeNone → aucune transition, jamais assimilée au retour OK
  const noneStory = story('a', {
    afterPlaybackPromptAudio: 'prompt.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeNone: true,
  });
  const noneNav = getGeneratedStoryNavigation(noneStory, null, project([noneStory, b]), [noneStory, b]);
  assert.equal(noneNav.promptHome.kind, 'none');
  assert.equal(noneNav.promptHome.effectiveTargetId, null);

  // sans homeTarget ni homeNone → suit la destination OK
  const followStory = story('a', {
    afterPlaybackPromptAudio: 'prompt.mp3',
    afterPlaybackPromptOkTarget: 'root',
  });
  const followNav = getGeneratedStoryNavigation(followStory, null, project([followStory, b]), [followStory, b]);
  assert.equal(followNav.promptHome.kind, 'follow-ok');
  assert.equal(followNav.promptHome.targetId, null);
  assert.equal(followNav.promptHome.effectiveTargetId, 'root');
  assert.equal(followNav.promptHome.effectiveTargetId, followNav.promptReturn.targetId);

  // homeTarget explicite → transition résolue vers la cible
  const targetStory = story('a', {
    afterPlaybackPromptAudio: 'prompt.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeTarget: 'story:b',
  });
  const targetNav = getGeneratedStoryNavigation(targetStory, null, project([targetStory, b]), [targetStory, b]);
  assert.equal(targetNav.promptHome.kind, 'target');
  assert.equal(targetNav.promptHome.targetId, 'story:b');
  assert.equal(targetNav.promptHome.effectiveTargetId, 'story:b');
});

test('global end Home empty stays none: no distinct home badge, never conflated with OK return', () => {
  const a = story('a');
  const withHome = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    nightModeHomeReturn: 'menu:m1',
    globalOptions: { nightMode: true },
  });
  const emptyHome = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true },
  });

  // Home vide → none → pas de badge Home distinct (retour au début du pack, pas « suit OK »)
  assert.equal(getGeneratedEndNodeHomeNavigation(emptyHome), null);
  // Home explicite distinct du retour → badge présent
  assert.equal(getGeneratedEndNodeHomeNavigation(withHome).targetId, 'm1');
});

test('mirror resolves prompt OK next_story to the next sibling, menu on the last (aligns with Rust)', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { afterPlaybackPromptAudio: 'p.mp3', afterPlaybackPromptOkTarget: 'next_story' });
  const b = story('b', { afterPlaybackPromptAudio: 'p.mp3', afterPlaybackPromptOkTarget: 'next_story' });
  menu.children = [a, b];
  const p = project([menu]);

  const aNav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);
  const bNav = getGeneratedStoryNavigation(b, menu, p, p.rootEntries);

  assert.equal(aNav.promptReturn.targetId, 'story:b');
  // Dernière sœur : repli canonique sur le retour de lecture (le menu parent).
  assert.equal(bNav.promptReturn.targetId, 'menu-1');
});

test('mirror resolves prompt Home next_story to the next sibling', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { afterPlaybackPromptAudio: 'p.mp3', afterPlaybackPromptHomeTarget: 'next_story' });
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu]);

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.promptHome.kind, 'target');
  assert.equal(nav.promptHome.targetId, 'story:b');
  assert.equal(nav.promptHome.effectiveTargetId, 'story:b');
});

test('mirror: prompt Home next_story on the last story falls back to the prompt OK target, not the story Home', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b', {
    afterPlaybackPromptAudio: 'p.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeTarget: 'next_story',
  });
  menu.children = [a, b];
  const p = project([menu]);

  const nav = getGeneratedStoryNavigation(b, menu, p, p.rootEntries);

  assert.equal(nav.promptReturn.targetId, 'root');
  // Home suit la destination OK du prompt (racine), jamais le menu parent (Home d'histoire).
  assert.equal(nav.promptHome.effectiveTargetId, 'root');
});

test('mirror: prompt Home current_menu follows prompt OK, not the parent menu', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', {
    afterPlaybackPromptAudio: 'p.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeTarget: 'current_menu',
  });
  menu.children = [a];
  const p = project([menu]);

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.promptReturn.targetId, 'root');
  assert.equal(nav.promptHome.effectiveTargetId, 'root');
});

test('mirror: prompt Home story_play targets the story approach, not direct playback', () => {
  const a = story('a', {
    afterPlaybackPromptAudio: 'p.mp3',
    afterPlaybackPromptHomeTarget: 'story_play:b',
  });
  const b = story('b');
  const p = project([a, b]);

  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(nav.promptHome.targetId, 'story:b');
  assert.equal(nav.promptHome.effectiveTargetId, 'story:b');
});

test('mirror resolves sequence final OK next_story to the next sibling, menu on the last', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { afterPlaybackSequence: [{ id: 's1', okTarget: 'next_story' }] });
  const b = story('b', { afterPlaybackSequence: [{ id: 's2', okTarget: 'next_story' }] });
  menu.children = [a, b];
  const p = project([menu]);

  const aBehavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);
  const bBehavior = getEffectiveEndBehavior(b, menu, p, p.rootEntries);

  assert.equal(aBehavior.endStepKind, 'sequence');
  assert.equal(aBehavior.finalTargetId, 'story:b');
  assert.equal(bBehavior.finalTargetId, 'menu-1');
});

test('imported night prompt keeps the end-node badge (option B)', () => {
  const a = story('a', {
    afterPlaybackPromptAudio: 'night.mp3',
    afterPlaybackPromptOkTarget: 'root',
    afterPlaybackPromptHomeNone: true,
  });
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true },
  });
  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(nav.endNodeReturn.isActive, true);
  assert.equal(nav.endNodeReturn.isImportedPrompt, true);
  assert.equal(nav.endNodeReturn.targetId, 'root');
  assert.equal(nav.promptReturn.isImportedNightPrompt, true);
});

test('configured Home on a disabled Home button is marked inactive', () => {
  const a = story('a', {
    returnOnHome: 'root',
    controlSettings: { home: false },
  });
  const nav = getGeneratedStoryNavigation(a, null, project([a]), [a]);

  assert.equal(nav.storyHome.isConfigured, true);
  assert.equal(nav.storyHome.isInactive, true);
});

test('combined night story bypass mirrors native_pack should_emit_combined_story_stage gate', () => {
  const a = story('a', {
    audio: 'same.mp3',
    itemAudio: 'same.mp3',
    returnAfterPlay: 'root',
    controlSettings: { wheel: true, autoplay: true },
  });
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true },
  });
  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(isCombinedNightStoryBypass(a, p), true);
  assert.equal(nav.usesEndNode, false);
  assert.equal(nav.directReturn.isModified, true);
});

test('combined gate without returnAfterPlay still routes through end node', () => {
  const a = story('a', {
    audio: 'same.mp3',
    itemAudio: 'same.mp3',
    controlSettings: { wheel: true, autoplay: true },
  });
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true },
  });
  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  assert.equal(isCombinedNightStoryBypass(a, p), false);
  assert.equal(nav.usesEndNode, true);
});

test('end node fallback for a menu story uses the menu (mirrors Rust compute_night_bridge_targets fallback)', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  menu.children = [a];
  const p = project([menu], {
    nightModeAudio: 'night.mp3',
    // nightModeReturn vide → fallback contextuel par histoire
    globalOptions: { nightMode: true },
  });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.endNodeReturn.isActive, true);
  assert.equal(nav.endNodeReturn.isConfigured, false);
  assert.equal(nav.endNodeReturn.targetId, null);
  assert.equal(nav.endNodeReturn.effectiveTargetId, 'menu-1');
});

test('end node fallback respects explicit story returnAfterPlay', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const target = story('target');
  const a = story('a', { returnAfterPlay: 'story:target' });
  menu.children = [a, target];
  const p = project([menu], {
    nightModeAudio: 'night.mp3',
    globalOptions: { nightMode: true },
  });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);
  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);
  const summary = summarizeEffectiveStoryEnds([a], () => menu, p, p.rootEntries);

  assert.equal(nav.endNodeReturn.effectiveTargetId, 'story:target');
  assert.equal(behavior.endStepKind, 'night-end-node');
  assert.equal(behavior.finalTargetId, 'story:target');
  assert.equal(summary.commonFinalTargetId, 'story:target');
});

test('an explicit global end return overrides the story destination', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const target = story('target');
  const a = story('a', { returnAfterPlay: 'story:target' });
  menu.children = [a, target];
  const p = project([menu], {
    nightModeAudio: 'night.mp3',
    nightModeReturn: 'root',
    globalOptions: { nightMode: true },
  });

  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(behavior.navigation.directReturn.targetId, 'story:target');
  assert.equal(behavior.navigation.endNodeReturn.targetId, 'root');
  assert.equal(behavior.finalTargetId, 'root');
});

test('autoNext: story without override returns to next sibling (mirrors Rust auto_next_active)', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.directReturn.targetId, 'story_play:b');
  // Pas marqué comme modifié : l'utilisateur n'a pas configuré returnAfterPlay
  assert.equal(nav.directReturn.isModified, false);
});

test('menu autoplay disabled is preserved when the menu is a real root choice', () => {
  const first = { id: 'menu-1', type: 'menu', name: 'Menu 1', controlSettings: { autoplay: false }, children: [story('a')] };
  const second = { id: 'menu-2', type: 'menu', name: 'Menu 2', controlSettings: { autoplay: false }, children: [story('b')] };
  const p = project([first, second]);

  const controls = getGeneratedMenuControls(first, null, p);

  assert.equal(controls.isChoiceNode, true);
  assert.equal(controls.autoplay, false);
  assert.equal(controls.forceAutoplay, false);
});

test('single root menu is forced to autoplay even when its local autoplay is disabled', () => {
  const menu = {
    id: 'menu-1',
    type: 'menu',
    name: 'Menu',
    controlSettings: { autoplay: false, wheel: true },
    children: [story('a')],
  };
  const p = project([menu]);

  const controls = getGeneratedMenuControls(menu, null, p);

  assert.equal(controls.isChoiceNode, false);
  assert.equal(controls.wheel, false);
  assert.equal(controls.autoplay, true);
  assert.equal(controls.forceAutoplay, true);
});

test('single root menu with multiple children preserves its choice controls', () => {
  const menu = {
    id: 'menu-1',
    type: 'menu',
    name: 'Menu',
    controlSettings: { autoplay: false, wheel: true },
    children: [story('a'), story('b')],
  };
  const p = project([menu]);

  const controls = getGeneratedMenuControls(menu, null, p);

  assert.equal(controls.isChoiceNode, true);
  assert.equal(controls.wheel, true);
  assert.equal(controls.autoplay, false);
  assert.equal(controls.forceAutoplay, false);
});

test('default story inside a menu auto-continues when Rust forces playback autoplay', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { controlSettings: { ok: false, autoplay: false } });
  menu.children = [a];
  const p = project([menu]);

  const controls = getGeneratedStoryPlayControls(a, menu, p);
  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(controls.forceAutoplay, true);
  assert.equal(controls.autoplay, true);
  assert.equal(behavior.autoContinuation, true);
  assert.equal(behavior.finalTargetId, 'menu-1');
});

test('story inside a menu can stay on screen when OK is enabled', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { controlSettings: { ok: true, autoplay: false } });
  menu.children = [a];
  const p = project([menu]);

  const controls = getGeneratedStoryPlayControls(a, menu, p);
  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(controls.forceAutoplay, false);
  assert.equal(controls.autoplay, false);
  assert.equal(behavior.autoContinuation, false);
  assert.equal(behavior.finalTargetId, null);
});

test('effective end behavior: autoNext without end step goes directly to next story playback', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(behavior.autoNext.applies, true);
  assert.equal(behavior.autoNext.hasNextStory, true);
  assert.equal(behavior.usesEndStep, false);
  assert.equal(behavior.finalTargetId, 'story_play:b');
  assert.equal(behavior.autoContinuation, true);
});

test('effective end behavior: autoNext suppresses the global end node', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], {
    nightModeAudio: 'night.mp3',
    globalOptions: { autoNext: true, nightMode: true },
  });

  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(behavior.autoNext.applies, true);
  assert.equal(behavior.usesEndStep, false);
  assert.equal(behavior.endStepKind, null);
  assert.equal(behavior.finalTargetId, 'story_play:b');
});

test('effective end behavior: autoNext suppresses a local prompt', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { afterPlaybackPromptAudio: 'end-a.mp3' });
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(behavior.autoNext.applies, true);
  assert.equal(behavior.usesEndStep, false);
  assert.equal(behavior.endStepKind, null);
  assert.equal(behavior.navigation.hasPrompt, false);
  assert.equal(behavior.navigation.endMessage.presentationKind, 'none');
  assert.equal(behavior.finalTargetId, 'story_play:b');
});

test('autoNext classe aussi une sequence stockee mais inactive comme aucune fin', () => {
  const a = story('a', { afterPlaybackSequence: [{ id: 's1' }] });
  const b = story('b');
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [a, b] };
  const nav = getGeneratedStoryNavigation(a, menu, project([menu], { globalOptions: { autoNext: true } }), [menu]);

  assert.equal(nav.hasSequence, false);
  assert.equal(nav.endMessage.presentationKind, 'none');
});

test('effective end behavior: autoNext overrides explicit story return', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { returnAfterPlay: 'root' });
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const behavior = getEffectiveEndBehavior(a, menu, p, p.rootEntries);

  assert.equal(behavior.autoNext.applies, true);
  assert.equal(behavior.navigation.directReturn.targetId, 'story_play:b');
  assert.equal(behavior.navigation.directReturn.isModified, false);
  assert.equal(behavior.finalTargetId, 'story_play:b');
});

test('effective end behavior: autoNext last story falls back to parent menu', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const behavior = getEffectiveEndBehavior(b, menu, p, p.rootEntries);

  assert.equal(behavior.autoNext.applies, true);
  assert.equal(behavior.autoNext.hasNextStory, false);
  assert.equal(behavior.autoNext.isLastStory, true);
  assert.equal(behavior.finalTargetId, 'menu-1');
});

test('autoNext combined with end-node suppresses the end node', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], {
    nightModeAudio: 'night.mp3',
    globalOptions: { autoNext: true, nightMode: true },
  });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.endNodeReturn.isActive, false);
  assert.equal(nav.endNodeReturn.isConfigured, false);
  assert.equal(nav.endNodeReturn.effectiveTargetId, null);
  assert.equal(nav.usesEndNode, false);
  assert.equal(nav.directReturn.targetId, 'story_play:b');
});

test('nativeGraph preserve does not mask autoNext preview behavior', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { nativeStageId: 'stage-a' });
  const b = story('b', { nativeStageId: 'stage-b' });
  menu.children = [a, b];
  const p = project([menu], {
    nativeGraph: {
      preserveForRoundTrip: true,
      document: { stageNodes: [], actionNodes: [] },
    },
    globalOptions: { autoNext: true },
  });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.directReturn.targetId, 'story_play:b');
  assert.equal(nav.usesEndNode, false);
});

test('autoNext: last story of a menu falls back to menu parent', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const nav = getGeneratedStoryNavigation(b, menu, p, p.rootEntries);

  assert.equal(nav.directReturn.targetId, 'menu-1');
});

test('autoNext: explicit returnAfterPlay is ignored by auto_next', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [] };
  const a = story('a', { returnAfterPlay: 'root' });
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu], { globalOptions: { autoNext: true } });

  const nav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);

  assert.equal(nav.directReturn.targetId, 'story_play:b');
  assert.equal(nav.directReturn.isModified, false);
});

test('end node fallback for a root story keeps its root index target', () => {
  const a = story('a');
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    globalOptions: { nightMode: true },
  });

  const nav = getGeneratedStoryNavigation(a, null, p, p.rootEntries);

  // À la racine, sans parent menu et sans returnAfterPlay, le fallback retombe
  // sur l'option racine de cette histoire (transition(root_action_id, root_index)).
  assert.equal(nav.endNodeReturn.isActive, true);
  assert.equal(nav.endNodeReturn.effectiveTargetId, 'story:a');
});

test('end node fallback for second root story keeps its root index target', () => {
  const a = story('a');
  const b = story('b');
  const p = project([a, b], {
    nightModeAudio: 'night.mp3',
    globalOptions: { nightMode: true },
  });

  const nav = getGeneratedStoryNavigation(b, null, p, p.rootEntries);

  assert.equal(nav.endNodeReturn.effectiveTargetId, 'story:b');
});

test('menu returnAfterPlay next_story resolves by child source story', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', returnAfterPlay: 'next_story', children: [] };
  const a = story('a');
  const b = story('b');
  menu.children = [a, b];
  const p = project([menu]);

  const aNav = getGeneratedStoryNavigation(a, menu, p, p.rootEntries);
  const bNav = getGeneratedStoryNavigation(b, menu, p, p.rootEntries);

  assert.equal(aNav.directReturn.targetId, 'story:b');
  assert.equal(bNav.directReturn.targetId, 'menu-1');
});

test('default pack destination resolves to the first root entry (mirrors Rust transition(root_action_id, 0))', () => {
  const menu = { id: 'menu-1', type: 'menu', name: 'Quelle histoire ?', children: [] };
  const story1 = story('s1');
  const p = project([menu, story1]);

  const dest = getDefaultPackEntryDestination(p);

  assert.equal(dest.id, 'menu-1');
  assert.equal(dest.name, 'Quelle histoire ?');
  assert.equal(dest.type, 'menu');
});

test('default pack destination returns null for empty project', () => {
  const p = project([]);
  assert.equal(getDefaultPackEntryDestination(p), null);
});

test('pack start return label exposes the first concrete destination', () => {
  const menu = { id: 'menu-1', type: 'menu', name: "Que va faire Léo aujourd'hui ?", children: [] };
  const rootStory = story('root-story', { name: 'Une histoire directe' });

  assert.equal(
    getPackStartReturnLabel(project([menu])),
    "Retour vers « Que va faire Léo aujourd'hui ? »",
  );
  assert.equal(
    getPackStartReturnLabel(project([rootStory])),
    'Retour vers « Une histoire directe »',
  );
  assert.equal(getPackStartReturnLabel(project([])), 'Retour à la couverture du pack');
});

test('multi story summary keeps distinct root story destinations', () => {
  const a = story('a', { controlSettings: { autoplay: true } });
  const b = story('b', { controlSettings: { autoplay: true } });
  const p = project([a, b]);

  const summary = summarizeEffectiveStoryEnds([a, b], () => null, p, p.rootEntries);

  assert.equal(summary.isMixed, false);
  assert.equal(summary.autoContinuation, true);
  assert.equal(summary.commonFinalTargetId, null);
  assert.equal(summary.hasDifferentDestinations, true);
});

test('multi story summary exposes a shared effective parent destination', () => {
  const a = story('a', { controlSettings: { autoplay: true } });
  const b = story('b', { controlSettings: { autoplay: true } });
  const menu = { id: 'menu-1', type: 'menu', name: 'Menu', children: [a, b] };
  const p = project([menu]);

  const summary = summarizeEffectiveStoryEnds([a, b], () => menu, p, p.rootEntries);

  assert.equal(summary.isMixed, false);
  assert.equal(summary.autoContinuation, true);
  assert.equal(summary.commonFinalTargetId, 'menu-1');
  assert.equal(summary.hasDifferentDestinations, false);
});

test('multi story summary reports mixed continuation modes', () => {
  const a = story('a', { controlSettings: { autoplay: true } });
  const b = story('b', { controlSettings: { autoplay: false } });
  const p = project([a, b]);

  const summary = summarizeEffectiveStoryEnds([a, b], () => null, p, p.rootEntries);

  assert.equal(summary.isMixed, true);
  assert.equal(summary.autoContinuation, false);
  assert.equal(summary.showDestination, true);
  assert.equal(summary.commonFinalTargetId, null);
});

test('endNode without audio remains non-generated but participates in the presented route', () => {
  const a = story('a');
  const p = project([a], {
    globalOptions: { endNode: true },
  });
  const navigation = getGeneratedStoryNavigation(a, null, p, p.rootEntries);
  const behavior = getEffectiveEndBehavior(a, null, p, p.rootEntries);

  assert.equal(hasVisibleEndNode(p), true);
  assert.equal(hasGeneratedEndNode(p), false);
  assert.equal(getGeneratedEndNodeHomeNavigation({ ...p, nightModeHomeReturn: 'root' }), null);
  assert.equal(getGeneratedEndNodeReturnNavigation(p), null);
  assert.equal(getPresentedEndNodeReturnNavigation(p)?.isContextual, true);
  assert.equal(getPresentedEndNodeHomeNavigation({ ...p, nightModeHomeReturn: 'root' })?.targetId, 'root');
  assert.equal(navigation.usesEndNode, false);
  assert.equal(navigation.endNodeReturn.isActive, false);
  assert.equal(navigation.endNodeReturn.isPresented, true);
  assert.equal(behavior.endStepKind, 'end-node');
  assert.equal(behavior.usesEndStep, true);
});

test('autoNext hides visible/generated end node controls', () => {
  const p = project([], {
    nightModeAudio: 'night.mp3',
    globalOptions: { autoNext: true, nightMode: true, endNode: true },
  });

  assert.equal(hasVisibleEndNode(p), false);
  assert.equal(hasGeneratedEndNode(p), false);
  assert.equal(getGeneratedEndNodeReturnNavigation(p), null);
});

test('end node global return without setting is marked contextual, not root', () => {
  const a = story('a');
  const p = project([a], {
    nightModeAudio: 'night.mp3',
    globalOptions: { nightMode: true },
  });

  const nav = getGeneratedEndNodeReturnNavigation(p);

  assert.equal(nav.targetId, null);
  assert.equal(nav.isExplicit, false);
  assert.equal(nav.isContextual, true);
  assert.equal(nav.isDefaultContextual, true);
});

test('la bascule Enchaîner/Rester est masquée avec une fin personnelle, présente sans', () => {
  const prompt = { afterPlaybackPromptAudio: 'fin.mp3' };
  const sequence = { afterPlaybackSequence: [{ id: 's1' }] };
  assert.equal(hasGeneratedLocalEndMessage(prompt, false), true);
  assert.equal(hasGeneratedLocalEndMessage(sequence, false), true);
  assert.equal(hasGeneratedLocalEndMessage({}, false), false);
  assert.equal(hasGeneratedLocalEndMessage({ afterPlaybackPromptAudio: '  ' }, false), false);
  assert.equal(hasGeneratedLocalEndMessage(prompt, true), false);
  assert.equal(hasGeneratedLocalEndMessage({ ...prompt, nativeStageId: 'n1' }, false), true);
  assert.equal(hasGeneratedLocalEndMessage({ ...sequence, nativeStageId: 'n1' }, false), true);
});

test('une fin personnelle force la lecture automatique, histoire importée comprise', () => {
  const project = { globalOptions: {} };
  const entry = { afterPlaybackPromptAudio: 'fin.mp3', controlSettings: { autoplay: false, ok: true } };
  assert.equal(getGeneratedStoryPlayControls(entry, null, project).forceAutoplay, true);
  const imported = { ...entry, nativeStageId: 'n1' };
  assert.equal(getGeneratedStoryPlayControls(imported, null, project).forceAutoplay, true);
  assert.equal(getGeneratedStoryPlayControls(imported, null, project).autoplay, true);
});

test('menu endings fixture shared with Rust: play controls and exit verdict', () => {
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/menu-endings.json', import.meta.url), 'utf8'));
  for (const fixture of fixtures.cases) {
    const project = normalizeProjectData(fixture.project);
    const find = (entries) => entries.flatMap((entry) => (entry.id === 'a' ? [entry] : find(entry.children ?? [])));
    const findParent = (entries, parent = null) => entries.flatMap((entry) => (entry.id === 'a'
      ? [parent] : findParent(entry.children ?? [], entry)));
    const [entry] = find(project.rootEntries);
    const [parent] = findParent(project.rootEntries);
    const controls = getGeneratedStoryPlayControls(entry, parent, project);
    const refused = getGenerateErrors(project, {}).some((message) => /Fin sans sortie/.test(String(message)));
    assert.equal(refused, fixture.refused, fixture.name);
    // Projet brut, sans normalisation : exerce `hasNonEmptyValue` sur les chaînes vides ou blanches.
    const rawProject = fixture.project;
    const [rawEntry] = find(rawProject.rootEntries);
    const [rawParent] = findParent(rawProject.rootEntries);
    const rawControls = getGeneratedStoryPlayControls(rawEntry, rawParent, rawProject);
    assert.deepEqual(
      { ok: rawControls.ok, autoplay: rawControls.autoplay, home: rawControls.home },
      { ok: controls.ok, autoplay: controls.autoplay, home: controls.home },
      `${fixture.name} (projet brut)`,
    );
    if (fixture.menu) {
      const findMenu = (entries) => entries.flatMap((e) => (e.id === fixture.menu.id ? [e] : findMenu(e.children ?? [])));
      for (const source of [project, rawProject]) {
        const [menu] = findMenu(source.rootEntries);
        const menuControls = getGeneratedMenuControls(menu, null, source);
        assert.deepEqual({ wheel: menuControls.wheel, autoplay: menuControls.autoplay },
          { wheel: fixture.menu.wheel, autoplay: fixture.menu.autoplay }, `${fixture.name} (menu)`);
      }
    }
    if (fixture.play) {
      assert.deepEqual({ ok: controls.ok, autoplay: controls.autoplay, home: controls.home }, fixture.play, fixture.name);
    }
  }
});

test('histoire importée avec audio de fin : « À la fin » annonce ce que fait la Lunii', () => {
  // La bascule « Rester sur l'Écran / Enchaîner » est masquée avec une fin personnelle ; le résumé
  // « À la fin » (`autoContinuation`) doit dire ce que fait l'écran de lecture généré (fixture
  // partagée avec Rust) : le message part seul, quel que soit le réglage d'origine.
  const fixtures = JSON.parse(readFileSync(new URL('./fixtures/menu-endings.json', import.meta.url), 'utf8'));
  const cases = fixtures.cases.filter((fixture) => fixture.name.startsWith('histoire importée, audio de fin'));
  assert.equal(cases.length, 2);
  for (const fixture of cases) {
    const project = normalizeProjectData(fixture.project);
    const entry = project.rootEntries.find((candidate) => candidate.id === 'a');
    const behavior = getEffectiveEndBehavior(entry, null, project, project.rootEntries);
    assert.equal(behavior.autoContinuation, fixture.play.autoplay, fixture.name);
  }
});
