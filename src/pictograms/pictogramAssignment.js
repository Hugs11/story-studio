// Affectation d'un pictogramme à un champ image, commune aux éditeurs.
//
// La cible est capturée à l'ouverture de la bibliothèque : type, identifiant et champ
// explicites, image observée, `workId` et époque du travail. La destination n'est jamais
// relue dans la sélection. Après l'écriture (ou la réutilisation) du PNG, le projet
// vivant est recontrôlé juste avant la mutation, sans attente entre ce contrôle et
// l'écriture du champ : même travail, même époque, même emplacement des médias, cible
// présente et modifiable, valeur inchangée. Sinon rien n'est écrit dans le projet, la
// nouvelle valeur est préservée, et la copie créée par cette opération, si personne ne
// l'utilise, est retirée.
import { findEntryById } from '../store/projectModel/index.js';
import { pathKey } from '../utils/fileUtils.js';

export const PICTOGRAM_ASSIGNMENT = Object.freeze({
  ASSIGNED: 'assigned',
  UNCHANGED: 'unchanged',
  CONFLICT: 'conflict',
  STALE: 'stale',
  FAILED: 'failed',
  // Lot seulement : la cible a disparu ou n'est plus admissible (une fiche rend `conflict`).
  MISSING: 'missing',
});

// Champs illustrables par cette voie, par nature de cible. La racine (`entryId: 'root'`)
// porte l'image de présentation ; la réaction au bouton Accueil d'une histoire est une
// étape visée par son identifiant (`scope: 'storyHomeStep'`, `stepId`). Un Écran de l'éditeur
// graphe (`scope: 'advancedStage'`, `stageId`) ne reçoit que son `image`, dont la valeur
// vivante vient de l'hôte.
const TARGET_FIELDS = Object.freeze({
  root: Object.freeze(['rootImage']),
  menu: Object.freeze(['image']),
  story: Object.freeze(['itemImage']),
});
const HOME_STEP_SCOPE = 'storyHomeStep';
const ADVANCED_STAGE_SCOPE = 'advancedStage';

export function isPictogramTargetSupported(target) {
  if (!target?.entryId) return false;
  if (target.scope === HOME_STEP_SCOPE) return target.nodeType === 'story' && target.field === 'image' && !!target.stepId;
  if (target.scope === ADVANCED_STAGE_SCOPE) return target.field === 'image' && !!target.stageId;
  if (target.scope) return false;
  if ((target.nodeType === 'root') !== (target.entryId === 'root')) return false;
  return (TARGET_FIELDS[target.nodeType] ?? []).includes(target.field);
}

function storageScope(mediaStorage) {
  return {
    root: String(mediaStorage?.root ?? ''),
    ephemeral: !!mediaStorage?.ephemeral,
    workId: mediaStorage?.storage?.workId ?? null,
  };
}

function sameScope(a, b) {
  return a.root === b.root && a.ephemeral === b.ephemeral && a.workId === b.workId;
}

// Valeur vivante du champ visé (`{ value }`), ou `null` si la cible a disparu ou
// n'accepte plus ce champ (Dossier passé en « Écran transparent », réaction retirée
// ou recréée sous un autre identifiant, Écran supprimé ou graphe remplacé).
function liveField(project, target, host) {
  if (!project) return null;
  // Écran : son nom d'auteur (`stageName`, capturé à l'ouverture) doit aussi être celui que la fenêtre a montré.
  if (target.scope === ADVANCED_STAGE_SCOPE) {
    const live = host?.readAdvancedStageImage?.(target.stageId) ?? null;
    return live && sameStageName(live.name, target) ? { value: live.value ?? null } : null;
  }
  if (target.nodeType === 'root') return { value: project[target.field] ?? null };
  return liveEntryField(findEntryById(project, target.entryId), target);
}

// Même lecture pour une entrée déjà trouvée dans le projet vivant (lot).
export function liveEntryField(entry, target) {
  if (!entry || entry.type !== target.nodeType) return null;
  if (target.scope === HOME_STEP_SCOPE) {
    const step = entry.afterPlaybackHomeStep;
    return step && step.id === target.stepId ? { value: step[target.field] ?? null } : null;
  }
  if (target.nodeType === 'menu' && entry.autoBlackImage) return null;
  return { value: entry[target.field] ?? null };
}

function sameStageName(name, target) {
  return target.stageName === undefined || String(name ?? '') === target.stageName;
}

export function samePictogramValue(a, b) {
  return pathKey(a ?? '') === pathKey(b ?? '');
}

/** Travail ouvert au moment du choix : époque et emplacement des médias. */
export function capturePictogramWork({ workEpoch, mediaStorage }) {
  return Object.freeze({ workEpoch, scope: Object.freeze(storageScope(mediaStorage)) });
}

/** Le travail capturé est-il toujours celui de l'application ? */
export function isPictogramWorkLive(capture, host) {
  return host.readWorkEpoch() === capture.workEpoch
    && sameScope(storageScope(host.readMediaStorage()), capture.scope)
    && (host.readProject()?.storage?.workId ?? null) === capture.scope.workId;
}

/** Le projet vivant désigne-t-il ce fichier ? */
export function isPictogramPathReferenced(host, path) {
  return host.readMediaPaths().some((known) => samePictogramValue(known, path));
}

export function capturePictogramTarget({ target, observed, workEpoch, mediaStorage }) {
  return Object.freeze({
    target: Object.freeze({ ...target }),
    observed: observed ?? null,
    ...capturePictogramWork({ workEpoch, mediaStorage }),
  });
}

/**
 * `host` : `readWorkEpoch()`, `readProject()`, `readMediaStorage()` (contexte des médias
 * vivant), `readMediaPaths()` (chemins connus du projet, pour réutiliser son PNG),
 * `assign(target, path)` (voie média existante : mute pendant l'appel pour une image, rend
 * éventuellement une promesse ; `false` ou un rejet veulent dire « non affecté »).
 * `readAdvancedStageImage(stageId)` (projet graphe seulement) : `{ value }` (chemin de l'image
 * de l'Écran, ou `null`), ou `null` si l'Écran n'existe plus. Le geste du graphe part ensuite
 * de façon asynchrone : l'hôte refait ce contrôle au moment de l'envoi (`assign`).
 * `files` : voie commune des fichiers (`createProjectPictogramFiles`).
 * `onAssigned(key)` : appelé seulement si le champ a réellement reçu le dessin (récents) ;
 * jamais pour un refus, un échec, ni un dessin déjà en place.
 */
export async function assignPictogram({ capture, key, host, files, onAssigned = null }) {
  const isLive = () => isPictogramWorkLive(capture, host);
  if (!isLive()) return { status: PICTOGRAM_ASSIGNMENT.STALE };
  if (!isPictogramTargetSupported(capture.target)) return { status: PICTOGRAM_ASSIGNMENT.CONFLICT };
  let handle;
  try {
    handle = await files.ensure({ key, mediaStorage: host.readMediaStorage(), knownPaths: host.readMediaPaths() });
  } catch (error) {
    return { status: PICTOGRAM_ASSIGNMENT.FAILED, error };
  }
  const isReferenced = (path) => isPictogramPathReferenced(host, path);
  // Contrôle et mutation dans le même tour : aucune attente ne les sépare. `host.assign`
  // mute pendant l'appel ; sa promesse, attendue ensuite, dit seulement si cela a abouti.
  let status;
  let failure = null;
  let pending = null;
  let called = false;
  if (!isLive()) status = PICTOGRAM_ASSIGNMENT.STALE;
  else {
    const field = liveField(host.readProject(), capture.target, host);
    const current = field?.value ?? null;
    if (!field || !samePictogramValue(current, capture.observed)) status = PICTOGRAM_ASSIGNMENT.CONFLICT;
    else if (samePictogramValue(current, handle.path)) status = PICTOGRAM_ASSIGNMENT.UNCHANGED;
    else {
      called = true;
      try { pending = host.assign(capture.target, handle.path, { observed: capture.observed }); } catch (error) { failure = error; }
    }
  }
  if (called) {
    try {
      if (failure) throw failure;
      status = (await pending) === false ? PICTOGRAM_ASSIGNMENT.CONFLICT : PICTOGRAM_ASSIGNMENT.ASSIGNED;
    } catch (error) {
      status = PICTOGRAM_ASSIGNMENT.FAILED;
      failure = error;
    }
  }
  const assigned = status === PICTOGRAM_ASSIGNMENT.ASSIGNED || status === PICTOGRAM_ASSIGNMENT.UNCHANGED;
  await handle.settle({ assigned, isReferenced });
  if (status === PICTOGRAM_ASSIGNMENT.ASSIGNED) onAssigned?.(key);
  return {
    status, path: assigned ? handle.path : null, created: handle.created, ...(failure ? { error: failure } : {}),
  };
}

export const PICTOGRAM_DRAFT = Object.freeze({
  PREPARED: 'prepared',
  UNCHANGED: 'unchanged',
  STALE: 'stale',
  FAILED: 'failed',
});

/**
 * Brouillon d'une fenêtre parente (couverture du pack) : le PNG est trouvé ou créé
 * dans le projet par la même voie, mais aucun champ du projet n'est écrit ici ; la fenêtre
 * parente pose `path` dans son brouillon et valide elle-même. Une fois remis au brouillon,
 * le fichier n'est jamais retiré, quelle que soit l'issue : il peut être retouché (et servir
 * de source à la retouche) ou copié avant la validation. Un PNG orphelin après abandon est
 * accepté.
 *
 * `capture.observed` est l'image que montre le champ du brouillon : la reprendre ne
 * change rien (`UNCHANGED`).
 */
export async function preparePictogramDraft({ capture, key, host, files }) {
  const isLive = () => isPictogramWorkLive(capture, host);
  if (!isLive()) return { status: PICTOGRAM_DRAFT.STALE };
  let handle;
  try {
    handle = await files.ensure({ key, mediaStorage: host.readMediaStorage(), knownPaths: host.readMediaPaths() });
  } catch (error) {
    return { status: PICTOGRAM_DRAFT.FAILED, error };
  }
  if (!isLive()) {
    // Projet changé pendant l'écriture : rien n'a été remis au brouillon.
    const isReferenced = (path) => isPictogramPathReferenced(host, path);
    await handle.settle({ assigned: false, isReferenced });
    return { status: PICTOGRAM_DRAFT.STALE };
  }
  await handle.settle({ assigned: true });
  if (samePictogramValue(capture.observed, handle.path)) return { status: PICTOGRAM_DRAFT.UNCHANGED, path: handle.path };
  return { status: PICTOGRAM_DRAFT.PREPARED, path: handle.path, created: handle.created, key };
}
