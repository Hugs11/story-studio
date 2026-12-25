import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useCatalogueCover } from '../../../hooks/useCatalogueCover.js';
import { catalogueDataApi } from '../../../store/catalogue/catalogueDataApi.js';
import { presentCatalogueError } from '../../../store/catalogue/catalogueApi.js';
import { cardTitle } from '../../../store/catalogue/entryModel.js';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { Button } from '../../common/Button.jsx';
import { Tooltip } from '../../common/Tooltip.jsx';
import { PawPrint, Pencil } from '../../icons/LucideLocal.jsx';
import { CoverImage } from '../views/CoverImage.jsx';
import { presentStoredError } from '../../../i18n/userMessage.js';
import { translateMedia } from '../../../i18n/mediaPresentation.js';

// reason: la bibliothèque, son catalogue et la préparation de la jaquette ne se chargent
// qu'à l'ouverture de la fenêtre (rien au démarrage, aucun projet requis).
const PictogramLibrary = lazy(() => import('../../Pictograms/PictogramLibrary.jsx')
  .then((m) => ({ default: m.PictogramLibrary })));
const loadPictogramCover = () => Promise.all([
  import('../../../pictograms/catalogueCoverPictogram.js'),
  import('../../../pictograms/appPictograms.js'),
  import('../../../pictograms/preferences.js'),
]);

/**
 * Same discreet pencil as the other fiche fields: it chooses a new image,
 * catalogue only. The pack's own cover stays kept by the engine beneath the
 * correction; the fiche offers no reset.
 *
 * La patte, à côté, prend la jaquette dans la bibliothèque de pictogrammes, par le
 * même circuit (`stageCover` puis `setMetadataBatch`) : stockage du catalogue, sans projet
 * ni archive. La fiche est capturée à l'ouverture et relue avant d'écrire.
 */
export function CoverPencil({ card = null, reload, onBeforeAction, idPrefix = 'catalogue-fiche' }) {
  const { t } = useCatalogueTranslation();
  const cover = useCatalogueCover();
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [library, setLibrary] = useState(null);
  const pending = useRef(false);
  const trigger = useRef(null);
  const paw = useRef(null);
  const mounted = useRef(true);
  const shownFiche = useRef(card?.id ?? null);
  shownFiche.current = card?.id ?? null;
  // Jaquette affichée maintenant (la liste suit le catalogue) : revalidée avant d'écrire.
  const shownCover = useRef(null);
  shownCover.current = { ficheId: card?.id ?? null, coverSignature: card?.coverSignature ?? null };
  // Focus rendu à la patte après le rendu qui la réactive (un bouton éteint ne le prend pas).
  const [refocus, setRefocus] = useState(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (refocus) paw.current?.focus(); }, [refocus]);
  const choose = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    try {
      if (onBeforeAction && !await onBeforeAction()) return;
      const image = await cover.choose();
      if (!image) return;
      const fresh = await reload();
      await catalogueDataApi.mutate({ kind: 'setMetadataBatch', ficheId: fresh.ficheId, expectedFicheRevision: fresh.ficheRevision, requestKey: crypto.randomUUID(), changes: [{ field: 'cover', state: 'defined', coverStagingId: image.coverStagingId }] }, fresh.catalogueRevision);
      await reload();
    } catch (cause) { setError(cause); }
    finally { pending.current = false; setBusy(false); trigger.current?.focus(); }
  };

  // La fiche affichée est capturée avant d'ouvrir : identité, révision et jaquette décrites par le moteur.
  const openLibrary = async () => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    let opened = false;
    try {
      if (onBeforeAction && !await onBeforeAction()) return;
      const [{ captureCatalogueCover }] = await loadPictogramCover();
      const fresh = await reload();
      if (!mounted.current || !fresh?.ficheId || fresh.ficheId !== shownFiche.current) return;
      const title = String(cardTitle(card) ?? '');
      setLibrary({
        capture: captureCatalogueCover(fresh, shownCover.current),
        name: title || t('catalogue:fiche.edit.field.cover'),
        suggestion: Object.freeze({ title, neighbours: [], packLanguage: String(card?.language ?? '') }),
        current: card?.coverSignature ? { ficheId: card.id, coverSignature: card.coverSignature } : null,
      });
      opened = true;
    } catch (cause) { setError(cause); }
    finally {
      // Fenêtre ouverte : la patte reste réservée (`pending`) jusqu'à sa fermeture.
      setBusy(false);
      if (!opened) { pending.current = false; setRefocus((n) => n + 1); }
    }
  };

  const confirmPictogram = async (key) => {
    const [{ applyPictogramCover, PICTOGRAM_COVER }, { appStagePictogramCover }, { recordPictogramUse }] = await loadPictogramCover();
    const capture = library.capture;
    const result = await applyPictogramCover({
      capture,
      key,
      onAssigned: recordPictogramUse,
      deps: {
        stage: (chosen) => appStagePictogramCover(chosen, catalogueDataApi.stageCover),
        discard: (ids) => catalogueDataApi.discardCovers(ids),
        reload,
        mutate: (mutation, revision) => catalogueDataApi.mutate(mutation, revision),
        isActive: () => mounted.current && shownFiche.current === capture.ficheId,
        readShownCover: () => shownCover.current,
        requestKey: () => crypto.randomUUID(),
      },
    });
    if (result.status === PICTOGRAM_COVER.ASSIGNED) {
      // Seule cette fiche est relue ; un échec de relecture n'annule pas la jaquette posée.
      void reload().catch(() => {});
      return { ok: true };
    }
    if (result.status === PICTOGRAM_COVER.CONFLICT) return { ok: false, message: translateMedia('media:pictograms.error.conflict') };
    if (result.status === PICTOGRAM_COVER.STALE) return { ok: false, message: translateMedia('media:pictograms.error.stale') };
    return {
      ok: false,
      error: result.error,
      message: result.error?.presentationRef ? presentStoredError(result.error.presentationRef) : presentCatalogueError(result.error).message,
    };
  };

  const closeLibrary = () => {
    setLibrary(null);
    pending.current = false;
    setRefocus((n) => n + 1);
  };

  const label = t('catalogue:fiche.inline.editField', { field: t('catalogue:fiche.edit.field.cover') });
  const pawLabel = t('catalogue:fiche.cover.pictogram');
  return <>
    <div className="catalogue-fiche-cover-actions" data-active={busy || undefined}>
      <Tooltip text={pawLabel} asChild wrap><Button ref={paw} id={`${idPrefix}-pictogram-cover`} className="catalogue-fiche-cover-action" variant="icon" size="sm" disabled={busy} aria-label={pawLabel} onClick={openLibrary}><PawPrint width={16} height={16} /></Button></Tooltip>
      <Tooltip text={label} asChild wrap><Button ref={trigger} id={`${idPrefix}-pencil-cover`} className="catalogue-fiche-cover-action" variant="icon" size="sm" disabled={busy} aria-label={label} onClick={choose}><Pencil width={16} height={16} /></Button></Tooltip>
    </div>
    {(error ?? cover.error) && <p role="alert">{presentCatalogueError(error ?? cover.error).message}</p>}
    {library && (
      <Suspense fallback={null}>
        <PictogramLibrary
          targetName={library.name}
          suggestion={library.suggestion}
          currentPreview={library.current ? <CoverImage ficheId={library.current.ficheId} coverSignature={library.current.coverSignature} /> : null}
          onConfirm={confirmPictogram}
          onClose={closeLibrary}
        />
      </Suspense>
    )}
  </>;
}
