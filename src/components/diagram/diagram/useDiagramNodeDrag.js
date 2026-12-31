import { useCallback, useEffect, useRef, useState } from 'react';
import { findParentMenuId } from '../../../store/projectModel';
import {
  filterTopLevelSelectedIds,
  getMoveEntryToContainerStatus,
} from '../../tree/treeOperations';
import { DRAG_START_DISTANCE } from '../flowDiagramLayout';

function planDrop(project, index, selected, activeId, containerId) {
  const candidates = selected?.has(activeId) && selected.size > 1
    ? index.flatEntries.filter(entry => selected.has(entry.id)).map(entry => entry.id)
    : [activeId];
  const parentOf = id => findParentMenuId(project, id, index);
  const ids = filterTopLevelSelectedIds(candidates, parentOf)
    .filter(id => parentOf(id) !== containerId);
  for (const id of ids) {
    const status = getMoveEntryToContainerStatus(project, index, id, containerId);
    if (!status.allowed) return { ids, reason: status.reason };
  }
  return { ids, reason: null };
}

export function useDiagramNodeDrag({
  project,
  projectIndex,
  selectedIds,
  onMoveToMenu,
  onSelect,
  onSelectionChange,
  onDragSelect,
}) {
  const [draggingId, setDraggingId] = useState(null);
  const [dragOverContainerId, setDragOverContainerId] = useState(undefined);
  const [dragBlockedReason, setDragBlockedReason] = useState(null);
  const [dragPointerId, setDragPointerId] = useState(null);
  const [dragPointer, setDragPointer] = useState(null);
  const projectRef = useRef(project);
  const projectIndexRef = useRef(projectIndex);
  const selectedIdsRef = useRef(selectedIds);
  const onMoveToMenuRef = useRef(onMoveToMenu);
  const onSelectRef = useRef(onSelect);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onDragSelectRef = useRef(onDragSelect);
  const draggingIdRef = useRef(null);
  const dragStartRef = useRef({ pointerId: null, entryId: null, startX: 0, startY: 0 });
  const dragPointerRef = useRef({ pointerId: null, x: 0, y: 0 });

  projectRef.current = project;
  projectIndexRef.current = projectIndex;
  selectedIdsRef.current = selectedIds;
  onMoveToMenuRef.current = onMoveToMenu;
  onSelectRef.current = onSelect;
  onSelectionChangeRef.current = onSelectionChange;
  onDragSelectRef.current = onDragSelect;

  useEffect(() => {
    draggingIdRef.current = draggingId;
  }, [draggingId]);

  const clearDragState = useCallback(() => {
    draggingIdRef.current = null;
    dragStartRef.current = { pointerId: null, entryId: null, startX: 0, startY: 0 };
    dragPointerRef.current = { pointerId: null, x: 0, y: 0 };
    setDragPointerId(null);
    setDraggingId(null);
    setDragOverContainerId(undefined);
    setDragBlockedReason(null);
    setDragPointer(null);
  }, []);

  useEffect(() => {
    if (dragPointerId == null) return undefined;

    let lastDrop;
    function getDropPlan(activeId, containerId) {
      const snapshot = projectRef.current;
      const index = projectIndexRef.current;
      const selected = selectedIdsRef.current;
      if (lastDrop && lastDrop.activeId === activeId && lastDrop.containerId === containerId
        && lastDrop.snapshot === snapshot && lastDrop.index === index && lastDrop.selected === selected) {
        return lastDrop.plan;
      }
      const plan = planDrop(snapshot, index, selected, activeId, containerId);
      lastDrop = { activeId, containerId, snapshot, index, selected, plan };
      return plan;
    }

    function updateDropTarget(clientX, clientY, activeId) {
      const hit = document.elementFromPoint(clientX, clientY);
      const dropNode = hit?.closest?.('[data-fd-drop-container]');
      if (!dropNode) {
        lastDrop = undefined;
        setDragOverContainerId(undefined);
        setDragBlockedReason(null);
        return;
      }
      const rawId = dropNode.getAttribute('data-fd-drop-container');
      const containerId = rawId === 'root' ? null : rawId;
      const { ids, reason } = getDropPlan(activeId, containerId);
      const blocked = reason === 'VALIDATION_MENU_DEPTH_LIMIT' || reason === 'menu_cycle';
      setDragOverContainerId(ids.length && (!reason || blocked) ? containerId : undefined);
      setDragBlockedReason(blocked ? reason : null);
    }

    function handleWindowPointerMove(event) {
      if (event.pointerId !== dragStartRef.current.pointerId) return;
      const activeId = draggingIdRef.current ?? dragStartRef.current.entryId;
      if (!activeId) return;

      if (!draggingIdRef.current) {
        const deltaX = event.clientX - dragStartRef.current.startX;
        const deltaY = event.clientY - dragStartRef.current.startY;
        if (Math.hypot(deltaX, deltaY) < DRAG_START_DISTANCE) return;
        draggingIdRef.current = dragStartRef.current.entryId;
        setDraggingId(dragStartRef.current.entryId);
      }

      dragPointerRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      setDragPointer({ x: event.clientX, y: event.clientY });
      updateDropTarget(event.clientX, event.clientY, activeId);
      event.preventDefault();
    }

    function handleWindowPointerUp(event) {
      if (event.pointerId !== dragStartRef.current.pointerId) return;
      const activeId = draggingIdRef.current;
      if (activeId && lastDrop) {
        const { containerId } = lastDrop;
        const { ids, reason } = getDropPlan(activeId, containerId);
        const onlyTarget = ids.length === 1 && ids[0] === containerId;
        const cycle = reason === 'menu_cycle' && !onlyTarget;
        if (ids.length && activeId !== containerId && (!reason || reason === 'VALIDATION_MENU_DEPTH_LIMIT' || cycle)) {
          onMoveToMenuRef.current?.(ids, null, containerId);
          if (!reason) onSelectRef.current?.(activeId);
        }
      }
      clearDragState();
      event.preventDefault();
    }

    function handleWindowPointerCancel(event) {
      if (event.pointerId !== dragStartRef.current.pointerId) return;
      clearDragState();
    }

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerCancel);

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerCancel);
    };
  }, [clearDragState, dragPointerId]);

  const handleDragPointerDown = useCallback((event, entryId) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    dragStartRef.current = {
      pointerId: event.pointerId,
      entryId,
      startX: event.clientX,
      startY: event.clientY,
    };
    dragPointerRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setDragPointerId(event.pointerId);
    // Ctrl/Maj + clic : la sélection change au relâchement, dans le clic de la vignette.
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const currentIds = selectedIdsRef.current;
    if (currentIds?.has(entryId) && currentIds?.size > 1) {
      onSelectionChangeRef.current?.(currentIds);
    }
    onDragSelectRef.current?.(entryId);
  }, []);

  return {
    draggingId,
    dragOverContainerId,
    dragBlockedReason,
    dragPointer,
    handleDragPointerDown,
  };
}
