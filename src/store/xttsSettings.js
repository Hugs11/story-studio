import i18n from 'i18next';
import { translateAi } from '../i18n/aiPresentation.js';
import { KEYS, read as readSetting, write as writeSetting } from './persistentSettings.js';

// Voix Piper par défaut — doit correspondre au catalogue Rust
// (`services/piper/catalog.rs`).
export const PIPER_DEFAULT_VOICE = 'fr_FR-siwis-medium';
export const PIPER_DEFAULT_LANGUAGE = 'fr_FR';

export const PIPER_LANGUAGE_OPTIONS = [
  { value: 'fr_FR', labelKey: 'ai:voice.language.fr', defaultVoice: PIPER_DEFAULT_VOICE },
  { value: 'en_GB', labelKey: 'ai:voice.language.enGB', defaultVoice: 'en_GB-jenny_dioco-medium' },
  { value: 'en_US', labelKey: 'ai:voice.language.enUS', defaultVoice: 'en_US-kristin-medium' },
  { value: 'it_IT', labelKey: 'ai:voice.language.it', defaultVoice: 'it_IT-serena-medium' },
];

// Compatibilité avec les consommateurs historiques de label : résolution à la lecture,
// jamais au chargement de la table ni dans une préférence persistée.
for (const option of PIPER_LANGUAGE_OPTIONS) {
  Object.defineProperty(option, 'label', { get: () => translateAi(option.labelKey) });
}

export function piperDefaultVoiceForLanguage(voices, language) {
  const catalogDefault = voices.find((voice) => voice.language === language && voice.isDefault);
  if (catalogDefault) return catalogDefault.id;
  const configuredDefault = PIPER_LANGUAGE_OPTIONS.find((option) => option.value === language)?.defaultVoice;
  return configuredDefault || PIPER_DEFAULT_VOICE;
}

export function piperLanguageForVoice(voices, voiceId, fallback = PIPER_DEFAULT_LANGUAGE) {
  return voices.find((voice) => voice.id === voiceId)?.language || fallback;
}

const DEFAULT_XTTS_SETTINGS = {
  // Moteur TTS actif. Piper est le défaut zéro-config ; XTTS reste
  // opt-in pour les avancés (clonage de voix, qualité max).
  backend: 'piper',
  enabled: false,
  serverUrl: 'http://127.0.0.1:8020',
  xttsDir: '',
  autoStart: true,
  forceCpu: false,
  language: 'fr',
  favoriteVoices: [],
  // Réglages Piper.
  piperSpeed: 1.0,
};

function defaultPiperLanguage() {
  if (i18n.language === 'en') return 'en_US';
  if (i18n.language === 'it') return 'it_IT';
  return PIPER_DEFAULT_LANGUAGE;
}

function migratePiperVoice(voice) {
  return voice === 'fr_FR-gilles-low' ? PIPER_DEFAULT_VOICE : voice;
}

export function resolvePiperSelection(settings, voices = []) {
  const saved = migratePiperVoice(settings?.piperVoice || readSetting(KEYS.PIPER_LAST_VOICE));
  const selected = voices.find(voice => voice.id === saved);
  const piperLanguage = saved
    ? selected?.language || PIPER_LANGUAGE_OPTIONS.find(({ value }) => String(saved).startsWith(value + '-'))?.value
      || settings?.piperLanguage || PIPER_DEFAULT_LANGUAGE
    : defaultPiperLanguage();
  const replaced = Boolean(saved && voices.length && !selected);
  const piperVoice = saved && !replaced ? saved : piperDefaultVoiceForLanguage(voices, piperLanguage);
  return { piperLanguage, piperVoice, replaced };
}

function withoutLegacyPiperSettings(settings) {
  const portable = { ...(settings ?? {}) };
  delete portable.piperSentenceSilence;
  if (!portable.piperVoice) {
    delete portable.piperLanguage;
    delete portable.piperVoice;
  } else if (migratePiperVoice(portable.piperVoice) !== portable.piperVoice) {
    portable.piperLanguage = PIPER_DEFAULT_LANGUAGE;
    portable.piperVoice = PIPER_DEFAULT_VOICE;
  }
  return portable;
}

export function loadXttsSettings() {
  try {
    const raw = readSetting(KEYS.XTTS_SETTINGS);
    const parsed = {
      ...DEFAULT_XTTS_SETTINGS,
      // Initial value only: read the current voice and language through resolvePiperSelection.
      piperLanguage: defaultPiperLanguage(),
      ...withoutLegacyPiperSettings(raw ? JSON.parse(raw) : {}),
    };
    if (!Array.isArray(parsed.favoriteVoices)) parsed.favoriteVoices = [];
    return parsed;
  } catch {
    return { ...DEFAULT_XTTS_SETTINGS, piperLanguage: defaultPiperLanguage() };
  }
}

export function saveXttsSettings(settings) {
  writeSetting(KEYS.XTTS_SETTINGS, JSON.stringify({
    ...DEFAULT_XTTS_SETTINGS,
    ...withoutLegacyPiperSettings(settings),
  }));
}

// Le bouton TTS est disponible quand Piper est actif (zéro-config, toujours
// dispo) ou quand XTTS a été explicitement activé. Centralise la condition
// d'affichage du bouton « Générer une voix ».
export function isTtsAvailable(settings) {
  if (!settings) return false;
  return settings.backend === 'piper' || settings.enabled === true;
}

// La voix d'une génération groupée d'audios titres, sans fenêtre à ouvrir :
// Piper a toujours une voix par défaut ; XTTS reprend la dernière voix choisie,
// ou la première favorite. Vide si l'auteur n'en a encore choisi aucune.
// Partagée par la sélection multiple des deux éditeurs.
export function batchTitleVoice(settings) {
  if ((settings?.backend || 'piper') === 'piper') {
    return resolvePiperSelection(settings).piperVoice;
  }
  const favoriteVoices = Array.isArray(settings?.favoriteVoices) ? settings.favoriteVoices : [];
  return (
    readSetting(KEYS.XTTS_LAST_VOICE)
    || readSetting(KEYS.XTTS_LAST_SPEAKER)
    || favoriteVoices[0]
    || ''
  );
}

export function titleVoiceText(title) {
  const text = String(title ?? '');
  const cleaned = text.replace(/(?![©™®])[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}]|[\uFE0F\u20E3\u200D\u{E0020}-\u{E007F}]/gu, ' ');
  return cleaned === text ? text : cleaned.replace(/\s+/g, ' ').trim() || text;
}
