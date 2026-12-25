import { AppModalPortal } from '../common/AppModalPortal';
import { Button } from '../common/Button';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import './SessionMediaTriageModal.css';

/**
 * Médias de session non utilisés, à la promotion : une seule question, pour tous.
 * « Garder » les copie dans le workspace, « Supprimer » les laisse partir avec la session.
 * Escape et clic hors de la boîte valent « Garder » (choix sûr).
 */
export function SessionMediaTriageModal({ items, onResolve }) {
  const { t } = useMediaTranslation();
  const keepAll = () => onResolve({ keptPaths: items.map((item) => item.path) });

  useEscapeKey(true, keepAll);

  return (
    <AppModalPortal className="session-triage-overlay">
      <div className="session-triage-backdrop" onClick={keepAll}>
        <div className="modal-box session-triage-box" onClick={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <span>{t('media:triage.title')}</span>
          </div>
          <div className="session-triage-body">
            <p className="session-triage-text">{t('media:triage.unused.count', { count: items.length })}</p>
            <ul className="session-triage-list">
              {items.map((item) => (
                <li key={item.path} className="session-triage-name" title={item.path}>{item.filename}</li>
              ))}
            </ul>
            <p className="session-triage-text">{t('media:triage.keep.hint', { count: items.length })}</p>
          </div>
          <div className="session-triage-footer">
            <Button variant="danger-outline" onClick={() => onResolve({ keptPaths: [] })}>
              {t('media:triage.dropAll.action')}
            </Button>
            <Button variant="primary" onClick={keepAll}>
              {t('media:triage.keep.action')}
            </Button>
          </div>
        </div>
      </div>
    </AppModalPortal>
  );
}
