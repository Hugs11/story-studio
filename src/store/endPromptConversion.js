import { SEQUENCE_CONTROL_DEFAULTS, normalizeSequenceStep } from './mediaFieldUpdates.js';
import {
  isCurrentMenuNavigationTarget,
  isNextStoryNavigationTarget,
  normalizeNavigationTarget,
} from './navigationTargets.js';

// Réglages de l'étape ajoutée quand le scénario part de zéro.
function firstStepControls() {
  return { ...SEQUENCE_CONTROL_DEFAULTS, autoplay: true, ok: true };
}

function hasNextStory(entry, siblings) {
  const index = (siblings ?? []).findIndex((candidate) => candidate.id === entry?.id);
  return index >= 0 && siblings.slice(index + 1).some((candidate) => candidate.type === 'story');
}

// Accueil d'une étape équivalent à celui du message de fin local. Une étape et
// le message n'ont pas le même repli quand la cible ne désigne rien : le message
// suit OK (`story_branch.rs`), l'étape suit l'Accueil de la lecture
// (`after_playback.rs`). Les cibles qui retombent sur ce repli (vide, dossier
// courant, histoire suivante sans histoire après celle-ci) deviennent donc
// « comme OK », pour que la Lunii joue la même chose juste après la conversion.
function homeFieldsFromPrompt(entry, siblings) {
  if (entry.afterPlaybackPromptHomeNone) return { homeNone: true };
  const target = normalizeNavigationTarget(entry.afterPlaybackPromptHomeTarget);
  if (
    !target
    || isCurrentMenuNavigationTarget(target)
    || (isNextStoryNavigationTarget(target) && !hasNextStory(entry, siblings))
  ) {
    return { homeFollowsOk: true };
  }
  return { homeTarget: target };
}

// Étape 1 d'un scénario de fin. Si l'histoire a un message de fin local, l'étape
// en reprend le son, les contrôles et les destinations OK et Accueil.
// `siblings` : les entrées du dossier de l'histoire (ou de la racine).
export function createFirstEndSequenceStep(entry, { name, siblings = [] } = {}) {
  if (!entry?.afterPlaybackPromptAudio) {
    return normalizeSequenceStep({ name, controlSettings: firstStepControls() }, 0);
  }
  const controlSettings = firstStepControls();
  const promptControls = entry.afterPlaybackPromptControlSettings ?? {};
  for (const key of Object.keys(SEQUENCE_CONTROL_DEFAULTS)) {
    if (typeof promptControls[key] === 'boolean') controlSettings[key] = promptControls[key];
  }
  return normalizeSequenceStep({
    name,
    audio: entry.afterPlaybackPromptAudio,
    controlSettings,
    okTarget: entry.afterPlaybackPromptOkTarget ?? null,
    ...homeFieldsFromPrompt(entry, siblings),
  }, 0);
}
