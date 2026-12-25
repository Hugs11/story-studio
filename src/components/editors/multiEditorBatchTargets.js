import { getEffectiveEndBehavior, getGeneratedStoryNavigation } from '../../store/generatedNavigation.js';
import { hasGeneratedLocalEndMessage } from '../../store/generatedPlayback.js';
import { projectRootNode } from '../../store/projectModel/operations.js';
import { createEntryMediaUpdate, createRootMediaUpdate } from '../../store/mediaFieldUpdates.js';
import { hasPath, missingTitleMedia } from '../../store/storyTitleStage.js';

export function titleAudioTarget(node, onlyMissing = false) {
  const target = audioDestination(node);
  return onlyMissing ? { ...target, onlyMissing } : target;
}

function audioDestination(node) {
  if (node.type === 'root') return { kind: 'root', field: 'rootAudio' };
  if (node.type === 'end-node') return { kind: 'root', field: 'nightModeAudio' };
  return { kind: node.type, entryId: node.id, field: node.type === 'menu' ? 'audio' : 'itemAudio' };
}

const TITLE_IMAGE_FIELDS = { root: 'rootImage', menu: 'image', story: 'itemImage' };

function hasTitleImage(entry) {
  return hasPath(entry[TITLE_IMAGE_FIELDS[entry.type]]);
}

export function titleImageUpdate(entry, path, onlyMissing) {
  if (!path || (onlyMissing && hasTitleImage(entry))) return {};
  const field = TITLE_IMAGE_FIELDS[entry.type];
  return entry.type === 'root' ? createRootMediaUpdate(entry, field, path) : createEntryMediaUpdate(field, path);
}

export async function chooseTitleBatch(nodes, project, media, dialog, t) {
  const audio = media === 'audio';
  const isFilled = node => {
    if (!audio) return hasTitleImage(node.type === 'root' ? projectRootNode(project) : node);
    const target = titleAudioTarget(node);
    return hasPath((target.kind === 'root' ? project : node)[target.field]);
  };
  // Un titre voulu silencieux n'est ni posé ni manquant : même règle qu'à l'arrivée de la voix.
  const wantsVoice = node => !audio || !['story', 'menu'].includes(node.type) || missingTitleMedia(node).audio;
  const missing = nodes.filter(node => !isFilled(node) && wantsVoice(node));
  const count = nodes.filter(isFilled).length;
  if (!count) return { nodes, onlyMissing: false };

  const stories = nodes.every(node => node.type === 'story');
  const params = { count, total: nodes.length };
  const choice = await dialog?.showChoiceDialog({
    variant: 'title-batch',
    get title() { return audio ? t('tree:multi.titles.audio') : t('tree:multi.image.action'); },
    get message() {
      if (audio) return stories ? t('tree:multi.audio.stories', params) : t('tree:multi.audio.items', params);
      return stories ? t('tree:multi.image.stories', params) : t('tree:multi.image.items', params);
    },
    actions: [
      { value: 'cancel', autoFocus: !missing.length, get label() { return t('common:dialog.cancel.label'); } },
      { value: 'all', kind: 'danger-outline', get label() { return t('tree:multi.redo'); } },
      ...(missing.length ? [{
        value: 'missing', kind: 'primary', autoFocus: true,
        get label() {
          return audio ? t('tree:multi.audio.missing', { count: missing.length })
            : t('tree:multi.image.missing', { count: missing.length });
        },
      }] : []),
    ],
  });
  if (choice === 'missing') return { nodes: missing, onlyMissing: true };
  return choice === 'all' ? { nodes, onlyMissing: false } : null;
}

// Éléments qui portent une image. Le reste de la sélection (archive, message de fin, Dossier en
// « Écran transparent ») est laissé de côté sans retirer l'action aux autres.
export function getTextImageBatchTargets(nodes) {
  return nodes.filter((node) => node?.type === 'root' || node?.type === 'story'
    || (node?.type === 'menu' && !node.autoBlackImage));
}

export function canShowTextImageBatchAction(nodes) {
  return getTextImageBatchTargets(nodes).length > 0;
}

// Histoires d'une sélection que la bascule groupée « Rester / Enchaîner » peut régler : pas
// celles dont la fin personnelle part seule, ni aucune sous Auto-next, qui force l'enchaînement
// (même règle que la fiche individuelle, `AfterPlaySection.jsx`). Liste vide : la bascule
// n'aurait d'effet sur aucune et n'est pas affichée.
export function getStoryEndModeTargetIds(nodes, project) {
  const autoNextActive = !!project?.globalOptions?.autoNext;
  if (autoNextActive) return [];
  return nodes
    .filter((node) => node?.type === 'story' && !hasGeneratedLocalEndMessage(node, autoNextActive))
    .map((node) => node.id);
}

// Ce que la bascule écrit sur chacune de ces histoires.
export function storyEndModeUpdate(autoContinuation) {
  return (entry) => ({
    controlSettings: {
      ...entry.controlSettings,
      autoplay: autoContinuation,
      ok: !autoContinuation,
    },
    ...(autoContinuation ? {} : { returnAfterPlay: null }),
  });
}

// Histoires d'une sélection dont la destination Accueil groupée a un effet : pas celles dont la
// réaction Accueil de fin remplace cette destination (même règle que la fiche individuelle,
// `DuringPlaySection.jsx`, qui montre alors la réaction au lieu du sélecteur).
export function getStoryHomeDestinationTargetIds(nodes, resolveParentMenu, project) {
  return nodes
    .filter((node) => node?.type === 'story' && !getGeneratedStoryNavigation(
      node,
      resolveParentMenu?.(node) ?? null,
      project,
      project?.rootEntries ?? [],
    ).storyHome.isEndHomeStep)
    .map((node) => node.id);
}

// Auto-next prend la main sur la destination après l'histoire : la fiche individuelle masque ce
// réglage (`AfterPlaySection.jsx`, `showReturnDestinationRow`) ; la fiche groupée aussi, pour ne
// pas enregistrer un retour sans effet qui ressurgirait à la coupure d'Auto-next.
export function selectionFollowsAutoNext(nodes, resolveParentMenu, project) {
  return nodes.some((node) => node?.type === 'story' && getEffectiveEndBehavior(
    node,
    resolveParentMenu?.(node) ?? null,
    project,
    project?.rootEntries ?? [],
  ).autoNext.applies);
}
