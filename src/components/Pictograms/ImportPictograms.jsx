import { lazy, Suspense, useId, useState } from 'react';
import { translateImport as t } from '../../i18n/importPresentation.js';
import { useMessageLanguage } from '../../i18n/useMessageLanguage.js';
import { useTranslation } from 'react-i18next';
import { IMPORT_IMAGE_MODE } from '../../store/mediaSubscriptions.js';
import { IMPORT_IMAGE_ORIGIN, restoreImportChoices } from '../../pictograms/importChoices.js';
import { pictogramName, pictogramUrl } from '../../pictograms/catalog.js';
import { Button } from '../common/Button';
import { Select } from '../common/Select';
import { PawPrint } from '../icons/LucideLocal';
import './ImportPictograms.css';

const PictogramBatchDialog = lazy(() => import('./PictogramBatchDialog')
  .then((m) => ({ default: m.PictogramBatchDialog })));

function originText(origin) {
  if (origin === IMPORT_IMAGE_ORIGIN.EPISODE) return t('import:images.origin.episode');
  return origin === IMPORT_IMAGE_ORIGIN.SOURCE ? t('import:images.origin.source') : t('import:images.origin.embedded');
}

/**
 * Image prévue pour une ligne de la liste, seulement en mode pictogrammes : le dessin, ou le nom de
 * l'image d'origine. `images` : `useImportPictograms`.
 */
export function ImportImagePreview({ images, item }) {
  const { t: tPictograms } = useTranslation('pictograms');
  const image = images.active ? images.imageOf(item) : null;
  if (!image) return null;
  if (!image.key) return <span className="import-image-origin">{originText(image.origin)}</span>;
  return (
    <span className="import-image-pictogram">
      <img
        src={pictogramUrl(image.key)}
        alt={t('import:images.row.pictogram', { name: pictogramName(tPictograms, image.key) })}
        loading="lazy"
        draggable={false}
      />
    </span>
  );
}

/**
 * « Images des histoires », au bas d'une sélection d'épisodes. `selected` : lignes choisies, dans
 * l'ordre de l'import. « Vérifier… » les relit sans rien écrire ; la valider garde les choix pour
 * l'import, l'annuler ne change rien.
 */
export function ImportImagesField({ images, selected }) {
  useMessageLanguage();
  const labelId = useId();
  const [request, setRequest] = useState(null);
  if (!images.offered) return null;

  function hint() {
    if (images.pending) return t('import:images.field.loading');
    return images.failed ? t('import:images.field.failed') : t('import:images.field.hint');
  }

  return (
    <div className="import-images">
      <div className="import-images__row">
        <PawPrint aria-hidden="true" />
        <span id={labelId} className="import-images__label">{t('import:images.field.label')}</span>
        <Select
          className="import-images__select"
          aria-labelledby={labelId}
          value={images.mode}
          options={[
            { value: IMPORT_IMAGE_MODE.ORIGINAL, label: t('import:images.mode.original') },
            { value: IMPORT_IMAGE_MODE.PICTOGRAMS, label: t('import:images.mode.pictograms') },
          ]}
          onChange={images.setMode}
        />
        {images.active ? (
          <Button
            className="import-images__review"
            disabled={selected.length === 0 || images.pending || images.failed}
            onClick={() => setRequest(images.reviewTargets(selected))}
          >
            {t('import:images.review.action')}
          </Button>
        ) : null}
      </div>
      {images.active ? <p className="import-images__hint" role="status">{hint()}</p> : null}
      {request ? (
        <Suspense fallback={null}>
          <PictogramBatchDialog
            request={request}
            review={{
              restore: (draft) => restoreImportChoices(draft, images.choices),
              confirm: images.saveDraft,
              texts: {
                original: (target) => originText(target?.origin),
                column: t('import:images.review.column'),
                selectAll: (total) => t('import:images.review.selectAll', { total }),
                skipped: t('import:images.review.skipped'),
                left: (count) => t('import:images.review.left', { count }),
                confirm: t('import:images.review.confirm'),
                facts: request.ignored.unidentified > 0
                  ? [t('import:images.review.unidentified', { count: request.ignored.unidentified })] : [],
              },
            }}
            onClose={() => setRequest(null)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
