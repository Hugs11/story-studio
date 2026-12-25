import i18next from 'i18next';
import { useCatalogueTranslation } from '../../i18n/useCatalogueTranslation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

/** Progress, then result, of the packs dropped on the catalogue: one sentence per outcome. */
export function PackDropNotice({ notice, onClose }) {
  const { t } = useCatalogueTranslation();
  const done = notice?.phase === 'done';
  const title = titles => titles[0] ?? t('catalogue:card.untitled');
  const names = list => new Intl.ListFormat(i18next.resolvedLanguage ?? 'fr', { style: 'long', type: 'conjunction' }).format(list);
  const lines = !done ? [] : [
    notice.added.length > 0 && t('catalogue:drop.added.message', { count: notice.added.length, title: title(notice.added) }),
    notice.present.length > 0 && t('catalogue:drop.present.message', { count: notice.present.length, title: title(notice.present) }),
    notice.refused.length > 0 && t('catalogue:drop.refused.message', { count: notice.refused.length, names: names(notice.refused) }),
  ].filter(Boolean);
  const [first, ...rest] = lines;
  return <NotificationToast
    title={done ? first : notice ? t('catalogue:drop.adding.message', { name: notice.name }) : ''}
    detail={rest.length ? rest.map(line => <span key={line} className="catalogue-drop-line">{line}</span>) : undefined}
    severity={!done ? 'info' : notice.refused.length ? 'warning' : notice.added.length ? 'success' : 'info'}
    {...(notice && !done ? { autoCloseMs: null } : {})}
    visible={Boolean(notice)} resetKey={notice} onClose={onClose}
  />;
}
