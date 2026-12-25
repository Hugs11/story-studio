import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { translateImport as t } from '../../i18n/importPresentation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { IMPORT_BATCH_OUTCOME } from '../../store/importBatchResult.js';
import { NotificationToast } from './NotificationToast.jsx';

function presentItem({ title, outcome, reason }) {
  if (outcome === IMPORT_BATCH_OUTCOME.IMPORTED) return t('import:media.batch.item.imported', { title });
  if (outcome === IMPORT_BATCH_OUTCOME.NOT_ATTEMPTED) return t('import:media.batch.item.notAttempted', { title });
  return reason
    ? t('import:media.batch.item.failedReason', { title, reason: presentStoredError(reason) })
    : t('import:media.batch.item.failed', { title });
}

export function AppImportNotice({ notice, onClose }) {
  const { language } = useCommonTranslation();
  const operation = notice?.kind === 'operation' ? notice : null;
  const batch = !operation && notice?.severity === 'warning' ? notice : null;
  const detail = batch ? [
    new Intl.ListFormat(language, { type: 'unit' }).format(batch.counts.map((count) => presentStoredError(count))),
    batch.stopDetail && presentStoredError(batch.stopDetail),
    batch.items.map(presentItem).join('\n'),
  ].filter(Boolean).join('\n\n') : operation
    ? [presentStoredError(operation.message), operation.technicalDetail].filter(Boolean).join('\n\n')
    : presentStoredError(notice);
  // Le graphe ouvert d'office : simple explication, elle se ferme seule. Le reste attend l'auteur.
  const info = notice?.severity === 'info';
  return (
    <NotificationToast
      // Un pack importé partiellement (transitions, enchaînement non repris) est un résultat partiel.
      severity={operation?.severity ?? (info ? 'info' : 'warning')}
      autoCloseMs={info ? undefined : null}
      // Un autre projet ouvert sans passer par l'accueil : ses manquants ne sont plus ceux de l'avis.
      visible={Boolean(notice) && batch?.action?.isCurrent() !== false}
      longDetail
      title={operation ? presentStoredError(operation.title) : batch ? presentStoredError(batch.title) : t('common:appModals.importNotice.title')}
      detail={detail}
      actionLabel={batch?.action && presentStoredError(batch.action.label)}
      onAction={batch?.action && (() => { void batch.action.run(); })}
      onClose={onClose}
    />
  );
}
