import { useTreeTranslation } from '../../i18n/useTreeTranslation.jsx';
import { translateTree as t } from '../../i18n/treePresentation.js';
import { memo, useEffect, useRef } from 'react';
import { useDroppable } from '@dnd-kit/core';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Tooltip } from '../common/Tooltip';
import { MENU_CYCLE_MESSAGE, MENU_DEPTH_LIMIT_REACHED_MESSAGE } from '../../store/projectModel/menuDepth.js';
import { NodeIcon } from '../icons/NodeIcon.jsx';
import { hierarchicalNatureOf } from '../../store/nodeIconVocabulary.js';
import { WORKSPACE_MODE_HIERARCHICAL } from '../../store/projectWorkState.js';
import {
  ArrowRight, ChevronRight, CornerUpLeft, Diamond, House, ListTree, Moon, Square, UnfoldVertical,
} from '../icons/LucideLocal';
import { getTreeGuideStyleVars, getTreeIndent, resolveHoverGuide } from './treeGuides';
import './TreePanel.css';
import './TreeGuides.css';

// Les pastilles de navigation disent **vers quoi** une entrée renvoie. Elles ne
// nomment donc pas une nature et restent ce qu'elles sont. Là où leur cible en
// est une — l'accueil, le message de fin, sa variante nuit —, elles portent le
// dessin de cette nature : c'est le vocabulaire qui le veut, pas un hasard.
const BADGE_ICON_BY_KIND = {
  return: <CornerUpLeft />,
  'prompt-return': <UnfoldVertical />,
  'sequence-return': <ListTree />,
  home: <House />,
  'home-implicit': <House />,
  'home-none': <House />,
  'end-node': <Square />,
  'end-night': <Moon />,
  'end-node-home': <House />,
  'end-night-home': <House />,
  graph: <Diamond />,
  'auto-next': <span className="tree-auto-next-icon"><ChevronRight /><ChevronRight /></span>,
  continuation: <ArrowRight />,
};

const MAX_NAVIGATION_BADGE_SLOTS = 2;

function TreeInlineNameInput({ value, onChange, onCommit, onCancel }) {
  useTreeTranslation();
  const inputRef = useRef(null);
  const cancelledRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <input
      ref={inputRef}
      className="tree-inline-name-input"
      value={value}
      aria-label={t("tree:node.rename.action")}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => {
        if (!cancelledRef.current) onCommit();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelledRef.current = true;
          onCancel();
        }
      }}
    />
  );
}

function TreeNodeInner({
  id,
  type,
  night = false,
  label,
  level,
  selected,
  hovered,
  cut,
  isAncestor,
  isActiveScope,
  isHoverScope,
  sortable,
  dragging,
  containerDroppableId,
  navigationBadges = [],
  showNavigationBadgeColumn = false,
  expanded,
  onToggleExpand,
  childCount,
  color,
  renaming,
  renameValue,
  onStartRename,
  onRenameChange,
  onRenameCommit,
  onRenameCancel,
  onSelect,
  actionLabel,
  onNavigationBadgeActivate,
  onContextMenu,
  onNodeHoverChange,
  hoverGuideScopeIds,
  hoverGuideLevel,
  hoverScopeEnabled,
  onHoverScope,
  isHoverGuide,
  dropTarget,
  suppressSortAnimation,
}) {
  useTreeTranslation();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id, disabled: !sortable || renaming });
  const { setNodeRef: setDropRef } = useDroppable({
    id: containerDroppableId ?? `disabled-container:${id}`,
    disabled: !containerDroppableId,
    data: {
      kind: 'container',
      containerId: type === 'root' ? null : id,
    },
  });

  const style = {
    ...(sortable
      ? {
          transform: suppressSortAnimation ? undefined : CSS.Transform.toString(transform),
          transition: suppressSortAnimation ? undefined : transition,
          opacity: cut ? 0.4 : isDragging ? 0.5 : 1,
        }
      : { opacity: cut ? 0.4 : 1 }),
    paddingLeft: `${getTreeIndent(level)}px`,
    ...getTreeGuideStyleVars({ level, hoverGuideLevel }),
    ...(color ? { '--tree-node-color': color } : {}),
  };

  const isDragActive = dragging && !isDragging;
  const showInsertBefore = isDragActive && dropTarget === 'before';
  const showInsertAfter = isDragActive && dropTarget === 'after';
  const showDropInside = isDragActive && dropTarget === 'inside';
  const showForbiddenDepth = isDragActive && dropTarget === 'forbidden-depth';
  const showForbiddenCycle = isDragActive && dropTarget === 'forbidden-cycle';

  const insertClass = showInsertBefore ? 'insert-before' : showInsertAfter ? 'insert-after' : '';
  const hasToggle = type === 'menu';
  const visibleBadgeCount = navigationBadges.length > MAX_NAVIGATION_BADGE_SLOTS
    ? MAX_NAVIGATION_BADGE_SLOTS - 1
    : MAX_NAVIGATION_BADGE_SLOTS;
  const visibleNavigationBadges = navigationBadges.slice(0, visibleBadgeCount);
  const hiddenNavigationBadges = navigationBadges.slice(visibleBadgeCount);
  const hasHiddenNavigationBadges = hiddenNavigationBadges.length > 0;
  const hiddenNavigationBadgeTitle = hasHiddenNavigationBadges
    ? hiddenNavigationBadges.map((badge) => badge.title).join(' · ')
    : '';

  // Le dessin vient de la table, pas d'une suite de conditions tenue ici. Le
  // repli est la lune : une entrée dont le type n'est pas une
  // nature connue est traitée comme un message de fin en mode nuit.
  const nature = hierarchicalNatureOf(type, { night }) ?? 'end-night';
  const resolvedIcon = (
    <NodeIcon
      workspaceMode={WORKSPACE_MODE_HIERARCHICAL}
      nature={nature}
      collapsed={type === 'menu' && !expanded}
    />
  );

  const handlePointerHover = onHoverScope && !dragging
    ? (e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const guide = resolveHoverGuide({
          clientX: e.clientX,
          itemLeft: rect.left,
          level,
          guideScopeIds: hoverGuideScopeIds,
        });
        onHoverScope(guide.scopeId, guide.level, hoverScopeEnabled);
      }
    : undefined;

  return (
    <div
      ref={(node) => {
        setNodeRef(node);
        if (containerDroppableId) setDropRef(node);
      }}
      style={style}
      {...(sortable ? { ...attributes, ...listeners } : {})}
      className={[
        'tree-item',
        `tree-item--${type}`,
        selected ? 'active' : '',
        hovered ? 'is-linked-hover' : '',
        color ? 'is-colored' : '',
        isAncestor && !selected ? 'ancestor-sel' : '',
        isActiveScope && !selected ? 'active-scope' : '',
        isHoverScope && !selected ? 'hover-scope' : '',
        isHoverGuide ? 'hover-guide' : '',
        insertClass,
        showDropInside ? 'drop-target' : '',
        showForbiddenDepth ? 'drop-forbidden-depth' : '',
        showForbiddenCycle ? 'drop-forbidden-cycle' : '',
      ].filter(Boolean).join(' ')}
      aria-label={type === 'menu' ? t("tree:node.folder.aria", { label, level }) : undefined}
      role={actionLabel ? 'button' : undefined}
      tabIndex={actionLabel ? 0 : undefined}
      title={showForbiddenDepth
        ? MENU_DEPTH_LIMIT_REACHED_MESSAGE
        : showForbiddenCycle
          ? MENU_CYCLE_MESSAGE
          : actionLabel}
      data-tree-node-id={id}
      {...(type === 'story' || type === 'menu' || type === 'root'
        ? { 'data-media-node-id': id, 'data-media-node-type': type }
        : {})}
      onClick={(e) => onSelect(id, e)}
      onKeyDown={actionLabel ? (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        onSelect(id, event);
      } : undefined}
      onDoubleClick={(event) => {
        if (!onStartRename || event.target.closest('button, input, .badge-nav')) return;
        event.preventDefault();
        event.stopPropagation();
        onStartRename(id, type, label);
      }}
      onContextMenu={onContextMenu ? (e) => { e.preventDefault(); onContextMenu(e, id, type); } : undefined}
      onPointerEnter={(event) => {
        handlePointerHover?.(event);
        if (!dragging) onNodeHoverChange?.(id, true);
      }}
      onPointerMove={handlePointerHover}
      onPointerLeave={() => onNodeHoverChange?.(id, false)}
    >
      <span className="tree-depth-guides" aria-hidden="true" />
      <span className="tree-active-branch-guide" aria-hidden="true" />
      <span className="tree-hover-branch-guide" aria-hidden="true" />
      {hasToggle ? (
        <button
          className={`tree-chevron${expanded ? ' tree-chevron--expanded' : ''}`}
          onClick={(e) => { e.stopPropagation(); onToggleExpand?.(id); }}
          onPointerDown={(e) => e.stopPropagation()}
          tabIndex={-1}
        />
      ) : (
        <span className="tree-chevron-spacer" />
      )}
      <div className="tree-item-body">
        <div className={`ti-badges${showNavigationBadgeColumn ? ' has-column' : ''}${navigationBadges.length === 0 ? ' is-empty' : ''}${hasHiddenNavigationBadges ? ' is-compact' : ''}`}>
          {visibleNavigationBadges.map((badge) => (
            <Tooltip key={badge.key} text={badge.title}>
              {badge.action ? (
                <button
                  type="button"
                  className={`badge-nav badge-nav--${badge.kind}${badge.status ? ` badge-nav--${badge.status}` : ''}`}
                  aria-label={badge.title}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onNavigationBadgeActivate?.(badge.action);
                  }}
                >
                  {BADGE_ICON_BY_KIND[badge.kind] ?? badge.label}
                </button>
              ) : (
                <span
                  className={`badge-nav badge-nav--${badge.kind}${badge.status ? ` badge-nav--${badge.status}` : ''}`}
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  {BADGE_ICON_BY_KIND[badge.kind] ?? badge.label}
                </span>
              )}
            </Tooltip>
          ))}
          {hasHiddenNavigationBadges ? (
            <Tooltip text={hiddenNavigationBadgeTitle} wrap>
              <span
                className="badge-nav badge-nav--more"
                onPointerDown={(e) => e.stopPropagation()}
              >
                +{hiddenNavigationBadges.length}
              </span>
            </Tooltip>
          ) : null}
        </div>
        <span className="ti-icon">{resolvedIcon}</span>
        {renaming ? (
          <TreeInlineNameInput
            value={renameValue}
            onChange={onRenameChange}
            onCommit={onRenameCommit}
            onCancel={onRenameCancel}
          />
        ) : (
          <span className="ti-label">{label}</span>
        )}
        {type === 'zip' && <span className="badge-zip">{t('tree:nodeType.zip')}</span>}
        {type === 'menu' && level > 6 ? (
          <span className="badge-depth" title={t("tree:node.folder.level", { level })}>{t('tree:node.folder.depthBadge', { level })}</span>
        ) : null}
        {hasToggle && !expanded && childCount > 0 && (
          <span className="badge-count">{childCount}</span>
        )}
      </div>
    </div>
  );
}

export const TreeNode = memo(TreeNodeInner, (prev, next) => (
  prev.id === next.id
  && prev.type === next.type
  && prev.night === next.night
  && prev.label === next.label
  && prev.level === next.level
  && prev.selected === next.selected
  && prev.hovered === next.hovered
  && prev.cut === next.cut
  && prev.isAncestor === next.isAncestor
  && prev.isActiveScope === next.isActiveScope
  && prev.isHoverScope === next.isHoverScope
  && prev.isHoverGuide === next.isHoverGuide
  && prev.dragging === next.dragging
  && prev.containerDroppableId === next.containerDroppableId
  && prev.showNavigationBadgeColumn === next.showNavigationBadgeColumn
  && prev.navigationBadges === next.navigationBadges
  && prev.expanded === next.expanded
  && prev.onToggleExpand === next.onToggleExpand
  && prev.childCount === next.childCount
  && prev.color === next.color
  && prev.renaming === next.renaming
  && prev.renameValue === next.renameValue
  && prev.onStartRename === next.onStartRename
  && prev.onRenameChange === next.onRenameChange
  && prev.onRenameCommit === next.onRenameCommit
  && prev.onRenameCancel === next.onRenameCancel
  && prev.onSelect === next.onSelect
  && prev.actionLabel === next.actionLabel
  && prev.onNavigationBadgeActivate === next.onNavigationBadgeActivate
  && prev.onContextMenu === next.onContextMenu
  && prev.onNodeHoverChange === next.onNodeHoverChange
  && prev.hoverGuideScopeIds === next.hoverGuideScopeIds
  && prev.hoverGuideLevel === next.hoverGuideLevel
  && prev.hoverScopeEnabled === next.hoverScopeEnabled
  && prev.onHoverScope === next.onHoverScope
  && prev.dropTarget === next.dropTarget
  && prev.suppressSortAnimation === next.suppressSortAnimation
));
