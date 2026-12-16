// Le champ « Nom sur la Lunii » de la confirmation d'envoi de l'éditeur.
// Ce module ne lit ni n'écrit aucun projet : il dit ce que le champ montre et ce qu'il accepte.
import { isFallbackProjectName } from './projectSaveName.js';

function nameKey(value) {
  return String(value ?? '').trim().normalize('NFKC').toLowerCase();
}

// Noms provisoires reconnus dans les trois langues, jamais affichés.
// `scripts/luniiSendName.test.mjs` vérifie qu'ils suivent les catalogues de langue.
const DEFAULT_STORY_NAMES = new Set([
  // catalogue:lunii.untitled, media:usage.label.untitledStory, rust GENERATION_AUDIO_UNTITLED_STORY_LABEL
  'histoire sans titre', 'untitled story', 'storia senza titolo',
  // catalogue:card.untitled, common:titleBar.pack.fallback, tree:story.title.fallback
  'sans titre', 'untitled', 'senza titolo',
  // rust LABEL_PROJECT_UNNAMED_PACK
  'pack sans nom', 'untitled audiobook', 'audiolibro senza nome',
  // common:project.unsaved.label
  'projet non enregistré', 'unsaved project', 'progetto non salvato',
  // common:status.story.fallback (repli du simplifié sans nom)
  'mon histoire', 'my story', 'la mia storia',
  // home:project.creation.storyName
  'nouvelle histoire', 'new story', 'nuova storia',
]);

/** Un nom que l'app pose ou affiche faute de nom (projet, pack ou histoire), dans l'une des trois langues. */
export function isDefaultStoryName(value) {
  const key = nameKey(value);
  return key === '' || DEFAULT_STORY_NAMES.has(key) || isFallbackProjectName(key);
}

/** Valeur initiale du champ : le nom actuel, vide s'il n'est qu'un nom par défaut. */
export function initialLuniiName(title) {
  return isDefaultStoryName(title) ? '' : String(title ?? '').trim();
}

/** Le nom retenu, ou `null` (bouton inactif). Même règle que la fiche du pack : titre nettoyé, non vide. */
export function parseLuniiName(value) {
  const name = String(value ?? '').trim();
  return name || null;
}
