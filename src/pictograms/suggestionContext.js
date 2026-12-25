// Contexte stable fourni au moteur de suggestion pour une cible du projet : son
// titre, les titres de ses voisins dans le même Dossier (ou à la racine), et la langue
// du pack si elle est renseignée. Le même calcul sert la fiche et le lot :
// il ne dépend ni de la sélection, ni des cases, ni des filtres. Un nom vide ou un nom
// donné automatiquement par l'application n'alimente jamais le moteur.
import { findEntryById, findEntryPath } from '../store/projectModel/index.js';
import { isAutomaticMenuName, suggestedPackTitle } from '../store/packMetadataModel.js';
import { isDefaultNodeName } from '../store/advancedAuthoring/defaultNodeNames.js';
import frTree from '../locales/fr/tree.json' with { type: 'json' };
import enTree from '../locales/en/tree.json' with { type: 'json' };
import itTree from '../locales/it/tree.json' with { type: 'json' };
import frHome from '../locales/fr/home.json' with { type: 'json' };
import enHome from '../locales/en/home.json' with { type: 'json' };
import itHome from '../locales/it/home.json' with { type: 'json' };

// Nom donné par l'export d'origine à un Écran sans titre : jamais un nom d'auteur.
const IMPORTED_PLACEHOLDER_NAME = 'Stage title';

const TITLED_TYPES = new Set(['story', 'menu']);
const EMPTY_CONTEXT = Object.freeze({ title: '', neighbours: [], packLanguage: '' });

// Titre d'auteur d'une entrée : « Nouveau dossier » et ses traductions n'en sont pas.
function authorName(entry) {
  const name = String(entry?.name ?? '');
  return entry?.type === 'menu' && isAutomaticMenuName(name) ? '' : name;
}

// Nom donné à la création d'une réaction au bouton Accueil, dans chaque langue publique :
// une donnée de l'application, pas un titre d'auteur.
const AUTOMATIC_HOME_STEP_NAMES = new Set(
  [frTree, enTree, itTree].map((tree) => String(tree['story.home.creationName'] ?? '').trim()).filter(Boolean),
);

// Noms donnés par l'application à un projet ou à une histoire créés (mode simplifié).
const AUTOMATIC_PROJECT_NAMES = new Set(
  [frHome, enHome, itHome].flatMap((home) => ['project.creation.title', 'project.creation.packName', 'project.creation.storyName']
    .map((key) => String(home[key] ?? '').trim())).filter(Boolean),
);

function packLanguage(project) {
  return String(project?.packMetadata?.language ?? '');
}

/**
 * Histoire ou Dossier. `neighbourTypes` : natures des voisins retenus (par défaut,
 * Histoires et Dossiers ; un Dossier ne regarde que les Dossiers frères).
 */
export function pictogramSuggestionContext(project, entryId, { neighbourTypes = TITLED_TYPES } = {}) {
  const path = project ? findEntryPath(project, entryId) : null;
  const entry = path?.[path.length - 1] ?? null;
  if (!entry) return EMPTY_CONTEXT;
  const parent = path.length > 1 ? path[path.length - 2] : null;
  const siblings = parent ? parent.children ?? [] : project.rootEntries ?? [];
  const types = neighbourTypes instanceof Set ? neighbourTypes : new Set(neighbourTypes);
  return {
    title: authorName(entry),
    neighbours: siblings
      .filter((sibling) => sibling && sibling.id !== entry.id && types.has(sibling.type))
      .map(authorName)
      .filter((name) => name.trim()),
    packLanguage: packLanguage(project),
  };
}

// Fiche et lot donnent la même proposition : un Dossier ne regarde que les Dossiers frères.
const MENU_NEIGHBOURS = Object.freeze({ neighbourTypes: Object.freeze(['menu']) });

/** Contexte d'un champ image d'Histoire ou de Dossier (`{ nodeType, entryId }`). */
export function entryPictogramSuggestion(project, { nodeType, entryId }) {
  return pictogramSuggestionContext(project, entryId, nodeType === 'menu' ? MENU_NEIGHBOURS : undefined);
}

// Présentation (racine) : le vrai titre de l'histoire ou du pack, jamais un nom par défaut.
// En mode simplifié, le nom que montre la fiche (`packMetadata.title || projectName`).
export function pictogramRootSuggestionContext(project) {
  if (!project) return EMPTY_CONTEXT;
  return { title: rootSuggestionTitle(project), neighbours: [], packLanguage: packLanguage(project) };
}

export function rootSuggestionTitle(project) {
  if (project?.projectType !== 'simple') return String(suggestedPackTitle(project) ?? '');
  const name = String(project.packMetadata?.title || project.projectName || '');
  return isAutomaticMenuName(name) || AUTOMATIC_PROJECT_NAMES.has(name.trim()) ? '' : name;
}

// Réaction au bouton Accueil : son propre nom s'il vient de l'auteur ; sinon, choix manuel.
export function pictogramHomeStepSuggestionContext(project, entryId, stepId) {
  const entry = project ? findEntryById(project, entryId) : null;
  const step = entry?.afterPlaybackHomeStep;
  if (!step || step.id !== stepId) return EMPTY_CONTEXT;
  const name = String(step.name ?? '');
  if (AUTOMATIC_HOME_STEP_NAMES.has(name.trim())) return { ...EMPTY_CONTEXT, packLanguage: packLanguage(project) };
  return { title: name, neighbours: [], packLanguage: packLanguage(project) };
}

// Écran de l'éditeur graphe : le nom que l'auteur lui a donné (`name.presence === 'value'`),
// jamais un nom automatique (« Écran 3 »), le repli de l'export (« Stage title ») ni l'identifiant.
export function advancedStagePictogramSuggestion(project, stage) {
  const name = stage?.name?.presence === 'value' && typeof stage.name.value === 'string' ? stage.name.value.trim() : '';
  const usable = name && name !== IMPORTED_PLACEHOLDER_NAME && !isDefaultNodeName(name) && name !== stage?.uuid;
  return { title: usable ? name : '', neighbours: [], packLanguage: packLanguage(project) };
}
