import { useTreeTranslation } from '../../i18n/useTreeTranslation.jsx';
import { translateTree as t } from '../../i18n/treePresentation.js';
import { DndContext, DragOverlay } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Fragment, useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { TreeNode } from './TreeNode';
import { TreeSearchBar } from './TreeSearchBar';
import { TreeDragOverlay } from './TreeDragOverlay';
import { ContextMenu } from './ContextMenu';
import { useTreeDnd } from './useTreeDnd';
import { useTreeSelection } from './useTreeSelection';
import { useTreeClipboard } from './useTreeClipboard';
import { useTreeNavigationBadges } from './useTreeNavigationBadges';
import { useTreeSearch } from './useTreeSearch';
import { buildTreeContextActions } from './treeContextMenuActions';
import {
  buildGuideScopeIdsById,
  getNextHoverGuide,
  isEntryInHoverGuide,
  sameHoverGuide,
} from './treeGuides';
import { END_NODE_ID, EMPTY_BADGES } from './treePanelConstants';
import { canInlineRenameTreeNode, getInlineRenameFields } from './treeInlineRename';
import { useMediaTransfer } from '../../store/MediaTransferContext';
import { findShortcutAction, getCurrentShortcuts } from '../../store/keyboardShortcuts';
import { isEditableTarget } from '../../utils/shortcutTarget';
import { useShortcutLabels } from '../../store/ShortcutLabelsContext';
import {
  countDescendants,
  resolveDropTargetForNode,
} from '../tree/treeOperations';
import { hasVisibleEndNode } from '../../store/generatedNavigation';
import { useStoryMerge } from '../../hooks/useStoryMerge.js';
import { StoryMergeNotice } from '../common/StoryMergeNotice.jsx';
import './TreePanel.css';

// Les natures qu'on duplique, comme le menu contextuel de l'arbre.
const DUPLICABLE_TREE_TYPES = Object.freeze(['menu', 'story', 'zip']);

export { END_NODE_ID };

function scrollTreeNodeIntoView(node, behavior = 'auto') {
  if (!node) return;
  node.scrollIntoView({ block: 'nearest', behavior });
  const visibleContent = node.querySelector('.tree-item-body') ?? node;
  visibleContent.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior });
}

export function TreePanel({
  project, projectType, selectedId, selectedIds, onSelect, onReorder, onMoveToMenu,
  onAddMenu, onAddStory, onImportFolder, onDeleteMenu, onDeleteItem, onUnpackZip, onSimulateZip,
  onBulkDeleteItems, onBulkUpdateItems,
  onPasteEntries, onCutPasteEntries, onSetMenuAsRoot, onDemoteRootToMenu, onSelectionChange, onDuplicate, onSetNodeColor,
  onRenameNode,
  onOpenAutoNextSettings,
  onAddEndNode, onRemoveEndNode, onSimulateNode,
  onOpenMediaAudioTool,
  validationIssues: validationIssuesProp, projectIndex,
  treeSearchFocusTrigger = 0,
  selectionRevealRequest = null,
  hoveredNodeId = null,
  onNodeHoverChange,
  showNavigationBadges = true,
  showTreeGuides = true,
}) {
  useTreeTranslation();
  const { activeDropZone, dropOnNode } = useMediaTransfer();
  const [ctxMenu, setCtxMenu] = useState(null);
  const [collapsedIds, setCollapsedIds] = useState(new Set());
  const [hoverScopeParentId, setHoverScopeParentId] = useState(null);
  const [hoverGuide, setHoverGuide] = useState(null);
  const [inlineRename, setInlineRename] = useState(null);
  const shortcutLabels = useShortcutLabels();
  const { merge: onMergeStories, running: mergeRunning } = useStoryMerge({ project });
  const osDropHover = activeDropZone === 'treepanel';

  const {
    searchActive,
    setSearchActive,
    searchTerm,
    setSearchTerm,
    searchInputRef,
    visibleIds,
    matchingIds,
    usedColors,
    selectedColors: selectedSearchColors,
    toggleColor: toggleSearchColor,
    clearSearch,
  } = useTreeSearch({ project, projectIndex, projectType, treeSearchFocusTrigger });

  const isExpanded = useCallback(
    (id) => visibleIds !== null || !collapsedIds.has(id),
    [visibleIds, collapsedIds],
  );
  const treeScrollRef = useRef(null);
  useEffect(() => {
    const tree = treeScrollRef.current;
    if (!tree) return;
    const drop = event => dropOnNode(event.detail);
    tree.addEventListener('media-drop', drop);
    return () => tree.removeEventListener('media-drop', drop);
  }, [dropOnNode]);

  const rootEntries = project.rootEntries ?? [];
  const validationIssues = validationIssuesProp ?? [];

  const allNodes = useMemo(() => {
    const nodes = [{ id: 'root', type: 'root', level: 0 }];
    if (projectType === 'pack') {
      nodes.push(...projectIndex.flatEntries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        level: entry.level,
      })));
      if (hasVisibleEndNode(project)) {
        nodes.push({ id: END_NODE_ID, type: END_NODE_ID, level: 0 });
      }
    }
    return nodes;
  }, [project, projectIndex, projectType]);
  const flatNodes = useMemo(() => {
    if (visibleIds) {
      return allNodes
        .filter(node => node.level === 0 || visibleIds.has(node.id))
        .map(node => node.type === 'menu' && !matchingIds.has(node.id)
          ? { ...node, pathOnly: true }
          : node);
    }
    if (!collapsedIds.size) return allNodes;
    let collapsedLevel = Infinity;
    return allNodes.filter(node => {
      if (node.level > collapsedLevel) return false;
      collapsedLevel = node.type === 'menu' && !isExpanded(node.id) ? node.level : Infinity;
      return true;
    });
  }, [allNodes, collapsedIds, isExpanded, matchingIds, visibleIds]);
  const flatNodeIndexById = useMemo(
    () => new Map(flatNodes.map((node, index) => [node.id, index])),
    [flatNodes],
  );
  const getEntry = useCallback((entryId) => projectIndex.entryById.get(entryId) ?? null, [projectIndex]);
  const getParentId = useCallback((entryId) => projectIndex.parentMenuById.get(entryId) ?? null, [projectIndex]);
  const {
    anchorIdRef,
    callOnSelect,
    handleNodeSelect,
  } = useTreeSelection({
    selectedIds,
    selectedId,
    onSelect,
    onSelectionChange,
    flatNodes,
    flatNodeIndexById,
  });

  const handleToggleExpand = useCallback((id) => {
    // Dossier dans une multi-selection : on applique le meme repli/depli a tous
    // les dossiers selectionnes. L'etat cible suit le dossier sur lequel on clique.
    const targets = selectedIds.has(id) && selectedIds.size > 1
      ? [...selectedIds].filter((sid) => getEntry(sid)?.type === 'menu')
      : [id];
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      const willCollapse = !next.has(id);
      for (const folderId of (targets.length > 0 ? targets : [id])) {
        if (willCollapse) next.add(folderId);
        else next.delete(folderId);
      }
      return next;
    });
  }, [selectedIds, getEntry]);

  const handleNavigationBadgeActivate = useCallback((action) => {
    if (action === 'open-auto-next-settings') onOpenAutoNextSettings?.();
  }, [onOpenAutoNextSettings]);

  const ancestorIds = useMemo(() => {
    const ancestors = new Set();
    for (const id of selectedIds) {
      if (id === 'root' || id === END_NODE_ID) continue;
      let parentId = getParentId(id);
      while (parentId != null) {
        ancestors.add(parentId);
        parentId = getParentId(parentId);
      }
    }
    return ancestors;
  }, [selectedIds, getParentId]);

  const activeScopeParentId = useMemo(() => {
    if (!selectedId || selectedId === 'root' || selectedId === END_NODE_ID) return null;
    return getParentId(selectedId) ?? 'root';
  }, [selectedId, getParentId]);

  const guideScopeIdsById = useMemo(
    () => buildGuideScopeIdsById(projectIndex),
    [projectIndex],
  );

  const clearHoverScope = useCallback(() => {
    setHoverScopeParentId(null);
    setHoverGuide(null);
  }, []);

  const handleStartRename = useCallback((id, type, name) => {
    if (!canInlineRenameTreeNode(type)) return;
    setInlineRename({ id, type, originalName: name ?? '', draftName: name ?? '' });
  }, []);

  const handleRenameChange = useCallback((draftName) => {
    setInlineRename((current) => (current ? { ...current, draftName } : current));
  }, []);

  const handleRenameCancel = useCallback(() => {
    setInlineRename(null);
  }, []);

  const handleRenameCommit = useCallback(() => {
    if (!inlineRename) return;
    const fields = getInlineRenameFields(inlineRename.originalName, inlineRename.draftName);
    setInlineRename(null);
    if (fields) onRenameNode?.(inlineRename.id, inlineRename.type, fields);
  }, [inlineRename, onRenameNode]);

  const handleHoverScope = useCallback((parentScopeId, level, enableScope) => {
    const nextGuide = getNextHoverGuide(parentScopeId, level);
    setHoverGuide((prev) => (
      sameHoverGuide(prev, nextGuide)
        ? prev
        : nextGuide
    ));
    const nextScopeParentId = enableScope ? (parentScopeId ?? null) : null;
    setHoverScopeParentId((prev) => (prev === nextScopeParentId ? prev : nextScopeParentId));
  }, []);

  const { navigationBadgesById, rootNavigationBadges, endNodeNavigationBadges, hasEndNode } = useTreeNavigationBadges({
    project,
    projectIndex,
    projectType,
    showNavigationBadges,
    validationIssues,
  });

  const lastRevealRequestRef = useRef(null);
  useEffect(() => {
    const requestId = selectionRevealRequest?.requestId;
    const targetId = selectionRevealRequest?.id;
    if (!requestId || !targetId || lastRevealRequestRef.current === requestId) return undefined;

    if (visibleIds && targetId !== 'root' && targetId !== END_NODE_ID && !visibleIds.has(targetId)) {
      clearSearch();
    }

    if (targetId !== 'root' && targetId !== END_NODE_ID) {
      setCollapsedIds((current) => {
        const next = new Set(current);
        let changed = false;
        let parentId = getParentId(targetId);
        while (parentId != null) {
          changed = next.delete(parentId) || changed;
          parentId = getParentId(parentId);
        }
        return changed ? next : current;
      });
    }

    let frameId = null;
    let attempts = 0;
    const reveal = () => {
      const host = treeScrollRef.current;
      const target = host
        ? [...host.querySelectorAll('[data-tree-node-id]')]
          .find((node) => node.dataset.treeNodeId === String(targetId))
        : null;
      if (target) {
        lastRevealRequestRef.current = requestId;
        scrollTreeNodeIntoView(target, 'smooth');
        return;
      }
      attempts += 1;
      if (attempts < 3) frameId = requestAnimationFrame(reveal);
      else lastRevealRequestRef.current = requestId;
    };
    frameId = requestAnimationFrame(reveal);
    return () => {
      if (frameId != null) cancelAnimationFrame(frameId);
    };
  }, [clearSearch, getParentId, selectionRevealRequest, visibleIds]);

  useEffect(() => {
    const host = treeScrollRef.current;
    if (!host || !selectedId) return;
    const target = [...host.querySelectorAll('[data-tree-node-id]')]
      .find((node) => node.dataset.treeNodeId === String(selectedId));
    scrollTreeNodeIntoView(target);
  }, [selectedId]);

  const {
    clipboardRef,
    cutIds,
    getTopLevelSelected,
    handleCopy,
    handleCut,
    handlePaste,
    handlePasteMedia,
    handleReplaceAudio,
    deleteSelectedNodes,
  } = useTreeClipboard({
    selectedId,
    selectedIds,
    getEntry,
    getParentId,
    onPasteEntries,
    onCutPasteEntries,
    onBulkDeleteItems,
    onRemoveEndNode,
    onSelectionChange,
    callOnSelect,
  });

  const getContainerEntries = useCallback((containerId) => {
    if (containerId == null) return rootEntries;
    const container = getEntry(containerId);
    return container?.type === 'menu' ? (container.children ?? []) : [];
  }, [getEntry, rootEntries]);

  const {
    activeId,
    dropInfo,
    sensors,
    collisionDetection,
    handleDragStart,
    handleDragMove,
    handleDragEnd,
    handleDragCancel,
  } = useTreeDnd({
    project,
    projectIndex,
    selectedIds,
    flatNodes: allNodes,
    getEntry,
    getParentId,
    getContainerEntries,
    onReorder,
    onMoveToMenu,
  });

  useEffect(() => {
    if (activeId) {
      setHoverScopeParentId(null);
      setHoverGuide(null);
    }
  }, [activeId]);

  function handleKeyDown(e) {
    if (!selectedId) return;
    // Navigation a11y standard — non configurable.
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'Tab') {
      const visibleIndex = flatNodeIndexById.get(selectedId);
      const nodes = visibleIndex === undefined ? allNodes : flatNodes;
      const start = visibleIndex ?? allNodes.findIndex(node => node.id === selectedId);
      if (start < 0) return;
      e.preventDefault();
      const backwards = e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey);
      const step = backwards ? -1 : 1;
      for (let i = start + step; nodes[i]; i += step) {
        const index = flatNodeIndexById.get(nodes[i].id);
        if (index === undefined) continue;
        const target = flatNodes[index];
        if (e.shiftKey && target.pathOnly && target.id !== anchorIdRef.current) continue;
        handleNodeSelect(target.id, e.shiftKey ? e : null);
        break;
      }
      return;
    }

    if (!flatNodeIndexById.has(selectedId) && !allNodes.some(node => node.id === selectedId)) return;
    // Les commandes de sélection, partagées avec le diagramme et le graphe :
    // une touche reconfigurée l'est pour les trois surfaces. Un champ ouvert
    // dans l'arbre — le renommage en place — garde ses frappes.
    if (isEditableTarget(e.target)) return;
    const actionId = findShortcutAction(e, getCurrentShortcuts(), 'selection');
    if (!actionId || projectType !== 'pack') return;
    const entry = getEntry(selectedId);
    // Dupliquer et renommer visent un seul nœud, comme leurs entrées du menu
    // contextuel : sans nœud nommable ou duplicable, la touche reste libre.
    if (actionId === 'selectionDuplicate') {
      if (!onDuplicate || selectedIds.size !== 1 || !DUPLICABLE_TREE_TYPES.includes(entry?.type)) return;
      e.preventDefault();
      onDuplicate(selectedId);
      return;
    }
    if (actionId === 'selectionRename') {
      if (selectedIds.size !== 1 || !entry || !canInlineRenameTreeNode(entry.type)) return;
      e.preventDefault();
      handleStartRename(entry.id, entry.type, entry.name);
      return;
    }
    e.preventDefault();
    if (actionId === 'selectionCopy') handleCopy();
    else if (actionId === 'selectionCut') handleCut();
    else if (actionId === 'selectionPaste') handlePaste();
    else if (actionId === 'selectionDelete') void deleteSelectedNodes();
  }

  const handleContextMenu = useCallback((e, nodeId, nodeType) => {
    e.preventDefault();
    e.stopPropagation();
    if (projectType !== 'pack') return;
    if (!selectedIds.has(nodeId)) {
      // Emettre la selection AVANT callOnSelect : le menu doit refleter le seul
      // noeud vise, pas une ancienne multi (evite une action groupee surprise).
      onSelectionChange?.(new Set([nodeId]));
      anchorIdRef.current = nodeId;
      callOnSelect(nodeId);
    }
    setCtxMenu({ x: e.clientX, y: e.clientY, nodeId, nodeType });
  }, [anchorIdRef, callOnSelect, onSelectionChange, projectType, selectedIds]);

  function renderEntries(entries, level, parentMenu = null, { sortable = true } = {}) {
    const filtered = visibleIds ? entries.filter((e) => visibleIds.has(e.id)) : entries;
    if (!filtered?.length) return null;
    const parentScopeId = parentMenu?.id ?? 'root';
    const content = filtered.map((entry) => (
          <Fragment key={entry.id}>
            <TreeNode
              id={entry.id}
              type={entry.type}
              label={entry.name}
              level={level}
              selected={selectedIds.has(entry.id)}
              hovered={hoveredNodeId === entry.id}
              cut={cutIds.has(entry.id)}
              color={entry.treeColor}
              renaming={inlineRename?.id === entry.id}
              renameValue={inlineRename?.id === entry.id ? inlineRename.draftName : ''}
              onStartRename={canInlineRenameTreeNode(entry.type) ? handleStartRename : undefined}
              onRenameChange={inlineRename?.id === entry.id ? handleRenameChange : undefined}
              onRenameCommit={inlineRename?.id === entry.id ? handleRenameCommit : undefined}
              onRenameCancel={inlineRename?.id === entry.id ? handleRenameCancel : undefined}
              isAncestor={ancestorIds.has(entry.id)}
              isActiveScope={activeScopeParentId === parentScopeId}
              isHoverScope={hoverScopeParentId === parentScopeId}
              isHoverGuide={isEntryInHoverGuide({
                entryId: entry.id,
                level,
                hoverGuide,
                guideScopeIdsById,
              })}
              dragging={!!activeId}
              containerDroppableId={sortable && entry.type === 'menu' ? `container:${entry.id}` : null}
              navigationBadges={navigationBadgesById.get(entry.id) ?? EMPTY_BADGES}
              showNavigationBadgeColumn={showNavigationBadgeColumn}
              expanded={isExpanded(entry.id)}
              onToggleExpand={handleToggleExpand}
              childCount={countDescendants(entry)}
              sortable={sortable}
              dropTarget={resolveDropTargetForNode(entry.id, entry.type, dropInfo)}
              suppressSortAnimation={suppressSortAnimation}
              onSelect={handleNodeSelect}
              onContextMenu={handleContextMenu}
              onNodeHoverChange={onNodeHoverChange}
              hoverGuideScopeIds={guideScopeIdsById.get(entry.id)}
              hoverGuideLevel={hoverGuide?.level ?? null}
              hoverScopeEnabled={sortable && entry.type === 'menu'}
              onHoverScope={sortable ? handleHoverScope : undefined}
            />
            {entry.type === 'menu' && isExpanded(entry.id)
              ? renderEntries(entry.children ?? [], level + 1, entry, { sortable })
              : null}
          </Fragment>
    ));
    return sortable ? (
      <SortableContext items={filtered.map((entry) => entry.id)} strategy={verticalListSortingStrategy}>
        {content}
      </SortableContext>
    ) : content;
  }

  const nightModeActive = !!project.globalOptions?.nightMode;
  const showNavigationBadgeColumn = projectType === 'pack' && showNavigationBadges;

  const prevHasEndNodeRef = useRef(hasEndNode);
  useEffect(() => {
    if (!prevHasEndNodeRef.current && hasEndNode && treeScrollRef.current) {
      treeScrollRef.current.scrollTop = treeScrollRef.current.scrollHeight;
    }
    prevHasEndNodeRef.current = hasEndNode;
  }, [hasEndNode]);

  const activeEntry = activeId ? getEntry(activeId) : null;
  // Garde le dossier survolé stable pendant qu'on vise : on fige la sort-animation
  // dès qu'on survole un dossier (pas seulement une fois "dedans"), pour qu'il ne
  // glisse plus sous le curseur et qu'on déborde moins en avant/après.
  const overEntry = activeId && dropInfo.targetId ? getEntry(dropInfo.targetId) : null;
  const suppressSortAnimation = !!activeId && !dropInfo.isContainer
    && (dropInfo.position === 'inside' || overEntry?.type === 'menu');

  return (
    <>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <div className="tree-shell" data-os-drop-zone="treepanel">
          {projectType === 'pack' && searchActive ? (
            <TreeSearchBar
              searchTerm={searchTerm}
              setSearchTerm={setSearchTerm}
              setSearchActive={setSearchActive}
              inputRef={searchInputRef}
              usedColors={usedColors}
              selectedColors={selectedSearchColors}
              onToggleColor={toggleSearchColor}
              onClearSearch={clearSearch}
            />
          ) : null}
          <div
            ref={treeScrollRef}
            className={`tree${showTreeGuides ? '' : ' tree--no-guides'}`}
            tabIndex={0}
            onPointerDownCapture={(event) => {
              if (event.target.closest('.tree-inline-name-input')) return;
              treeScrollRef.current?.focus({ preventScroll: true });
            }}
            onKeyDown={handleKeyDown}
            onContextMenu={(e) => handleContextMenu(e, 'root', 'root-bg')}
            onPointerLeave={() => {
              clearHoverScope();
              if (hoveredNodeId) onNodeHoverChange?.(hoveredNodeId, false);
            }}
            style={{ outline: 'none' }}
            data-media-node-id="root"
            data-media-node-type="root"
          >
            <TreeNode
              id="root"
              type="root"
              label={projectType === 'pack'
                ? (project.rootName || t("common:status.root.fallback"))
                : (project.projectName || t("common:status.story.fallback"))}
              level={0}
              selected={selectedIds.has('root')}
              hovered={hoveredNodeId === 'root'}
              color={project.treeColor}
              dragging={!!activeId}
              containerDroppableId="container:root"
              navigationBadges={rootNavigationBadges}
              onNavigationBadgeActivate={handleNavigationBadgeActivate}
              showNavigationBadgeColumn={showNavigationBadgeColumn}
              dropTarget={resolveDropTargetForNode('root', 'root', dropInfo)}
              suppressSortAnimation={suppressSortAnimation}
              onSelect={handleNodeSelect}
              onContextMenu={handleContextMenu}
              onNodeHoverChange={onNodeHoverChange}
            />

            {projectType === 'pack' ? renderEntries(rootEntries, 1, null) : null}

            {hasEndNode ? <div className="tree-end-node-sep" /> : null}
            {hasEndNode ? (
              <div
                className="tree-end-node-wrap"
                onContextMenu={(e) => handleContextMenu(e, END_NODE_ID, END_NODE_ID)}
              >
                <TreeNode
                  id={END_NODE_ID}
                  type="end-node"
                  night={nightModeActive}
                  label={nightModeActive ? t('tree:node.end.namedNight', { name: project.endNodeName || t('common:status.end.fallback') }) : project.endNodeName || t('common:status.end.fallback')}
                  level={0}
                  selected={selectedIds.has(END_NODE_ID)}
                  hovered={hoveredNodeId === END_NODE_ID}
                  dragging={false}
                  navigationBadges={showNavigationBadgeColumn ? endNodeNavigationBadges : EMPTY_BADGES}
                  showNavigationBadgeColumn={showNavigationBadgeColumn}
                  onSelect={handleNodeSelect}
                  onContextMenu={handleContextMenu}
                  onNodeHoverChange={onNodeHoverChange}
                />
              </div>
            ) : null}
          </div>

        {osDropHover && (
          <div className="tree-os-drop-overlay">{t("tree:drop.project.hint")}</div>
        )}
        </div>

        <DragOverlay>
          <TreeDragOverlay entry={activeEntry} />
        </DragOverlay>
      </DndContext>

      <StoryMergeNotice />
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          actions={buildTreeContextActions({
            shortcutLabels,
            nodeId: ctxMenu.nodeId,
            nodeType: ctxMenu.nodeType,
            project,
            projectIndex,
            projectType,
            selectedIds,
            getEntry,
            getParentId,
            clipboardRef,
            getTopLevelSelected,
            handleCopy,
            handleCut,
            handlePaste,
            handlePasteMedia,
            handleReplaceAudio,
            callOnSelect,
            onSelectionChange,
            onAddMenu,
            onAddStory,
            onImportFolder,
            onAddEndNode,
            onRemoveEndNode,
            onDemoteRootToMenu,
            onSetMenuAsRoot,
            onSimulateZip,
            onUnpackZip,
            onSimulateNode,
            onMoveToMenu,
            onDuplicate,
            onDeleteMenu,
            onDeleteItem,
            onBulkDeleteItems,
            onBulkUpdateItems,
            onSetNodeColor,
            onOpenMediaAudioTool,
            onMergeStories,
            mergeRunning,
            closeContextMenu: () => setCtxMenu(null),
          })}
        />
      )}
    </>
  );
}
