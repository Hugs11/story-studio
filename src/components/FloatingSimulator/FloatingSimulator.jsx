import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { useCallback, useEffect, useRef } from 'react';
import { FlatSimulator } from '../../tabs/EmulatorTab';
import { revokeUrlCache } from '../../tabs/EmulatorTab/useUrlCache';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useFloatingSimulator } from '../../hooks/useFloatingSimulator';
import { editorLayoutKeys } from '../../store/persistentSettings';
import { Button } from '../common/Button';
import './FloatingSimulator.css';

// Ce que le simulateur montre quand il n'a pas encore de graphe, ou n'en aura
// pas. Un refus du générateur est une issue **normale** : un projet en cours
// d'écriture peut contenir un dossier encore vide, que la production refuse
// aussi. Son message est rendu tel quel, jamais réécrit.
function SimulatorNotice({ tone = 'muted', title = null, children, onClose }) {
  const { t } = useCommonTranslation();
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={`floating-simulator-notice${tone === 'error' ? ' floating-simulator-notice--error' : ''}`}
    >
      {title && <div className="floating-simulator-notice__title">{title}</div>}
      <div className="floating-simulator-notice__message">{children}</div>
      {onClose && (
        <Button
          variant="icon"
          size="sm"
          className="floating-simulator-notice__close"
          aria-label={t('common:simulator.notice.close')}
          title={t('common:simulator.notice.close')}
          onClick={onClose}
        >
          ×
        </Button>
      )}
    </div>
  );
}

function EmbeddedSimulator({
  initialZipPath = null,
  // L'état de la projection, quand le graphe vient d'en être demandé un.
  documentStatus = null,
  documentError = null,
  // Le graphe à jouer, **figé** par l'appelant : le document d'auteur avancé
  // pour l'éditeur graphe, ou l'arbre du mode Libre projeté par le générateur.
  documentGraph = null,
  documentStartId = null,
  // La liste et le rang par lesquels l'auteur a choisi d'arriver sur
  // `documentStartId`, quand il part d'une liste de choix.
  documentStartOrigin = null,
  // Une consultation du catalogue : graphe assemblé et transport de ses
  // médias, propriétaire de ses propres URL (révoquées par son hôte).
  consultation = null,
  onActiveNodeChange,
  onClose,
  dragHandleProps = null,
}) {
  const { t } = useCommonTranslation();
  const source = consultation
    ? { kind: 'consultation', graph: consultation.graph, media: consultation.media }
    : documentGraph
      ? { kind: 'document', graph: documentGraph, startId: documentStartId, startOrigin: documentStartOrigin }
      : initialZipPath
        ? { kind: 'pack', zipPath: initialZipPath }
        : null;

  // Révoquer les blob URLs du cache simulateur quand le simulateur se ferme
  // (EmbeddedSimulator démonté), pour ne pas accumuler de blobs entre sessions.
  // Une consultation n'emploie pas ce cache partagé : elle ne le vide pas
  // pendant qu'un autre simulateur peut le détenir.
  const usesSharedCache = useRef(!consultation);
  useEffect(() => () => { if (usesSharedCache.current) revokeUrlCache(); }, []);

  if (!source) {
    if (documentStatus === 'loading') {
      return <SimulatorNotice onClose={onClose}>{t('common:simulator.playback.preparing')}</SimulatorNotice>;
    }
    if (documentStatus === 'failed') {
      return (
        <SimulatorNotice tone="error" title={t('common:simulator.playback.unavailable')} onClose={onClose}>
          {documentError}
        </SimulatorNotice>
      );
    }
    return null;
  }

  return (
    <FlatSimulator
      key={source.kind === 'pack' ? source.zipPath : source.kind === 'consultation' ? consultation.key : 'document'}
      source={source}
      // Seule l'écoute d'un graphe que l'éditeur ouvert connaît désigne des
      // nœuds sélectionnables. Une archive relue a ses propres identifiants,
      // qui ne correspondent à rien dans le projet ouvert.
      onActiveNodeChange={source.kind === 'document' ? onActiveNodeChange : null}
      onClose={onClose}
      dragHandleProps={dragHandleProps}
    />
  );
}

export function FloatingSimulator({
  anchorId = null,
  zipPath = null,
  documentGraph = null,
  documentStartId = null,
  documentStartOrigin = null,
  documentStatus = null,
  documentError = null,
  documentStale = false,
  onRestart,
  consultation = null,
  onActiveNodeChange,
  onClose,
  hostSelector,
  // Sans périmètre (consultation du catalogue), la géométrie n'est pas retenue.
  layoutScope = null,
  escapeEnabled = true,
}) {
  const { t } = useCommonTranslation();
  const isOpen = Boolean(anchorId || zipPath || documentGraph || consultation);
  const isShowingNotice = !documentGraph && !zipPath && !consultation
    && (documentStatus === 'loading' || documentStatus === 'failed');
  const geometryKey = layoutScope ? editorLayoutKeys(layoutScope).floatingSimulatorGeometry : null;
  const { position, size, panelRef, beginDrag, beginResize } = useFloatingSimulator(
    hostSelector,
    { storageKey: geometryKey, active: isOpen && !isShowingNotice },
  );

  const handleClose = useCallback(() => {
    onClose?.();
  }, [onClose]);

  useEscapeKey(escapeEnabled && isOpen, handleClose);

  if (!isOpen) return null;

  return (
    <div
      ref={panelRef}
      className={`floating-simulator${isShowingNotice ? ' floating-simulator--notice' : ''}`}
      style={{
        ...(size && !isShowingNotice ? { width: size.width, height: size.height, minWidth: 0 } : {}),
        ...(position ? { left: position.x, top: position.y, transform: 'none' } : {}),
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <EmbeddedSimulator
        initialZipPath={zipPath}
        documentGraph={documentGraph}
        documentStartId={documentStartId}
        documentStartOrigin={documentStartOrigin}
        consultation={consultation}
        documentStatus={documentStatus}
        documentError={documentError}
        dragHandleProps={{ onPointerDown: beginDrag }}
        onActiveNodeChange={onActiveNodeChange}
        onClose={handleClose}
      />
      {documentStale && !zipPath && !consultation && (
        <div className="floating-simulator-stale" role="status">
          <span>{t('common:simulator.playback.stale')}</span>
          <Button size="sm" onClick={onRestart}>{t('common:simulator.playback.restart')}</Button>
        </div>
      )}
      {!isShowingNotice && (
        <button
          type="button"
          className="floating-simulator-resize"
          aria-label={t('common:simulator.window.resize')}
          onPointerDown={beginResize}
        />
      )}
    </div>
  );
}
