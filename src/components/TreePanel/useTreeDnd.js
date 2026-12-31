// Hook : encapsule toute la machinerie dnd-kit du TreePanel (sensors,
// détection de collision, position de drop calculée, gestionnaires drag start /
// move / end / cancel). Extrait de TreePanel.jsx.

import { useCallback, useRef, useState } from 'react';
import {
  PointerSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  buildTopLevelMovePlan,
  wouldCreateMenuCycle,
} from '../tree/treeOperations';
import { validateMenuDepthMove } from '../../store/projectModel/menuDepth.js';

const EMPTY_DROP_INFO = {
  targetId: null,
  position: 'inside',
  isContainer: false,
  invalidReason: null,
};

export function useTreeDnd({
  project,
  projectIndex,
  selectedIds,
  flatNodes,
  getEntry,
  getParentId,
  getContainerEntries,
  onReorder,
  onMoveToMenu,
}) {
  const [activeId, setActiveId] = useState(null);
  const [dropInfo, setDropInfo] = useState(EMPTY_DROP_INFO);
  const dropInfoRef = useRef(EMPTY_DROP_INFO);
  // Dernière position connue du curseur (coords client), capturée pendant le
  // drag. Sert à calculer avant/après/dedans par rapport au curseur plutôt
  // qu'au centre de l'élément tiré — ciblage bien plus prévisible.
  const pointerRef = useRef(null);
  const outsideRef = useRef(false);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const collisionDetection = useCallback((args) => {
    pointerRef.current = args.pointerCoordinates ?? null;
    const pointerHits = pointerWithin(args);
    outsideRef.current = Boolean(args.pointerCoordinates) && pointerHits.length === 0;
    return pointerHits.length > 0 ? pointerHits : closestCenter(args);
  }, []);

  // Compute drop position (before / after / inside) from active rect vs hovered rect.
  // Menus : top 18% (max 6px) -> before, bottom 18% -> after, middle -> inside.
  // Stories / zip : top half -> before, bottom half -> after.
  const computeDropInfo = useCallback((over, activeRect) => {
    if (!over) return EMPTY_DROP_INFO;

    const overData = over.data.current;
    if (overData?.kind === 'container') {
      return { targetId: overData.containerId, position: 'inside', isContainer: true };
    }

    const targetId = String(over.id);
    if (targetId === 'root') {
      return { targetId: null, position: 'inside', isContainer: true };
    }

    const entry = getEntry(targetId);
    const overRect = over.rect;
    if (!overRect || !activeRect) {
      return { targetId, position: 'inside', isContainer: false };
    }

    // Référence verticale : le curseur si on l'a (ciblage intuitif), sinon le
    // centre de l'élément tiré (drag clavier, etc.).
    const pointerY = pointerRef.current?.y;
    const refY = Number.isFinite(pointerY) ? pointerY : activeRect.top + activeRect.height / 2;

    if (entry?.type === 'menu') {
      const zone = Math.min(overRect.height * 0.18, 6);
      const relativeY = refY - overRect.top;
      if (relativeY < zone) return { targetId, position: 'before', isContainer: false };
      if (relativeY > overRect.height - zone) return { targetId, position: 'after', isContainer: false };
      return { targetId, position: 'inside', isContainer: false };
    }

    const overMidY = overRect.top + overRect.height / 2;
    return { targetId, position: refY < overMidY ? 'before' : 'after', isContainer: false };
  }, [getEntry]);

  const getCandidateIds = useCallback((activeEntryId) => (
    selectedIds.size > 1 && selectedIds.has(activeEntryId)
      ? flatNodes.map((node) => node.id).filter((id) => id !== 'root' && selectedIds.has(id))
      : [activeEntryId]
  ), [flatNodes, selectedIds]);

  const getTargetContainerId = useCallback((info) => {
    if (!info || info.isContainer) return info?.targetId ?? null;
    if (info.position === 'inside') {
      const targetEntry = info.targetId ? getEntry(info.targetId) : null;
      return targetEntry?.type === 'menu'
        ? targetEntry.id
        : getParentId(info.targetId);
    }
    return getParentId(info.targetId) ?? null;
  }, [getEntry, getParentId]);

  const withDropValidity = useCallback((info, activeEntryId) => {
    if (!info || !activeEntryId) return info ?? EMPTY_DROP_INFO;
    const targetContainerId = getTargetContainerId(info);
    const candidateIds = getCandidateIds(activeEntryId);
    const idsToMove = buildTopLevelMovePlan(candidateIds, getParentId, (id) => {
      const entry = getEntry(id);
      return entry && !wouldCreateMenuCycle(entry, targetContainerId, projectIndex);
    });
    if (idsToMove.length === 0) return { ...info, invalidReason: 'menu_cycle' };
    const depth = validateMenuDepthMove(project, idsToMove, targetContainerId, projectIndex);
    return { ...info, invalidReason: depth.allowed ? null : depth.code };
  }, [getCandidateIds, getEntry, getParentId, getTargetContainerId, project, projectIndex]);

  const handleDragStart = useCallback((event) => {
    outsideRef.current = false;
    setActiveId(event.active.id);
  }, []);

  const handleDragMove = useCallback((event) => {
    const { active, over } = event;
    const newInfo = over
      ? withDropValidity(computeDropInfo(over, active.rect.current?.translated ?? null), active.id)
      : EMPTY_DROP_INFO;
    const prev = dropInfoRef.current;
    if (prev.targetId !== newInfo.targetId
      || prev.position !== newInfo.position
      || prev.isContainer !== newInfo.isContainer
      || prev.invalidReason !== newInfo.invalidReason) {
      dropInfoRef.current = newInfo;
      setDropInfo(newInfo);
    }
  }, [computeDropInfo, withDropValidity]);

  const handleDragCancel = useCallback(() => {
    setActiveId(null);
    dropInfoRef.current = EMPTY_DROP_INFO;
    setDropInfo(EMPTY_DROP_INFO);
  }, []);

  const handleDragEnd = useCallback((event) => {
    const { active, over } = event;
    const finalDropInfo = over
      ? withDropValidity(computeDropInfo(over, active.rect.current?.translated ?? null), active.id)
      : null;

    setActiveId(null);
    dropInfoRef.current = EMPTY_DROP_INFO;
    setDropInfo(EMPTY_DROP_INFO);

    if (!over || active.id === over.id) return;
    const activeEntry = getEntry(active.id);
    if (!activeEntry) return;

    let targetContainerId;
    let anchorId;
    let insertPosition;

    if (!finalDropInfo || finalDropInfo.isContainer) {
      targetContainerId = finalDropInfo?.targetId ?? null;
      anchorId = null;
      insertPosition = 'inside';
    } else if (finalDropInfo.position === 'inside') {
      const targetEntry = finalDropInfo.targetId ? getEntry(finalDropInfo.targetId) : null;
      targetContainerId = targetEntry?.type === 'menu'
        ? targetEntry.id
        : getParentId(finalDropInfo.targetId);
      anchorId = null;
      insertPosition = 'inside';
    } else {
      anchorId = finalDropInfo.targetId;
      if (anchorId === active.id) return;
      targetContainerId = getParentId(anchorId) ?? null;
      insertPosition = finalDropInfo.position;
    }

    const candidateIds = getCandidateIds(active.id);
    let cycleId;
    const idsToMove = buildTopLevelMovePlan(candidateIds, getParentId, (id) => {
      const entry = getEntry(id);
      if (!entry) return false;
      if (!wouldCreateMenuCycle(entry, targetContainerId, projectIndex)) return true;
      cycleId = id;
      return false;
    });
    if (idsToMove.length === 0) {
      // closestCenter can still point to a row outside the tree.
      if (cycleId && active.id !== targetContainerId && !outsideRef.current) {
        onMoveToMenu(cycleId, null, targetContainerId);
      }
      return;
    }

    if (finalDropInfo.invalidReason === 'VALIDATION_MENU_DEPTH_LIMIT') {
      // Le store refait le calcul et émet le message partagé, sans mutation.
      onMoveToMenu(idsToMove, null, targetContainerId);
      return;
    }

    const moveIdSet = new Set(idsToMove);
    const fromContainerId = getParentId(idsToMove[0]);
    const allFromSameContainer = idsToMove.every((id) => getParentId(id) === fromContainerId);

    // Même dossier : on retire les éléments déplacés, puis on les insère avant
    // ou après l'ancre parmi ceux qui restent — l'indice de l'ancre n'est donc
    // pas décalé quand on descend un élément (un seul ou une sélection).
    if (allFromSameContainer && fromContainerId === targetContainerId) {
      if (!anchorId || moveIdSet.has(anchorId)) return;
      const items = getContainerEntries(fromContainerId);
      const selectedInOrder = items.filter((item) => moveIdSet.has(item.id));
      if (selectedInOrder.length !== idsToMove.length) return;
      const rest = items.filter((item) => !moveIdSet.has(item.id));
      const anchorIdx = rest.findIndex((item) => item.id === anchorId);
      if (anchorIdx === -1) return;
      const insertIdx = insertPosition === 'after' ? anchorIdx + 1 : anchorIdx;
      const nextItems = [
        ...rest.slice(0, insertIdx),
        ...selectedInOrder,
        ...rest.slice(insertIdx),
      ];
      if (nextItems.every((item, index) => item.id === items[index].id)) return;
      onReorder(fromContainerId, nextItems);
      return;
    }

    // Autre dossier : avant/après l'ancre si le trait en montre une, sinon à
    // la fin du dossier visé (dépôt sur le dossier).
    const useAnchor = Boolean(anchorId) && insertPosition !== 'inside';
    onMoveToMenu(
      idsToMove.length === 1 ? idsToMove[0] : idsToMove,
      idsToMove.length === 1 ? getParentId(idsToMove[0]) : null,
      targetContainerId,
      useAnchor ? anchorId : null,
      useAnchor ? insertPosition : 'inside',
    );
  }, [
    computeDropInfo,
    flatNodes,
    getCandidateIds,
    getContainerEntries,
    getEntry,
    getParentId,
    onMoveToMenu,
    onReorder,
    projectIndex,
    selectedIds,
    withDropValidity,
  ]);

  return {
    activeId,
    dropInfo,
    sensors,
    collisionDetection,
    handleDragStart,
    handleDragMove,
    handleDragEnd,
    handleDragCancel,
  };
}
