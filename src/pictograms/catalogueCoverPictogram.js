// Jaquette d'une fiche du catalogue tirée de la bibliothèque de pictogrammes.
//
// Même circuit que le crayon (`useCatalogueCover`) : le PNG du dessin est préparé par le
// moteur du catalogue (`stageCover`), puis posé par `setMetadataBatch`. Rien n'entre dans un
// projet ni dans une archive : le stockage est celui du catalogue. Aucune dépendance.
//
// La fiche est capturée à l'ouverture de la bibliothèque (identifiant, révision, signature de
// la jaquette affichée). Juste avant d'écrire, elle est relue : une autre fiche, une révision
// changée ou une autre jaquette affichée refusent, et la préparation est libérée. La mutation porte la
// révision capturée, que le moteur contrôle aussi. Les récents ne bougent qu'après son succès.

export const PICTOGRAM_COVER = Object.freeze({
  ASSIGNED: 'assigned',
  CONFLICT: 'conflict',
  STALE: 'stale',
  FAILED: 'failed',
});

// La fiche détaillée (`getCard`) ne décrit pas la jaquette ; la jaquette observée est celle que la
// fiche affiche, repérée par la `coverSignature` de la liste (même clé que son adresse d'image).
export function captureCatalogueCover(card, shown) {
  return Object.freeze({
    ficheId: card?.ficheId ?? null,
    ficheRevision: card?.ficheRevision ?? null,
    coverSignature: shown?.ficheId === card?.ficheId ? shown?.coverSignature ?? null : undefined,
  });
}

function sameFiche(capture, card, shown) {
  return !!capture.ficheId && capture.coverSignature !== undefined
    && card?.ficheId === capture.ficheId && card.ficheRevision === capture.ficheRevision
    && shown?.ficheId === capture.ficheId && (shown.coverSignature ?? null) === capture.coverSignature;
}

/**
 * `deps` : `stage(key)` → `{ coverStagingId }` (PNG vérifié du catalogue préparé par le moteur ;
 * aucun fichier temporaire ne lui survit), `discard(ids)`, `reload()` → fiche détaillée,
 * `mutate(mutation, expectedCatalogueRevision)`, `isActive()` (fenêtre et fiche toujours
 * montées), `readShownCover()` → `{ ficheId, coverSignature }` de la jaquette affichée maintenant,
 * `requestKey()`. `onAssigned(key)` : seulement après une mutation réussie.
 */
export async function applyPictogramCover({ capture, key, deps, onAssigned = null }) {
  if (!deps.isActive()) return { status: PICTOGRAM_COVER.STALE };
  let staged;
  try {
    staged = await deps.stage(key);
  } catch (error) {
    return { status: PICTOGRAM_COVER.FAILED, error };
  }
  const release = async () => {
    try { await deps.discard([staged.coverStagingId]); } catch { /* préparation orpheline : le moteur la nettoie */ }
  };
  if (!deps.isActive()) {
    await release();
    return { status: PICTOGRAM_COVER.STALE };
  }
  let fresh;
  try {
    fresh = await deps.reload();
  } catch (error) {
    await release();
    return { status: PICTOGRAM_COVER.FAILED, error };
  }
  if (!deps.isActive()) {
    await release();
    return { status: PICTOGRAM_COVER.STALE };
  }
  if (!sameFiche(capture, fresh, deps.readShownCover())) {
    await release();
    return { status: PICTOGRAM_COVER.CONFLICT };
  }
  try {
    await deps.mutate({
      kind: 'setMetadataBatch',
      ficheId: capture.ficheId,
      expectedFicheRevision: capture.ficheRevision,
      requestKey: deps.requestKey(),
      changes: [{ field: 'cover', state: 'defined', coverStagingId: staged.coverStagingId }],
    }, fresh.catalogueRevision);
  } catch (error) {
    await release();
    return { status: PICTOGRAM_COVER.FAILED, error };
  }
  if (onAssigned) Promise.resolve().then(() => onAssigned(key)).catch(() => {});
  return { status: PICTOGRAM_COVER.ASSIGNED };
}
