// Brouillon d'une relecture groupée de pictogrammes : modèle pur, sans React ni accès disque,
// commun aux lots de l'éditeur par menus, du graphe et de la vérification d'un import.
//
// Une ligne porte une cible stable, son nom, l'image observée à l'ouverture, une proposition et
// la source de ce choix (calculé, manuel, aucun), une case avec l'origine de son cochage, et le
// résultat de la dernière application. Tout le reste (doublons, bilan, filtres, pages) est
// calculé sur l'ensemble des lignes : ni un filtre ni une page ne changent ce qui sera appliqué.
// Chaque geste rend un nouveau brouillon.

export const PICTOGRAM_CHOICE = Object.freeze({ COMPUTED: 'computed', MANUAL: 'manual', NONE: 'none' });

// Origine du cochage : la commande de remplacement groupé ne retire que ses propres ajouts.
export const CHECK_ORIGIN = Object.freeze({ DEFAULT: 'default', MANUAL: 'manual', GROUP: 'group' });

export const BATCH_FILTERS = Object.freeze({
  ALL: 'all', DUPLICATES: 'duplicates', NO_PROPOSAL: 'noProposal', ILLUSTRATED: 'illustrated', FAILED: 'failed',
});

// `applied` : image écrite ; `conflict` : image changée entre-temps ; `missing` : cible disparue
// ou devenue inadmissible ; `failed` : écriture impossible, à relancer.
export const BATCH_RESULT = Object.freeze({
  APPLIED: 'applied', CONFLICT: 'conflict', MISSING: 'missing', FAILED: 'failed',
});

export const BATCH_EMPTY_STATE = Object.freeze({ NONE: 'none', PARTIAL: 'partial', ALL: 'all' });

/**
 * `items`, dans l'ordre d'affichage : `{ id, target, name, observed, currentKeys, suggestions }`.
 * `observed` : image du champ (un fichier introuvable compte comme une image existante) ;
 * `currentKeys` : dessins reconnus dans cette image ; `suggestions` : résultat du moteur
 * (`{ candidates, reliableKey }`), dont seules les correspondances fiables font une proposition.
 * `aliases` : `{ clé: clé de référence }` pour les dessins au rendu identique.
 */
export function createBatchDraft(items, { aliases = {} } = {}) {
  const draft = { rows: [], aliases };
  draft.rows = items.map((item) => {
    const alternatives = (item.suggestions?.candidates ?? []).filter((candidate) => candidate.reliable).map((candidate) => candidate.key);
    const proposal = item.suggestions?.reliableKey ?? null;
    const row = {
      id: item.id,
      target: item.target,
      name: item.name ?? '',
      observed: item.observed || null,
      currentKeys: item.currentKeys ?? [],
      alternatives,
      proposal,
      source: proposal ? PICTOGRAM_CHOICE.COMPUTED : PICTOGRAM_CHOICE.NONE,
      checked: false,
      origin: null,
      result: null,
    };
    return !row.observed && canChange(draft, row) ? { ...row, checked: true, origin: CHECK_ORIGIN.DEFAULT } : row;
  });
  return draft;
}

function drawingOf(draft, key) {
  return Object.hasOwn(draft.aliases, key) ? draft.aliases[key] : key;
}

function showsDrawing(draft, row, key) {
  const drawing = drawingOf(draft, key);
  return row.currentKeys.some((current) => drawingOf(draft, current) === drawing);
}

/** Le dessin proposé est déjà l'image de la cible : rien à écrire. */
export function isInPlace(draft, row) {
  return !!row.proposal && !!row.observed && showsDrawing(draft, row, row.proposal);
}

/** La case de cette ligne peut être cochée. */
export function canChange(draft, row) {
  return !!row.proposal && row.result?.status !== BATCH_RESULT.MISSING && !isInPlace(draft, row);
}

/** La ligne sera réellement modifiée à l'application. */
export function isChange(draft, row) {
  return row.checked && canChange(draft, row);
}

function mapRows(draft, update) {
  let changed = false;
  const rows = draft.rows.map((row) => {
    const next = update(row);
    if (next !== row) changed = true;
    return next;
  });
  return changed ? { ...draft, rows } : draft;
}

const check = (row, origin) => ({ ...row, checked: true, origin });
const uncheck = (row) => ({ ...row, checked: false, origin: null });

/** Case d'une ligne. */
export function setRowChecked(draft, id, checked) {
  return mapRows(draft, (row) => {
    if (row.id !== id || row.checked === checked || (checked && !canChange(draft, row))) return row;
    return checked ? check(row, CHECK_ORIGIN.MANUAL) : uncheck(row);
  });
}

/** Case globale : seulement les champs vides avec proposition, sur toutes les pages. */
export function setEmptyRowsChecked(draft, checked) {
  return mapRows(draft, (row) => {
    if (row.observed || row.checked === checked || !canChange(draft, row)) return row;
    return checked ? check(row, CHECK_ORIGIN.DEFAULT) : uncheck(row);
  });
}

/** « Remplacer aussi les N images existantes » : coche les remplacements possibles encore décochés. */
export function addGroupReplacements(draft) {
  return mapRows(draft, (row) => (row.observed && !row.checked && canChange(draft, row) ? check(row, CHECK_ORIGIN.GROUP) : row));
}

/** Retire les seuls remplacements ajoutés par la commande groupée. */
export function removeGroupReplacements(draft) {
  return mapRows(draft, (row) => (row.checked && row.origin === CHECK_ORIGIN.GROUP ? uncheck(row) : row));
}

/** Choix explicite dans la bibliothèque : la ligne est cochée, sauf si ce dessin est déjà en place. */
export function chooseRowPictogram(draft, id, key) {
  return mapRows(draft, (row) => {
    if (row.id !== id || row.result?.status === BATCH_RESULT.MISSING) return row;
    const next = { ...row, proposal: key, source: PICTOGRAM_CHOICE.MANUAL, result: null };
    return canChange(draft, next) ? check(next, CHECK_ORIGIN.MANUAL) : uncheck(next);
  });
}

/**
 * Doublons : lignes qui changent et partagent un dessin. Rend `{ duplicateOf, keptMatchOf }`,
 * deux `Map` identifiant → ligne : l'autre ligne modifiée au même dessin, et, à titre
 * d'information, une image conservée identique. Une image non reconnue reste hors calcul.
 */
export function batchMatches(draft) {
  const changing = new Map();
  const kept = new Map();
  for (const row of draft.rows) {
    if (isChange(draft, row)) {
      const drawing = drawingOf(draft, row.proposal);
      changing.set(drawing, [...(changing.get(drawing) ?? []), row]);
    } else if (row.observed) {
      for (const key of row.currentKeys) {
        const drawing = drawingOf(draft, key);
        if (!kept.has(drawing)) kept.set(drawing, row);
      }
    }
  }
  const duplicateOf = new Map();
  const keptMatchOf = new Map();
  for (const [drawing, rows] of changing) {
    for (const row of rows) {
      if (rows.length > 1) duplicateOf.set(row.id, rows[0] === row ? rows[1] : rows[0]);
      if (kept.has(drawing)) keptMatchOf.set(row.id, kept.get(drawing));
    }
  }
  return { duplicateOf, keptMatchOf };
}

/**
 * « Diversifier les propositions » : sépare les doublons avec les autres suggestions fiables des
 * mêmes titres. Seules bougent les lignes cochées dont la proposition est calculée ; sans
 * alternative libre, le doublon reste. Rend le même brouillon si rien ne peut bouger.
 */
export function diversifyBatch(draft) {
  const shared = new Map();
  const used = new Map();
  const add = (map, drawing, step) => map.set(drawing, (map.get(drawing) ?? 0) + step);
  for (const row of draft.rows) {
    if (isChange(draft, row)) {
      add(shared, drawingOf(draft, row.proposal), 1);
      add(used, drawingOf(draft, row.proposal), 1);
    } else if (row.observed) for (const drawing of new Set(row.currentKeys.map((key) => drawingOf(draft, key)))) add(used, drawing, 1);
  }
  const moved = new Map();
  // De la dernière à la première : à alternatives égales, la première ligne garde son dessin.
  for (const row of [...draft.rows].reverse()) {
    if (!isChange(draft, row) || row.source !== PICTOGRAM_CHOICE.COMPUTED) continue;
    const drawing = drawingOf(draft, row.proposal);
    if ((shared.get(drawing) ?? 0) < 2) continue;
    const alternative = row.alternatives.find((key) => !used.get(drawingOf(draft, key)) && !showsDrawing(draft, row, key));
    if (!alternative) continue;
    for (const map of [shared, used]) {
      add(map, drawing, -1);
      add(map, drawingOf(draft, alternative), 1);
    }
    moved.set(row.id, alternative);
  }
  return mapRows(draft, (row) => (moved.has(row.id) ? { ...row, proposal: moved.get(row.id) } : row));
}

function hasFailure(row) {
  return !!row.result && row.result.status !== BATCH_RESULT.APPLIED;
}

/** Lignes d'un filtre, dans l'ordre du brouillon. */
export function filterBatchRows(draft, filter, matches = batchMatches(draft)) {
  switch (filter) {
    case BATCH_FILTERS.DUPLICATES: return draft.rows.filter((row) => matches.duplicateOf.has(row.id));
    case BATCH_FILTERS.NO_PROPOSAL: return draft.rows.filter((row) => !row.proposal);
    case BATCH_FILTERS.ILLUSTRATED: return draft.rows.filter((row) => !!row.observed);
    case BATCH_FILTERS.FAILED: return draft.rows.filter(hasFailure);
    default: return draft.rows;
  }
}

/** Page demandée, ramenée à la dernière si le filtre a rétréci. */
export function pageOfRows(rows, page, size) {
  const pageCount = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(0, page), pageCount - 1);
  return { page: current, pageCount, rows: rows.slice(current * size, (current + 1) * size) };
}

/** Bilan sur toutes les lignes ; `filter` ne sert qu'au nombre de changements hors filtre. */
export function batchSummary(draft, filter = BATCH_FILTERS.ALL, matches = batchMatches(draft)) {
  const changing = draft.rows.filter((row) => isChange(draft, row));
  const selectable = draft.rows.filter((row) => canChange(draft, row));
  const empty = selectable.filter((row) => !row.observed);
  const emptyChecked = empty.filter((row) => row.checked).length;
  const visible = new Set(filterBatchRows(draft, filter, matches).map((row) => row.id));
  let emptyState = BATCH_EMPTY_STATE.NONE;
  if (emptyChecked > 0) emptyState = emptyChecked === empty.length ? BATCH_EMPTY_STATE.ALL : BATCH_EMPTY_STATE.PARTIAL;
  return {
    total: draft.rows.length,
    changes: changing.length,
    replacements: changing.filter((row) => !!row.observed).length,
    hidden: changing.filter((row) => !visible.has(row.id)).length,
    emptySelectable: empty.length,
    emptyState,
    replacementsLeft: selectable.filter((row) => row.observed && !row.checked).length,
    groupReplacements: changing.filter((row) => row.origin === CHECK_ORIGIN.GROUP).length,
    duplicates: matches.duplicateOf.size,
    withoutProposal: draft.rows.filter((row) => !row.proposal).length,
    illustrated: draft.rows.filter((row) => !!row.observed).length,
    kept: draft.rows.filter((row) => !!row.observed && !isChange(draft, row)).length,
    leftEmpty: draft.rows.filter((row) => !row.observed && !isChange(draft, row)).length,
    failed: draft.rows.filter(hasFailure).length,
  };
}

/** Ce que l'application doit écrire, dans l'ordre des lignes. */
export function batchChanges(draft) {
  return draft.rows.filter((row) => isChange(draft, row))
    .map((row) => ({ id: row.id, target: row.target, observed: row.observed, key: row.proposal }));
}

/**
 * Reporte les résultats d'une application (`Map` identifiant → `{ status, path, value, keys, error }`).
 * Un succès devient l'image en place : la relance ne le refait pas. Une image changée entre-temps
 * devient l'image observée, protégée comme les autres (`value`, et `keys` si elle est reconnue).
 * Une écriture impossible garde sa case : relancer suffit.
 */
export function applyBatchResults(draft, results) {
  return mapRows(draft, (row) => {
    const result = results.get(row.id);
    if (!result) return row;
    const { status } = result;
    if (status === BATCH_RESULT.APPLIED) {
      return { ...uncheck(row), observed: result.path, currentKeys: [row.proposal], result: { status } };
    }
    if (status === BATCH_RESULT.CONFLICT) {
      return { ...uncheck(row), observed: result.value || null, currentKeys: result.keys ?? [], result: { status } };
    }
    if (status === BATCH_RESULT.MISSING) return { ...uncheck(row), result: { status } };
    return { ...row, result: { status: BATCH_RESULT.FAILED, error: result.error ?? null } };
  });
}

/** Choices already settled, by row: a failed row still has to be written, so its tick counts as unsaved. */
export function batchReference(draft) {
  return new Map(draft.rows.map((row) => [row.id, {
    proposal: row.proposal, checked: row.checked && row.result?.status !== BATCH_RESULT.FAILED,
  }]));
}

/** Choices (drawing, tick) that differ from `reference`, as comparable text; `null` when there are none. */
export function batchUnsavedChoices(draft, reference) {
  const unsaved = draft.rows.filter((row) => {
    const settled = reference.get(row.id);
    return row.checked !== settled.checked || row.proposal !== settled.proposal;
  });
  return unsaved.length > 0 ? JSON.stringify(unsaved.map(({ id, proposal, checked }) => [id, proposal, checked])) : null;
}
