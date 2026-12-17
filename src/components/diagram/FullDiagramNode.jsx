import { useTreeTranslation } from '../../i18n/useTreeTranslation.jsx';
import { translateTree as t } from '../../i18n/treePresentation.js';
// Noeud unitaire du diagramme complet (story, menu, zip, root, end-node).
// Extrait de FullDiagramTree.jsx pour reduire la surface du composant parent.

import { useEffect, useRef, useState } from 'react';
import { useLocalFile } from '../../hooks/useLocalFile';
import { getEntryThumbnailPath } from '../../store/projectModel';
import { MENU_CYCLE_MESSAGE, MENU_DEPTH_LIMIT_REACHED_MESSAGE } from '../../store/projectModel/menuDepth.js';
import { Tooltip } from '../common/Tooltip';
import { ChevronDown, Eye } from '../icons/LucideLocal';
import { NodeIcon } from '../icons/NodeIcon.jsx';
import { hierarchicalNatureOf } from '../../store/nodeIconVocabulary.js';
import { WORKSPACE_MODE_HIERARCHICAL } from '../../store/projectWorkState.js';
import { END_NODE_ID } from './flowDiagramLayout';
import { toggleDiagramSelection } from './diagram/diagramSelection';
import { useZipCover } from '../editors/useZipCover.js';
import { RITUAL_ENTRY_TYPE } from '../../store/bedtimeRitual.js';

function DiagramNodeTypeIcon({ entry }) {
  useTreeTranslation();
  // Le diagramme ne replie pas ses Dossiers : il les dessine ouverts, comme
  // l'arbre le fait d'une ligne depliee. Le dessin vient de la table.
  return (
    <NodeIcon
      workspaceMode={WORKSPACE_MODE_HIERARCHICAL}
      nature={hierarchicalNatureOf(entry.type, { night: entry.icon === 'moon' })}
    />
  );
}

function useNearDiagramViewport(rootRef, enabled) {
  const nodeRef = useRef(null);
  const [isNear, setIsNear] = useState(false);

  useEffect(() => {
    if (!enabled || isNear) return undefined;
    const target = nodeRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setIsNear(true);
      return undefined;
    }

    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting || entry.intersectionRatio > 0)) {
        setIsNear(true);
        observer.disconnect();
      }
    }, {
      root: rootRef?.current ?? null,
      rootMargin: '200px',
      threshold: 0,
    });

    observer.observe(target);
    return () => observer.disconnect();
  }, [enabled, isNear, rootRef]);

  return [nodeRef, enabled && isNear];
}

export function FullDiagramNode({
  entry,
  compactMode = 'full',
  selectedId,
  selectedIds,
  hovered = false,
  cutIds,
  draggingId = null,
  dragOverContainerId = undefined,
  dragBlockedReason = null,
  onSelect,
  onSelectionChange,
  onContextMenu,
  onPreview,
  onDragPointerDown,
  onRegroupStories,
  onNodeHoverChange,
  viewportRootRef,
  isRoot = false,
  rootImage,
  hasExpandedStoryGroup = false,
}) {
  useTreeTranslation();
  const isRitual = entry.type === RITUAL_ENTRY_TYPE;
  const compact = compactMode !== 'full';
  const showThumbnail = !compact
    || entry.type === 'story'
    || entry.type === 'root'
    || entry.type === 'menu'
    || isRitual;
  const imagePath = isRitual ? entry.image : entry.type === 'zip' ? null : getEntryThumbnailPath(entry, { rootImage, isRoot });
  const zipCoverImage = entry.type === 'zip' ? entry.coverImage ?? null : null;
  const zipPath = entry.type === 'zip' ? entry.zipPath ?? null : null;
  const shouldObserveMedia = showThumbnail && !!(imagePath || (zipPath && zipCoverImage));
  const [nodeRef, isNearViewport] = useNearDiagramViewport(viewportRootRef, shouldObserveMedia);
  const shouldLoadMedia = shouldObserveMedia && isNearViewport;
  const localUrl = useLocalFile(shouldLoadMedia ? imagePath : null);
  const zipUrl = useZipCover(shouldLoadMedia ? zipPath : null, shouldLoadMedia ? zipCoverImage : null);
  const url = showThumbnail ? (entry.type === 'zip' ? zipUrl : localUrl) : null;
  const sequenceCount = entry.type === 'story' ? (entry.afterPlaybackSequence?.length ?? 0) : 0;
  const containerId = isRoot ? null : entry.type === 'menu' ? entry.id : undefined;
  const isDropTarget = !isRitual && containerId === dragOverContainerId && draggingId !== null;
  const isForbiddenDepth = isDropTarget && dragBlockedReason === 'VALIDATION_MENU_DEPTH_LIMIT';
  const isForbiddenCycle = isDropTarget && dragBlockedReason === 'menu_cycle';
  const isDragging = draggingId === entry.id;
  const isSelected = selectedIds ? selectedIds.has(entry.id) : selectedId === entry.id;
  const isCut = cutIds?.has(entry.id);
  const nodeColor = entry.treeColor ?? null;
  const canRegroupStories = (entry.type === 'menu' || entry.type === 'root') && hasExpandedStoryGroup;
  const collapseLabel = t("tree:diagram.stories.collapse");
  const dropLabel = isDropTarget
    ? isForbiddenDepth
      ? MENU_DEPTH_LIMIT_REACHED_MESSAGE
      : isForbiddenCycle
        ? MENU_CYCLE_MESSAGE
        : (isRoot ? t("tree:diagram.drop.root") : t("tree:diagram.drop.here"))
    : null;

  function handleClick(e) {
    if (isRitual) {
      selectOnly('root');
      return;
    }
    if (entry.id === END_NODE_ID) {
      selectOnly(END_NODE_ID);
      return;
    }

    if (e.ctrlKey || e.metaKey || e.shiftKey) { // Shift = Ctrl dans le diagramme (pas de liste plate pour le range)
      const { next, nextSelectedId } = toggleDiagramSelection({ id: entry.id, selectedIds, selectedId });
      onSelectionChange?.(next);
      onSelect?.(nextSelectedId);
    } else {
      selectOnly(entry.id);
    }
  }

  function selectOnly(id) {
    onSelectionChange?.(new Set([id]));
    onSelect?.(id);
  }

  return (
    <div
      ref={nodeRef}
      role="button"
      tabIndex={0}
      className={`fd-complete-node fd-complete-node--${entry.type} ${isSelected ? 'is-selected' : ''} ${hovered ? 'is-linked-hover' : ''} ${isDropTarget ? 'is-drop-target' : ''} ${isForbiddenDepth ? 'is-drop-forbidden-depth' : ''} ${isForbiddenCycle ? 'is-drop-forbidden-cycle' : ''} ${isDragging ? 'is-dragging' : ''} ${selectedIds && selectedIds.size > 1 && isSelected ? 'is-multi-selected' : ''} ${isCut ? 'is-cut' : ''} ${nodeColor ? 'is-colored' : ''}`}
      style={{
        ...(nodeColor ? { '--fd-node-color': nodeColor } : {}),
        ...(isCut ? { opacity: 0.4 } : {}),
      }}
      data-fd-drop-container={containerId === undefined ? undefined : (containerId === null ? 'root' : containerId)}
      {...((entry.type === 'story' || entry.type === 'menu' || entry.type === 'root') ? { 'data-media-node-id': entry.id, 'data-media-node-type': entry.type } : {})}
      onPointerDown={(!isRoot && !isRitual && entry.type !== 'end-node') ? (event) => onDragPointerDown?.(event, entry.id) : undefined}
      onPointerEnter={() => onNodeHoverChange?.(entry.id, true)}
      onPointerLeave={() => onNodeHoverChange?.(entry.id, false)}
      onClick={handleClick}
      onContextMenu={isRitual ? (event) => { event.preventDefault(); event.stopPropagation(); } : (e) => onContextMenu?.(e, entry.id, entry.type)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          // Emettre la selection avant onSelect pour reduire une eventuelle multi
          // au seul noeud focus (l'arbre controle reflete alors le singleton).
          selectOnly(isRitual ? 'root' : entry.id);
        }
      }}
      title={isRitual ? t('tree:ritual.openSettings') : entry.name || t('tree:navigation.name.fallback')}
    >
      {canRegroupStories ? (
        <Tooltip text={collapseLabel} className="fd-complete-node-regroup-wrap">
          <button
            type="button"
            className="fd-complete-node-action fd-complete-node-action--regroup"
            aria-label={collapseLabel}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onRegroupStories?.(entry.id);
            }}
          >
            <ChevronDown />
          </button>
        </Tooltip>
      ) : null}
      {!isRitual && <div className="fd-complete-node-actions">
        <Tooltip text={t("tree:diagram.node.preview")}>
          <button
            type="button"
            className="fd-complete-node-action fd-complete-node-action--preview"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onSelect?.(entry.id);
              onPreview?.(entry.id);
            }}
          >
            <Eye style={{ width: 16, height: 16 }} />
          </button>
        </Tooltip>
      </div>}
      <div className="fd-complete-node-thumb">
        {entry.type === 'end-node' ? (
          <span
            className={`fd-complete-node-end-visual fd-complete-node-end-visual--${entry.icon === 'moon' ? 'night' : 'stop'}`}
            aria-hidden="true"
          >
            <DiagramNodeTypeIcon entry={entry} />
          </span>
        ) : (
          <>
            <span className="fd-complete-node-type-rail" aria-hidden="true">
              <DiagramNodeTypeIcon entry={entry} />
            </span>
            {url
              ? <img src={url} alt="" loading="lazy" decoding="async" />
              : <span className={`fd-complete-node-placeholder ${entry.type === 'menu' ? 'fd-complete-node-placeholder--menu' : ''}`} aria-hidden="true" />}
          </>
        )}
        {sequenceCount > 0 ? <span className="fd-complete-end-badge">{t('tree:diagram.end.sequenceBadge', { count: sequenceCount })}</span> : null}
        {dropLabel ? <div className="fd-complete-drop-indicator">{dropLabel}</div> : null}
      </div>
      <div className="fd-complete-node-label">
        <div className="fd-complete-node-texts">
          <span className="fd-complete-node-name">{entry.name || t('tree:navigation.name.fallback')}</span>
        </div>
      </div>
    </div>
  );
}
