// Cibles d'un lot de pictogrammes. Éditeur par menus : le Menu racine, les Histoires et les Dossiers
// explicitement sélectionnés, dans l'ordre du projet (jamais les enfants d'un Dossier). Le reste
// de la sélection est écarté et compté, sans bloquer le lot : archives incluses, Dossiers en
// « Écran transparent », autres natures (message de fin). Éditeur graphe : les Écrans
// sélectionnés, dans l'ordre du document ; les Actions sont écartées et comptées.
import { STAGE_KIND } from '../store/advancedGraphView/graphViewModel.js';
import { visitProjectEntries } from '../store/projectModel/index.js';
import { rootTitle } from '../store/packMetadataModel.js';
import {
  advancedStagePictogramSuggestion, entryPictogramSuggestion, pictogramRootSuggestionContext, rootSuggestionTitle,
} from './suggestionContext.js';

export function pictogramBatchTargets(project, selectedIds) {
  const selected = new Set(selectedIds);
  const targets = [];
  const ignored = { archives: 0, transparent: 0, others: 0 };
  let found = 0;
  if (project) {
    if (selected.has('root')) {
      found += 1;
      targets.push({
        id: 'root',
        target: Object.freeze({ nodeType: 'root', entryId: 'root', field: 'rootImage' }),
        name: rootSuggestionTitle(project).trim() || rootTitle(project),
        observed: project.rootImage ?? null,
      });
    }
    visitProjectEntries(project, (entry) => {
      if (!selected.has(entry.id)) return;
      found += 1;
      if (entry.type === 'zip') ignored.archives += 1;
      else if (entry.type === 'menu' && entry.autoBlackImage) ignored.transparent += 1;
      else if (entry.type === 'menu' || entry.type === 'story') {
        const field = entry.type === 'menu' ? 'image' : 'itemImage';
        targets.push({
          id: entry.id,
          target: Object.freeze({ nodeType: entry.type, entryId: entry.id, field }),
          name: String(entry.name ?? '').trim(),
          observed: entry[field] ?? null,
        });
      } else ignored.others += 1;
    });
  }
  ignored.others += selected.size - found;
  return { targets, ignored };
}

/** Cibles accompagnées du contexte de suggestion de leur fiche, lu sur le projet entier. */
export function withSuggestionContext(project, targets) {
  return targets.map((item) => ({
    ...item,
    suggestion: item.target.nodeType === 'root'
      ? pictogramRootSuggestionContext(project) : entryPictogramSuggestion(project, item.target),
  }));
}

/**
 * Image d'un Écran lue par l'hôte (`readAdvancedStageImage`). Une référence dont le fichier est
 * inconnu reste une image existante, donc protégée : elle est alors désignée par cette référence.
 */
export function advancedStageImageValue(live) {
  return live.value ?? live.unboundRef ?? null;
}

/**
 * Cibles de l'éditeur graphe, suggestion comprise. `entries` : nœuds sélectionnés de l'index.
 * Un Écran sans nom d'auteur garde le repère que montre le graphe, numéroté si plusieurs le
 * partagent ; ce repère ne sert jamais de titre à une suggestion. `unbound` : références d'images
 * dont le fichier est inconnu, à montrer comme introuvables.
 */
export function advancedStageBatchTargets(project, entries, host) {
  const order = new Map(host.readAdvancedStages().map((stage, position) => [stage.uuid, position]));
  const stages = entries.filter((entry) => entry.kind === STAGE_KIND && order.has(entry.node.uuid))
    .sort((a, b) => order.get(a.node.uuid) - order.get(b.node.uuid))
    .map((entry) => ({
      entry,
      label: String(entry.label?.label ?? '').trim(),
      suggestion: advancedStagePictogramSuggestion(project, entry.node),
    }));
  const shared = new Map();
  for (const { label, suggestion } of stages) if (!suggestion.title) shared.set(label, (shared.get(label) ?? 0) + 1);
  const numbers = new Map();
  const unbound = new Set();
  const targets = stages.map(({ entry, label, suggestion }) => {
    let name = label;
    if (!suggestion.title && shared.get(label) > 1) {
      numbers.set(label, (numbers.get(label) ?? 0) + 1);
      name = `${label} · ${numbers.get(label)}`;
    }
    const { uuid } = entry.node;
    const live = host.readAdvancedStageImage(uuid, project);
    if (live.unboundRef) unbound.add(live.unboundRef);
    return {
      id: entry.path,
      target: Object.freeze({ scope: 'advancedStage', entryId: uuid, stageId: uuid, field: 'image', stageName: live.name }),
      name,
      observed: advancedStageImageValue(live),
      suggestion,
    };
  });
  return { targets, unbound, ignored: { actions: entries.length - stages.length } };
}
