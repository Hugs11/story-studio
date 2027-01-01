import { isSameMediaPath, makeId, normalizeBaseProject, normalizeEntry, primarySimpleStory, remapEntryIds } from './schema.js';
import { extractEntry, findEntryById } from './index.js';
import { getProjectMenuDepthDiagnostic } from './menuDepth.js';

function replaceEntryTree(entries, entryId, replacer) {
  return entries.map((entry) => {
    if (entry.id === entryId) return replacer(entry);
    if (entry.type !== 'menu') return entry;
    return {
      ...entry,
      children: replaceEntryTree(entry.children ?? [], entryId, replacer),
    };
  });
}

function removeEntryTree(entries, entryId) {
  return entries
    .filter((entry) => entry.id !== entryId)
    .map((entry) => entry.type === 'menu'
      ? { ...entry, children: removeEntryTree(entry.children ?? [], entryId) }
      : entry);
}

function removeEntriesTree(entries, entryIds) {
  return entries
    .filter((entry) => !entryIds.has(entry.id))
    .map((entry) => entry.type === 'menu'
      ? { ...entry, children: removeEntriesTree(entry.children ?? [], entryIds) }
      : entry);
}

function clearNativeGraphMedia(graph, path) {
  const stages = graph?.document?.stageNodes;
  if (!Array.isArray(stages)) return graph;
  let changed = false;
  const nextStages = stages.map((stage) => {
    let nextStage = stage;
    if (isSameMediaPath(stage?.audio, path)) {
      nextStage = { ...nextStage, audio: null };
      changed = true;
    }
    if (isSameMediaPath(stage?.image, path)) {
      nextStage = { ...nextStage, image: null };
      changed = true;
    }
    return nextStage;
  });
  if (!changed) return graph;
  return {
    ...graph,
    document: {
      ...graph.document,
      stageNodes: nextStages,
    },
  };
}

function clearEntryMediaReferences(entry, path) {
  if (!entry || typeof entry !== 'object') return entry;
  let next = { ...entry };

  function clearField(field) {
    if (!isSameMediaPath(next[field], path)) return;
    next = { ...next, [field]: null };
  }

  if (next.type === 'menu') {
    clearField('audio');
    clearField('image');
    next.nativeGraph = clearNativeGraphMedia(next.nativeGraph, path);
    next.children = (next.children ?? []).map((child) => clearEntryMediaReferences(child, path));
    return next;
  }

  if (next.type === 'story') {
    clearField('audio');
    clearField('itemAudio');
    clearField('itemImage');
    clearField('afterPlaybackPromptAudio');
    if (Array.isArray(next.afterPlaybackSequence)) {
      next.afterPlaybackSequence = next.afterPlaybackSequence.map((step) => ({
        ...step,
        audio: isSameMediaPath(step?.audio, path) ? null : step.audio,
        image: isSameMediaPath(step?.image, path) ? null : step.image,
      }));
    }
    if (next.afterPlaybackHomeStep) {
      next.afterPlaybackHomeStep = {
        ...next.afterPlaybackHomeStep,
        audio: isSameMediaPath(next.afterPlaybackHomeStep.audio, path) ? null : next.afterPlaybackHomeStep.audio,
        image: isSameMediaPath(next.afterPlaybackHomeStep.image, path) ? null : next.afterPlaybackHomeStep.image,
      };
    }
    return next;
  }

  if (next.type === 'zip') {
    clearField('zipPath');
    clearField('coverImage');
    clearField('coverAudio');
  }
  return next;
}

function appendEntryToTree(entries, containerId, nextEntry) {
  if (containerId == null) return [...entries, normalizeEntry(nextEntry)];
  return entries.map((entry) => {
    if (entry.type !== 'menu') return entry;
    if (entry.id === containerId) {
      return { ...entry, children: [...(entry.children ?? []), normalizeEntry(nextEntry)] };
    }
    return { ...entry, children: appendEntryToTree(entry.children ?? [], containerId, nextEntry) };
  });
}

function replaceContainerChildren(entries, containerId, visibleEntries) {
  if (containerId == null) {
    return visibleEntries.map(normalizeEntry);
  }

  return entries.map((entry) => {
    if (entry.type !== 'menu') return entry;
    if (entry.id === containerId) {
      return {
        ...entry,
        children: visibleEntries.map(normalizeEntry),
      };
    }
    return {
      ...entry,
      children: replaceContainerChildren(entry.children ?? [], containerId, visibleEntries),
    };
  });
}

export function updateProjectRootEntries(project, nextRootEntries) {
  const candidate = { ...project, rootEntries: nextRootEntries };
  // Dernier garde-fou commun à toutes les opérations d'arbre : les wrappers UI
  // fournissent le diagnostic, mais cette frontière garantit l'atomicité même
  // pour un consommateur futur ou un appel direct.
  if (!getProjectMenuDepthDiagnostic(candidate).allowed) return project;
  return normalizeBaseProject(candidate);
}

export function appendEntry(project, containerId, entry) {
  return updateProjectRootEntries(project, appendEntryToTree(project.rootEntries ?? [], containerId, entry));
}

function insertEntryAfterInTree(entries, anchorId, newEntry) {
  const result = [];
  for (const entry of entries) {
    const updated = entry.type === 'menu' && entry.children
      ? { ...entry, children: insertEntryAfterInTree(entry.children, anchorId, newEntry) }
      : entry;
    result.push(updated);
    if (entry.id === anchorId) result.push(normalizeEntry(newEntry));
  }
  return result;
}

export function insertEntryAfter(project, anchorId, newEntry) {
  return updateProjectRootEntries(project, insertEntryAfterInTree(project.rootEntries ?? [], anchorId, newEntry));
}

function insertEntriesNextToInTree(entries, anchorId, newEntries, position) {
  const result = [];
  for (const entry of entries) {
    if (entry.id === anchorId && position === 'before') result.push(...newEntries);
    result.push(entry.type === 'menu' && entry.children
      ? { ...entry, children: insertEntriesNextToInTree(entry.children, anchorId, newEntries, position) }
      : entry);
    if (entry.id === anchorId && position !== 'before') result.push(...newEntries);
  }
  return result;
}

// Une histoire créée à la racine depuis un son porte un retour « racine ». Rangée
// dans un dossier, elle finirait sur la première entrée du pack : elle prend
// alors la fin commune du dossier, comme si elle y avait été créée.
export function followNewFolder(project, entryIds, nextRootEntries) {
  const left = new Set((project.rootEntries ?? [])
    .filter((entry) => entryIds.includes(entry.id) && entry.type === 'story' && entry.returnAfterPlay === 'root')
    .map((entry) => entry.id));
  for (const entry of nextRootEntries) left.delete(entry.id);
  let rootEntries = nextRootEntries;
  for (const id of left) {
    rootEntries = replaceEntryTree(rootEntries, id, (entry) => normalizeEntry({ ...entry, returnAfterPlay: null }));
  }
  return updateProjectRootEntries(project, rootEntries);
}

// Déplace des entrées juste avant ou après une ancre, dans l'ordre donné. Les
// entrées sont retirées avant l'insertion : l'ancre garde sa place relative,
// que les entrées viennent d'au-dessus d'elle, d'en dessous ou d'un autre
// dossier. Une ancre déplacée elle-même ou introuvable ne déplace rien.
export function moveEntriesNextTo(project, entryIds, anchorId, position) {
  const ids = [...new Set(entryIds)];
  if (ids.includes(anchorId)) return project;
  const rootEntries = project.rootEntries ?? [];
  const movedEntries = ids.map((id) => extractEntry(rootEntries, id)).filter(Boolean);
  if (movedEntries.length === 0) return project;
  const withoutEntries = removeEntriesTree(rootEntries, new Set(ids));
  if (!extractEntry(withoutEntries, anchorId)) return project;
  const moved = insertEntriesNextToInTree(
    withoutEntries,
    anchorId,
    movedEntries.map(normalizeEntry),
    position,
  );
  return followNewFolder(project, ids, moved);
}

export function moveEntryNextTo(project, entryId, anchorId, position) {
  return moveEntriesNextTo(project, [entryId], anchorId, position);
}

function appendEntriesToContainer(rootEntries, containerId, newEntries) {
  if (containerId == null) return [...rootEntries, ...newEntries];
  return rootEntries.map((entry) => {
    if (entry.type !== 'menu') return entry;
    if (entry.id === containerId) return { ...entry, children: [...(entry.children ?? []), ...newEntries] };
    return { ...entry, children: appendEntriesToContainer(entry.children ?? [], containerId, newEntries) };
  });
}

export function appendEntries(project, containerId, entries, anchor = null) {
  const normalized = entries.map(normalizeEntry);
  if (anchor) {
    return updateProjectRootEntries(project, insertEntriesNextToInTree(
      project.rootEntries, anchor.id, normalized, anchor.position,
    ));
  }
  return updateProjectRootEntries(project, appendEntriesToContainer(project.rootEntries ?? [], containerId, normalized));
}

export function cutPasteEntries(project, sourceIds, targetMenuId) {
  const entries = sourceIds.map((id) => findEntryById(project, id)).filter(Boolean);
  const sourceIdSet = new Set(sourceIds);
  const withoutEntries = removeEntriesTree(project.rootEntries ?? [], sourceIdSet);
  const movedEntries = appendEntriesToContainer(withoutEntries, targetMenuId, entries);
  // Retrait et insertion forment une seule transaction : si la profondeur
  // finale est refusée, updateProjectRootEntries rend le projet original.
  return followNewFolder(project, sourceIds, movedEntries);
}

export function updateEntry(project, entryId, fields) {
  const nextRootEntries = replaceEntryTree(project.rootEntries ?? [], entryId, (entry) =>
    normalizeEntry({ ...entry, ...fields }));
  return updateProjectRootEntries(project, nextRootEntries);
}

// Le Menu racine dans un geste groupé : ses médias sont portés par le projet, pas par une entrée.
export function projectRootNode(project) {
  return { ...project, id: 'root', type: 'root' };
}

// Plusieurs entrées en un passage, avec refus : `getFields(entry)` rend les champs à écrire, ou
// rien pour laisser l'entrée intacte. `root` désigne le Menu racine (`projectRootNode`). Rend le
// même projet si aucune n'est retenue.
export function updateValidEntries(project, entryIds, getFields) {
  const wanted = new Set(entryIds);
  const updatedIds = [];
  function visit(entries) {
    let changed = false;
    const next = entries.map((entry) => {
      let current = entry;
      const fields = wanted.has(entry.id) ? getFields(entry) : null;
      if (fields) {
        current = normalizeEntry({ ...entry, ...fields });
        updatedIds.push(entry.id);
      }
      if (entry.type === 'menu' && entry.children?.length) {
        const children = visit(entry.children);
        if (children !== entry.children) current = { ...current, children };
      }
      if (current !== entry) changed = true;
      return current;
    });
    return changed ? next : entries;
  }
  const rootFields = wanted.has('root') ? getFields(projectRootNode(project)) : null;
  if (rootFields) updatedIds.push('root');
  const rootEntries = visit(project.rootEntries ?? []);
  const base = rootFields ? { ...project, ...rootFields } : project;
  const next = updatedIds.length ? updateProjectRootEntries(base, rootEntries) : base;
  // Arbre refusé : rien n'est retenu, Menu racine compris.
  return next === base ? { project, updatedIds: [] } : { project: next, updatedIds };
}

// Une coupe de champ ne retire que son emploi, même si le fichier est partagé.
export function clearMediaField(project, source, path) {
  if (!source || !path) return project;
  const { kind, field, entryId, stepId } = source;
  const entry = kind === 'rootStory'
    ? project.rootEntries?.find((item) => item.type === 'story')
    : findEntryById(project, entryId);
  const owner = kind === 'root' ? project
    : kind === 'storySequence' ? entry?.afterPlaybackSequence?.find((step) => step.id === stepId)
    : kind === 'storyHomeStep' ? entry?.afterPlaybackHomeStep
    : entry;
  if (!isSameMediaPath(owner?.[field], path)) return project;
  if (kind === 'root') return { ...project, [field]: null };
  if (kind === 'storySequence') {
    return updateEntry(project, entry.id, {
      afterPlaybackSequence: entry.afterPlaybackSequence.map((step) => step.id === stepId ? { ...step, [field]: null } : step),
    });
  }
  if (kind === 'storyHomeStep') {
    return updateEntry(project, entry.id, { afterPlaybackHomeStep: { ...owner, [field]: null } });
  }
  return updateEntry(project, entry.id, { [field]: null });
}

export function clearMediaReferences(project, path) {
  if (!path) return project;
  let next = { ...project };
  for (const field of ['rootAudio', 'rootImage', 'thumbnailImage', 'nightModeAudio']) {
    if (isSameMediaPath(next[field], path)) {
      next[field] = null;
    }
  }
  next.nativeGraph = clearNativeGraphMedia(next.nativeGraph, path);
  next.rootEntries = (next.rootEntries ?? []).map((entry) => clearEntryMediaReferences(entry, path));
  return normalizeBaseProject(next);
}

export function editorSelectionId(project, id) {
  return id && primarySimpleStory(project)?.id === id ? 'root' : id;
}

export function editorSelectionIds(project, ids) {
  if (project?.projectType !== 'simple') return ids;
  for (const id of ids) {
    const target = editorSelectionId(project, id);
    if (target !== id) return new Set([target]);
  }
  return ids;
}

export function canDeleteEntry(project, entryId) {
  if (!entryId || entryId === 'root') return false;
  return primarySimpleStory(project)?.id !== entryId;
}

export function removeEntries(project, entryIds) {
  const ids = new Set([...entryIds].filter(id => canDeleteEntry(project, id)));
  if (ids.size === 0) return project;
  return updateProjectRootEntries(project, removeEntriesTree(project.rootEntries ?? [], ids));
}

// Un pack extrait garde les identifiants de sa source : extrait deux fois dans
// le même parent, il en ferait des doublons, et une modification par
// identifiant toucherait les deux copies. Les identifiants déjà pris par le
// parent sont donc réattribués, et les cibles internes du pack les suivent. Le
// parent n'est pas touché ; l'entrée remplacée libère le sien.
function withoutIdCollisions(project, replacedId, entries) {
  const taken = new Set();
  const collectTaken = (list) => {
    for (const entry of list ?? []) {
      if (entry.id !== replacedId) taken.add(entry.id);
      collectTaken(entry.children);
    }
  };
  collectTaken(project.rootEntries);
  const idMap = new Map();
  const collectCollisions = (list) => {
    for (const entry of list ?? []) {
      if (taken.has(entry.id) && !idMap.has(entry.id)) idMap.set(entry.id, makeId());
      collectCollisions(entry.children);
    }
  };
  collectCollisions(entries);
  if (idMap.size === 0) return entries;
  return entries.map((entry) => remapEntryIds(entry, idMap));
}

export function replaceEntryWithEntries(project, containerId, entryId, replacementEntries) {
  const normalized = withoutIdCollisions(project, entryId, replacementEntries.map(normalizeEntry));
  if (containerId == null) {
    const nextEntries = [];
    for (const entry of project.rootEntries ?? []) {
      if (entry.id === entryId) nextEntries.push(...normalized);
      else nextEntries.push(entry);
    }
    return updateProjectRootEntries(project, nextEntries);
  }

  const nextEntries = replaceEntryTree(project.rootEntries ?? [], containerId, (menu) => {
    if (menu.type !== 'menu') return menu;
    const children = [];
    for (const child of menu.children ?? []) {
      if (child.id === entryId) children.push(...normalized);
      else children.push(child);
    }
    return { ...menu, children };
  });
  return updateProjectRootEntries(project, nextEntries);
}

export function reorderRootVisibleEntries(project, newItems) {
  return updateProjectRootEntries(project, replaceContainerChildren(project.rootEntries ?? [], null, newItems));
}

export function reorderTopLevelMenus(project, newMenus) {
  const rootItems = (project.rootEntries ?? []).filter((entry) => entry.type !== 'menu');
  return updateProjectRootEntries(project, [...rootItems, ...newMenus.map(normalizeEntry)]);
}

export function reorderMenuVisibleChildren(project, menuId, newItems) {
  return updateProjectRootEntries(project, replaceContainerChildren(project.rootEntries ?? [], menuId, newItems));
}

export function moveEntryToContainer(project, entryId, toContainerId) {
  const movedEntry = extractEntry(project.rootEntries ?? [], entryId);
  if (!movedEntry) return project;
  const withoutEntry = removeEntryTree(project.rootEntries ?? [], entryId);
  const moved = appendEntryToTree(withoutEntry, toContainerId, movedEntry);
  return followNewFolder(project, [entryId], moved);
}

export function moveEntriesToContainer(project, entryIds, toContainerId) {
  return entryIds.reduce(
    (current, entryId) => moveEntryToContainer(current, entryId, toContainerId),
    project,
  );
}
