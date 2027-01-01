import { NotificationToast } from '../common/NotificationToast.jsx';
import { lazy, Suspense, useMemo, useState, useRef, useEffect, useCallback } from 'react';
import { getIntlLocale } from '../../i18n/language.js';
import { presentMedia, translateMedia } from '../../i18n/mediaPresentation.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { collectMediaLibrary, compareMediaNames } from '../../store/mediaLibrary';
import { useProjectContext } from '../../store/ProjectContext';
import { createMediaTagLookup } from '../../store/mediaTags';
import { audioClipboard } from '../../store/fieldClipboard';
import { useMediaMetadata } from '../../hooks/useMediaMetadata';
import { UserMessage } from '../common/UserMessage.jsx';
import { Copy, Scissors, FolderInput, Trash2, ListMusic, Download, Search } from '../icons/LucideLocal';
import { findShortcutAction, getCurrentShortcuts } from '../../store/keyboardShortcuts';
import { normalizeSearchText } from '../../utils/frenchText';
import { surfaceShortcutsSuspended } from '../../utils/shortcutTarget';
import { isModalSurfaceOpen } from '../../utils/modalSurfaces';
import { useMediaTransfer } from '../../store/MediaTransferContext';
import { invoke } from '@tauri-apps/api/core';
import { isDeletableWorkspaceMediaPath } from '../../store/workspaceDirs';
import { ContextMenu } from '../TreePanel/ContextMenu';
import { MediaExplorerActions } from './MediaExplorerActions';
import { MediaExplorerContent } from './MediaExplorerContent';
import { MediaPopover } from './MediaPopover';
import { quickLookNeighbour, tileDoubleClickAction } from './quickListen';
import { useAudioWorkshopLauncher } from '../AudioWorkshop/useAudioWorkshopLauncher';
import { MediaDeleteDialog } from './MediaDeleteDialog';
import { SoundTrimDialog } from '../AudioWorkshop/SoundTrimDialog.jsx';
import { MediaSelectionBar } from './MediaSelectionBar';
import { pathKey } from '../../utils/fileUtils';
import { tagStyle } from './helpers';
import { colsToGrid, useColumnWidths } from './useColumnWidths';
import { useMediaImageEdit } from './useMediaImageEdit';
import './MediaExplorer.css';
import { canRenameMedia } from '../../store/renameMedia.js';
import { MediaRenameDialog } from './MediaRenameDialog';
import { AssociatePopover } from '../common/AssociatePopover.jsx';
import { SEARCH_INPUT_PROPS } from '../common/searchInputProps.js';
import { attemptAssociation } from '../AudioWorkshop/fieldPublish.js';
import { mediaUsageLabel, projectMediaUsages } from './usageLabel.js';
import { revealUsageField } from './usageTarget.js';

const AudioWorkshop = lazy(() => import('../AudioWorkshop/AudioWorkshop')
  .then((m) => ({ default: m.AudioWorkshop })));
const ImageEditorModal = lazy(() => import('../ImageEditorModal/ImageEditorModal')
  .then((m) => ({ default: m.ImageEditorModal })));
const ASSOCIATE_MODE = 'associate';

// Clés résolues à l'affichage, pour suivre la langue active.
const FILTERS = [
  { id: 'all', labelKey: 'media:explorer.filter.all' },
  { id: 'image', labelKey: 'media:explorer.filter.images' },
  { id: 'audio', labelKey: 'media:explorer.filter.audio' },
  { id: 'zip', labelKey: 'media:explorer.filter.zip' },
  { id: 'ai', labelKey: 'media:explorer.filter.ai' },
  { id: 'imported', labelKey: 'media:explorer.filter.imported' },
  { id: 'recorded', labelKey: 'media:explorer.filter.recorded' },
  { id: 'unused', labelKey: 'media:explorer.filter.unused' },
];


export function MediaExplorer({
  project,
  projectEpoch,
  statusByPath,
  sdJobs,
  xttsJobs,
  extraPaths,
  advancedMediaUsages = null,
  onImportStories,
  onImportMedia,
  onImportMediaFolder,
  onSelectNode: selectNode,
  onRevealGraphNode: revealGraphNode,
  mediaTags = {},
  onAddMediaTag,
  onRemoveMediaTag,
  onDeleteMedia,
  onRenameMedia,
  onMediaCatalogChanged,
  workspaceDir = '',
  projectName = '',
  onMediaCreated,
  mediaToolRequest = null,
  onAcknowledgeMediaToolRequest,
  onInvalidateMediaToolRequest,
  onValidateMediaToolRequest,
  pendingMediaReveal = null,
  onMediaRevealConsumed,
}) {
  const { t, language } = useMediaTranslation();
  const [operationNotice, setOperationNotice] = useState(null);
  const { activeDropZone, dropOnNode, graphMediaTarget } = useMediaTransfer();
  const [activeFilters, setActiveFilters] = useState(() => new Set());
  const [view, setView] = useState('list');
  const osDropHover = activeDropZone === 'mediaexplorer';
  const [query, setQuery] = useState('');
  const [activeTags, setActiveTags] = useState(() => new Set());
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('asc');
  const [bulkTag, setBulkTag] = useState('');
  const [bulkTagOpen, setBulkTagOpen] = useState(false);
  const [creationNotice, setCreationNotice] = useState(null);
  const [pendingSelectPaths, setPendingSelectPaths] = useState([]);
  const [pendingRevealMediaId, setPendingRevealMediaId] = useState('');
  const { getMeta, markForProbe } = useMediaMetadata();

  const [bgCtxMenu, setBgCtxMenu] = useState(null);
  const [renameItem, setRenameItem] = useState(null);
  const [deleteConfirm, setDeleteConfirm] = useState(null);
  const [deleteDisk, setDeleteDisk] = useState(false);

  const imageEdit = useMediaImageEdit({
    workspaceDir,
    mediaTags,
    onAddMediaTag,
    onMediaCreated,
    onCreated: (path) => {
      setPendingSelectPaths([path]);
      setActivePopover(null);
    },
  });

  const { colWidths, visibleCols, toggleCol, startResize } = useColumnWidths({
    sortCol,
    onSortColReset: () => setSortCol(null),
  });
  const headerRef = useRef(null);
  const listScrollRef = useRef(null);
  const containerRef = useRef(null);
  const searchInputRef = useRef(null);
  const firstClickId = useRef(null);
  const lastSelectedIdRef = useRef(null);

  // Popover state — lifted here so arrow-key navigation can move between tiles.
  const [popover, setActivePopover] = useState(null); // { id, rect } | null
  const workshop = useAudioWorkshopLauncher({
    onInvalidateMediaToolRequest, setCreationNotice, setPendingSelectPaths, setActivePopover, getMeta,
  });

  function openPopoverAt(idx) {
    const el = containerRef.current?.querySelector(`[data-tile-idx="${idx}"]`);
    const rect = el?.getBoundingClientRect() ?? null;
    el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    el?.focus();
    setActivePopover(rect ? { id: sortedVisible[idx].id, rect } : null);
  }

  // Double clic (#15) : un son s'ouvre dans l'atelier (source, montage vide) ; une image garde son aperçu.
  function openTileAt(idx) {
    const item = sortedVisible[idx];
    if (!item) return;
    if (tileDoubleClickAction(item) === 'workshop') workshop.openWorkshop(item);
    else openPopoverAt(idx);
  }

  // The selection bar can move a different row or the header under the pointer.
  function captureClick(event) {
    if (event.detail === 2 && firstClickId.current != null) {
      event.stopPropagation();
      return;
    }
    firstClickId.current = null;
  }

  function captureDoubleClick(event) {
    if (firstClickId.current == null) return;
    event.stopPropagation();
    const id = firstClickId.current;
    firstClickId.current = null;
    openTileAt(sortedVisible.findIndex(item => item.id === id));
  }

  // Flèche dans l'aperçu : il passe au son voisin (D4) et la sélection le suit.
  function handleNavigate(delta) {
    if (delta === null) { setActivePopover(null); return; }
    if (!activePopover) return;
    const next = quickLookNeighbour(sortedVisible, activePopover.idx, delta);
    if (next === activePopover.idx) return;
    const el = containerRef.current?.querySelector(`[data-tile-idx="${next}"]`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    el?.focus();
    lastSelectedIdRef.current = sortedVisible[next].id;
    setSelectedIds(new Set([sortedVisible[next].id]));
    setActivePopover({ id: sortedVisible[next].id, rect: el?.getBoundingClientRect() ?? activePopover.rect });
  }

  const gridCols = colsToGrid(colWidths, visibleCols);

  // Sources des recettes des sons produits encore employés : jamais « non utilisées » (le montage s'en sert).
  const projectContext = useProjectContext();
  const readRecipes = projectContext?.readAudioRecipes;
  const [trim, setTrim] = useState(null);
  const [association, setAssociation] = useState(null);
  const [associationNotice, setAssociationNotice] = useState(null);
  const [associationFailed, setAssociationFailed] = useState(false);

  const layerOpen = Boolean(popover || renameItem || deleteConfirm
    || workshop.session || imageEdit.editSession || trim || association);
  const hadLayer = useRef(false);
  useEffect(() => {
    // The focused control can still be mounted during effect cleanup.
    if (hadLayer.current && !layerOpen && document.activeElement === document.body && !isModalSurfaceOpen()) {
      containerRef.current?.focus({ preventScroll: true });
    }
    hadLayer.current = layerOpen;
  }, [layerOpen]);

  function usageNavigation(navigate) {
    return navigate && ((target) => {
      hadLayer.current = false;
      return navigate(target);
    });
  }
  const onSelectNode = usageNavigation(selectNode);
  const onRevealGraphNode = usageNavigation(revealGraphNode);

  // Les avis d'un projet ne passent pas au suivant, même si la médiathèque reste montée.
  useEffect(() => {
    setAssociation(null); setAssociationNotice(null); setAssociationFailed(false);
    setOperationNotice(null); setCreationNotice(null); imageEdit.closeRefusal();
  }, [projectEpoch]);
  function openAssociation(item, point, mode = 'usage') {
    setActivePopover(null);
    setAssociation({ ...point, mode, name: item.name, item, usageKnown: item.usageKnown, epoch: projectContext?.readWorkEpoch?.(),
      usages: projectMediaUsages(item).map(usage => ({ ...usage, label: mediaUsageLabel({ ...item, usages: [usage], projectUsedCount: 1 }) })),
      targets: item.exists ? projectContext?.readMediaFieldTargets?.({
        kind: item.kind, mediaPath: item.path,
        ...(graphMediaTarget ? { selectedId: graphMediaTarget.uuid } : {}),
      }) ?? [] : [],
    });
  }
  async function pickAssociation(target) {
    const current = association;
    setAssociation(null);
    const { ok } = await attemptAssociation(projectContext?.assignMediaToField, target, current.item.path);
    if (projectContext?.readWorkEpoch?.() !== current.epoch) return;
    setAssociationFailed(!ok);
    if (!ok) { setAssociationNotice(null); return; }
    setAssociationNotice({ key: target.current ? 'media:explorer.usage.replaced' : 'media:explorer.usage.assigned', params: { name: target.storyName } });
  }
  const recipeTable = readRecipes?.();
  const items = useMemo(
    () => {
      const recipeKeys = new Set(Object.keys(recipeTable ?? {}).map(pathKey));
      return collectMediaLibrary({
        project, statusByPath, sdJobs, xttsJobs, extraPaths,
        advancedUsages: advancedMediaUsages,
        audioRecipes: recipeTable,
      }).map((item) => ({ ...item, hasRecipe: recipeKeys.has(pathKey(item.path)) }));
    },
    // La langue recalcule les libellés de repli des usages, sans toucher au projet.
    [project, statusByPath, sdJobs, xttsJobs, extraPaths, advancedMediaUsages, language, recipeTable],
  );

  useEffect(() => {
    if (!mediaToolRequest || mediaToolRequest.status !== 'pending') return;
    const validation = onValidateMediaToolRequest?.(mediaToolRequest);
    if (validation && !validation.valid) {
      onInvalidateMediaToolRequest?.(mediaToolRequest.requestId);
      return;
    }
    const catalogItems = mediaToolRequest.sourcePaths.map((sourcePath) => (
      items.find((candidate) => pathKey(candidate.path) === pathKey(sourcePath)) ?? null
    ));
    if (catalogItems.some((item) => !item)) return;
    const requestedItems = catalogItems.map((item, index) => ({
      ...item,
      id: mediaToolRequest.entryIds[index],
    }));

    setCreationNotice(null);
    setActivePopover(null);
    setQuery('');
    setActiveFilters(new Set(['audio']));
    setActiveTags(new Set());
    setSelectedIds(new Set(catalogItems.map((item) => item.id)));
    setPendingRevealMediaId(catalogItems[0]?.id ?? '');
    if (mediaToolRequest.tool === 'split') {
      workshop.openWorkshopForRequest(mediaToolRequest, requestedItems[0]);
    } else {
      workshop.openAssemblyWorkshop(requestedItems, { request: mediaToolRequest, projectName });
    }
    onAcknowledgeMediaToolRequest?.(mediaToolRequest.requestId);
  }, [
    items,
    mediaToolRequest,
    onAcknowledgeMediaToolRequest,
    onInvalidateMediaToolRequest,
    onValidateMediaToolRequest,
  ]);

  // Les étiquettes sont indexées par chemin, et un même fichier peut être
  // désigné sous deux formes : les champs médias racines portent des antislashs
  // sous Windows quand les chemins résolus portent des `/`. Un accès direct
  // `mediaTags[item.path]` perdait donc les étiquettes du média de couverture,
  // sur cette plateforme seulement. Le lecteur compare par `pathKey`.
  const tagsOf = useMemo(() => createMediaTagLookup(mediaTags), [mediaTags]);

  // All tags that appear on at least one item in the library
  const allTags = useMemo(() => {
    const set = new Set();
    for (const item of items) {
      for (const t of tagsOf(item.path)) set.add(t);
    }
    return [...set].sort();
  }, [items, tagsOf]);

  const counts = useMemo(() => ({
    all:      items.length,
    image:    items.filter((i) => i.kind === 'image').length,
    audio:    items.filter((i) => i.kind === 'audio').length,
    zip:      items.filter((i) => i.kind === 'archive').length,
    ai:       items.filter((i) => i.origin === 'ai').length,
    imported: items.filter((i) => i.origin === 'imported').length,
    recorded: items.filter((i) => i.origin === 'recorded').length,
    unused:   items.filter((i) => !i.inProject && !i.recipeSource).length,
  }), [items]);

  const normalizedQuery = normalizeSearchText(query).trim();
  // Recalculés seulement quand leurs entrées changent, pas à chaque clic de sélection.
  const visible = useMemo(() => items.filter((item) => {
    const kindFilters = [
      activeFilters.has('image') ? 'image' : null,
      activeFilters.has('audio') ? 'audio' : null,
      activeFilters.has('zip') ? 'archive' : null,
    ].filter(Boolean);
    if (kindFilters.length > 0 && !kindFilters.includes(item.kind)) return false;

    const originFilters = [
      activeFilters.has('ai') ? 'ai' : null,
      activeFilters.has('imported') ? 'imported' : null,
      activeFilters.has('recorded') ? 'recorded' : null,
    ].filter(Boolean);
    if (originFilters.length > 0 && !originFilters.includes(item.origin)) return false;

    if (activeFilters.has('unused') && (item.inProject || item.recipeSource)) return false;

    if (activeTags.size > 0) {
      const itemTagList = tagsOf(item.path);
      for (const t of activeTags) {
        if (!itemTagList.includes(t)) return false;
      }
    }
    if (!normalizedQuery) return true;
    const haystack = `${item.name} ${item.path} ${item.usages.map((u) => u.label).join(' ')}`;
    return normalizeSearchText(haystack).includes(normalizedQuery);
  }), [items, activeFilters, activeTags, tagsOf, normalizedQuery]);

  function handleSortClick(i) {
    if (sortCol === i) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortCol(i);
      setSortDir('asc');
    }
  }

  const sortedVisible = useMemo(() => (sortCol === null ? visible : [...visible].sort((a, b) => {
    const dir = sortDir === 'asc' ? 1 : -1;
    switch (sortCol) {
      case 'name':  return dir * compareMediaNames(a.name, b.name);
      case 'usage': return dir * (a.usedCount - b.usedCount);
      case 'size':  { const sa = getMeta(a.path)?.size_bytes ?? -1; const sb = getMeta(b.path)?.size_bytes ?? -1; return dir * (sa - sb); }
      case 'dim': {
        const da = (getMeta(a.path)?.width ?? 0) * (getMeta(a.path)?.height ?? 0);
        const db = (getMeta(b.path)?.width ?? 0) * (getMeta(b.path)?.height ?? 0);
        return dir * (da - db);
      }
      case 'dur': { const da = getMeta(a.path)?.duration_secs ?? -1; const db = getMeta(b.path)?.duration_secs ?? -1; return dir * (da - db); }
      case 'fmt':   return dir * (a.ext ?? '').localeCompare(b.ext ?? '', undefined, { sensitivity: 'base' });
      case 'date':  { const da = getMeta(a.path)?.modified_at ?? 0; const db = getMeta(b.path)?.modified_at ?? 0; return dir * (da - db); }
      case 'path':  return dir * compareMediaNames(a.path, b.path);
      case 'tags':  { const ta = tagsOf(a.path).join(','); const tb = tagsOf(b.path).join(','); return dir * ta.localeCompare(tb, getIntlLocale(), { sensitivity: 'base' }); }
      default:      return 0;
    }
  })), [visible, sortCol, sortDir, getMeta, tagsOf]);

  const activePopover = popover && {
    rect: popover.rect,
    idx: sortedVisible.findIndex(item => item.id === popover.id),
  };
  const previewItem = popover && (sortedVisible[activePopover.idx] ?? items.find(item => item.id === popover.id));
  useEffect(() => {
    if (popover && !previewItem) setActivePopover(null);
  }, [popover, previewItem]);

  const visibleSelectedItems = visible.filter((item) => selectedIds.has(item.id));
  const selectedAudioItems = sortedVisible.filter((item) => selectedIds.has(item.id) && item.kind === 'audio' && item.exists);
  const selectedCount = visibleSelectedItems.length;
  const selectedGraphMedia = selectedCount === 1 && visibleSelectedItems[0]?.exists
    && ['audio', 'image'].includes(visibleSelectedItems[0].kind)
    ? visibleSelectedItems[0] : null;

  async function assignSelectedToGraph() {
    setOperationNotice(null);
    if (!selectedGraphMedia || !graphMediaTarget) return;
    try {
      await graphMediaTarget.assign({ kind: selectedGraphMedia.kind, path: selectedGraphMedia.path });
    } catch (error) {
      setOperationNotice({
        get title() { return translateMedia('media:explorer.assign.error'); },
        message: error,
      });
    }
  }

  const isEmpty = items.length === 0;

  // Sync header right-padding with scroll container's scrollbar gutter width
  useEffect(() => {
    if (view !== 'list') return;
    const scroll = listScrollRef.current;
    const header = headerRef.current;
    if (!scroll || !header) return;

    function sync() {
      const gutter = scroll.offsetWidth - scroll.clientWidth;
      header.style.paddingRight = `${9 + gutter}px`;
    }

    const ro = new ResizeObserver(sync);
    ro.observe(scroll);
    sync();
    return () => ro.disconnect();
  }, [view, visible.length]);

  // Close popover when filters, search, or active tags change
  useEffect(() => { setActivePopover(null); }, [activeFilters, query, activeTags]);

  useEffect(() => {
    setSelectedIds((prev) => {
      const itemIds = new Set(items.map((item) => item.id));
      const next = new Set([...prev].filter((id) => itemIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  useEffect(() => {
    if (pendingSelectPaths.length === 0) return;
    const keys = new Set(pendingSelectPaths.map(pathKey));
    const createdItems = items.filter((candidate) => keys.has(pathKey(candidate.path)));
    if (createdItems.length !== keys.size) return;
    const createdKind = createdItems.every((item) => item.kind === createdItems[0]?.kind)
      ? createdItems[0]?.kind
      : null;
    setActiveFilters(new Set(
      createdKind === 'image' || createdKind === 'audio' ? [createdKind] : [],
    ));
    setActiveTags(new Set());
    setQuery('');
    setActivePopover(null);
    setSelectedIds(new Set(createdItems.map((item) => item.id)));
    setPendingRevealMediaId(createdItems[0]?.id ?? '');
    setPendingSelectPaths([]);
  }, [items, pendingSelectPaths]);

  // Atteindre un média depuis l'emplacement d'un Écran du graphe.
  //
  // Le fichier est révélé ici (sélection et défilement) et **le projet n'est
  // pas modifié** : aucun contexte de projet ne circule, parce qu'il n'y a rien
  // à appliquer ensuite.
  //
  // La demande attend que le catalogue porte le fichier plutôt que de se perdre :
  // le panneau peut s'ouvrir avant que la liste soit dressée.
  useEffect(() => {
    if (!pendingMediaReveal) return;
    const wanted = (pendingMediaReveal.paths ?? []).map((wantedPath) => (
      items.find((candidate) => pathKey(candidate.path) === pathKey(wantedPath)) ?? null
    ));
    if (wanted.length === 0 || wanted.some((item) => !item)) return;
    setCreationNotice(null);
    setPendingSelectPaths(wanted.map((item) => item.path));
    onMediaRevealConsumed?.();
  }, [items, pendingMediaReveal, onMediaRevealConsumed]);

  useEffect(() => {
    if (!pendingRevealMediaId) return undefined;
    const frame = requestAnimationFrame(() => {
      const mediaElement = [...(containerRef.current?.querySelectorAll('[data-media-id]') ?? [])]
        .find((element) => element.dataset.mediaId === pendingRevealMediaId);
      mediaElement?.scrollIntoView({ block: 'nearest' });
      setPendingRevealMediaId('');
    });
    return () => cancelAnimationFrame(frame);
  }, [pendingRevealMediaId, view]);

  // Remove stale active tags when allTags shrinks
  useEffect(() => {
    setActiveTags((prev) => {
      const next = new Set([...prev].filter((t) => allTags.includes(t)));
      return next.size === prev.size ? prev : next;
    });
  }, [allTags]);

  const handleDeleteRequest = useCallback((items) => {
    if (!items?.length) return;
    setDeleteDisk(false);
    const request = { items };
    setDeleteConfirm(request);
    const paths = items.map((item) => item.path).filter((path) => isDeletableWorkspaceMediaPath(path, workspaceDir));
    invoke('deletable_project_media', { paths, workspaceDir, project: project?.storage ?? null })
      .catch(() => [])
      .then((allowed) => {
        const diskPaths = new Set(allowed);
        const keptOnDisk = items.filter((item) => !diskPaths.has(item.path));
        setDeleteConfirm((current) => current === request ? { items, diskPaths, keptOnDisk } : current);
      });
  }, [project?.storage, workspaceDir]);

  async function confirmDelete({ deleteFromDisk = deleteDisk } = {}) {
    setOperationNotice(null);
    if (!deleteConfirm) return;
    const items = deleteConfirm.items;
    if (items.some((item) => item.projectUsedCount > 0)) return;
    setDeleteConfirm(null);
    const diskErrors = [];
    const blockedItems = [];
    let removedCount = 0;
    for (const item of items) {
      const result = await onDeleteMedia(item, { deleteFromDisk: deleteFromDisk && deleteConfirm.diskPaths?.has(item.path) });
      if (result?.removed) removedCount += 1;
      if (result?.blocked) {
        blockedItems.push(item.name || item.path);
      }
      if (deleteFromDisk && result?.diskError) {
        diskErrors.push({ name: item.name || item.path, error: result.diskError });
      }
    }
    if (diskErrors.length > 0 || blockedItems.length > 0) {
      // Message composé à la lecture : le dialogue ouvert suit la langue active.
      const incompleteMessage = () => {
        const sections = [];
        if (blockedItems.length > 0) {
          sections.push(`${translateMedia('media:explorer.removal.usedHeader')}\n${blockedItems.map((name) => `• ${name}`).join('\n')}`);
        }
        if (diskErrors.length > 0) {
          const header = diskErrors.length === 1
            ? translateMedia('media:explorer.removal.diskSingle')
            : translateMedia('media:explorer.removal.diskCount', { count: diskErrors.length });
          const details = diskErrors.map(({ name, error }) => `• ${name}\n  ${error}`);
          sections.push(`${header}\n${details.join('\n\n')}`);
        }
        return `${sections.join('\n\n')}\n\n${translateMedia('media:explorer.removal.untouched')}`;
      };
      setOperationNotice({
        get title() { return translateMedia('media:explorer.removal.title'); },
        get message() { return incompleteMessage(); },
        severity: 'warning',
      });
    }
    if (removedCount > 0) onMediaCatalogChanged?.();
  }



  useEffect(() => {
    function onKeyDown(e) {
      // Même garde que useAppShortcuts : pas de raccourci global sous une modale.
      if (isModalSurfaceOpen()) return;
      const actionId = findShortcutAction(e, getCurrentShortcuts(), 'mediaPanel');
      if (actionId !== 'mediaSearch') return;
      e.preventDefault();
      e.stopPropagation();
      const input = searchInputRef.current;
      input?.focus();
      input?.select();
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  function toggleActiveTag(tag) {
    setActiveTags((prev) => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag); else next.add(tag);
      return next;
    });
  }

  function toggleFilter(filterId) {
    setActiveFilters((prev) => {
      if (filterId === 'all') return new Set();
      const next = new Set(prev);
      if (next.has(filterId)) next.delete(filterId);
      else next.add(filterId);
      return next;
    });
  }

  function handleSelectItem(item, index, event) {
    if (event.defaultPrevented) return;
    if (event.detail === 1) firstClickId.current = item.id;
    setActivePopover(null);
    const anchor = event.shiftKey ? sortedVisible.findIndex(entry => entry.id === lastSelectedIdRef.current) : -1;
    if (anchor < 0) lastSelectedIdRef.current = item.id;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (anchor >= 0) {
        const start = Math.min(anchor, index);
        const end = Math.max(anchor, index);
        for (let i = start; i <= end; i++) {
          if (sortedVisible[i]) next.add(sortedVisible[i].id);
        }
      } else if (event.ctrlKey || event.metaKey) {
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
      } else {
        next.clear();
        next.add(item.id);
      }
      return next;
    });
  }

  function handleContextMenuSelect(item) {
    if (selectedIds.has(item.id)) return;
    lastSelectedIdRef.current = item.id;
    setSelectedIds(new Set([item.id]));
  }

  function clearSelection() {
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
  }

  function copySelectedAudio(mode = 'copy') {
    const paths = selectedAudioItems.map((item) => item.path);
    if (paths.length === 0) return;
    audioClipboard.set(paths, { mode });
  }

  function handleBgClick(e) {
    if (e.target === e.currentTarget) clearSelection();
  }

  function handleBgContextMenu(e) {
    e.preventDefault();
    setBgCtxMenu({ x: e.clientX, y: e.clientY });
  }

  function openAudioAssembly() {
    workshop.openAssemblyWorkshop(selectedAudioItems, { projectName });
  }

  function handleRecordingSaved(path) {
    onMediaCreated?.(path, { projectEpoch });
    setCreationNotice(null);
    setPendingSelectPaths([path]);
  }

  const filterPills = FILTERS.filter((f) => f.id === 'all' || (counts[f.id] ?? 0) > 0).map((f) => (
    <button
      key={f.id}
      type="button"
      className={`media-filter${(f.id === 'all' ? activeFilters.size === 0 : activeFilters.has(f.id)) ? ' is-active' : ''}`}
      onClick={() => toggleFilter(f.id)}
    >
      {t(f.labelKey)}
      <span>{counts[f.id] ?? 0}</span>
    </button>
  ));

  const tagPills = allTags.length > 0 ? (
    <>
      <span className="media-filter-sep" />
      {allTags.map((tag) => {
        const isActive = activeTags.has(tag);
        const style = isActive ? tagStyle(tag) : {};
        return (
          <button
            key={tag}
            type="button"
            className={`media-filter media-tag-pill${isActive ? ' is-active' : ''}`}
            style={style}
            onClick={() => toggleActiveTag(tag)}
          >
            <span className="me-tag-dot" style={{ background: tagStyle(tag).background }} />
            {tag}
          </button>
        );
      })}
    </>
  ) : null;

  return (
    <div ref={containerRef} tabIndex={-1} className="media-explorer" data-os-drop-zone="mediaexplorer"
      onClickCapture={captureClick} onDoubleClickCapture={captureDoubleClick} onKeyDownCapture={(event) => {
      if (surfaceShortcutsSuspended(event)) return;
      const action = findShortcutAction(event, getCurrentShortcuts(), 'selection');
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === 'selectionDelete' && onDeleteMedia) handleDeleteRequest(visibleSelectedItems);
      if (action === 'selectionRename' && onRenameMedia && selectedCount === 1 && canRenameMedia(visibleSelectedItems[0])) {
        setRenameItem(visibleSelectedItems[0]);
      }
    }}>
      <div className="media-toolbar">
        <div className="media-filter-pills">{filterPills}{tagPills}</div>
        <div className="media-search-wrap">
          <span className="media-search-icon" aria-hidden="true">
            <Search width={12} height={12} strokeWidth={1.8} />
          </span>
          <input
            {...SEARCH_INPUT_PROPS}
            ref={searchInputRef}
            className="media-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('media:explorer.search.placeholder')}
          />
          {query ? (
            <button className="media-search-clear" type="button" onClick={() => setQuery('')} aria-label={t('media:explorer.search.clear')}>×</button>
          ) : null}
        </div>
        <MediaExplorerActions
          projectEpoch={projectEpoch}
          view={view}
          onViewChange={setView}
          visibleCols={visibleCols}
          onToggleCol={toggleCol}
          onImportMedia={onImportMedia}
          onImportMediaFolder={onImportMediaFolder}
          onRecordingSaved={handleRecordingSaved}
          onNewMontage={workshop.openNewWorkshop}
        />
      </div>

      {trim && <SoundTrimDialog key={trim.key} selection={trim.sounds} onCreated={setPendingSelectPaths} onClose={() => setTrim(null)} />}
      <MediaSelectionBar
        selectedCount={selectedCount}
        graphMediaTarget={selectedGraphMedia ? graphMediaTarget : null}
        onAssignToGraph={assignSelectedToGraph}
        selectedAudioItems={selectedAudioItems}
        onCopyAudio={() => copySelectedAudio('copy')}
        onCutAudio={() => copySelectedAudio('cut')}
        // `source` nomme ici l'origine du média ; la fenêtre y range l'analyse du son.
        onOpenTrim={() => setTrim({ key: crypto.randomUUID(), sounds: selectedAudioItems.map(item => ({ ...item, source: null })) })}
        onOpenAssembly={openAudioAssembly}
        onAddMediaTag={onAddMediaTag}
        bulkTag={bulkTag}
        onBulkTagChange={setBulkTag}
        bulkTagOpen={bulkTagOpen}
        onBulkTagOpenChange={setBulkTagOpen}
        allTags={allTags}
        visibleSelectedItems={visibleSelectedItems}
        onClear={clearSelection}
      />


      <MediaExplorerContent
        tagsOf={tagsOf}
        isEmpty={isEmpty}
        sortedVisible={sortedVisible}
        visible={visible}
        view={view}
        gridCols={gridCols}
        visibleCols={visibleCols}
        sortCol={sortCol}
        sortDir={sortDir}
        onSortClick={handleSortClick}
        onStartResize={startResize}
        headerRef={headerRef}
        listScrollRef={listScrollRef}
        onBackgroundClick={handleBgClick}
        onBackgroundContextMenu={handleBgContextMenu}
        getMeta={getMeta}
        markForProbe={markForProbe}
        activePopover={activePopover}
        onActivate={openPopoverAt}
        onOpenTile={openTileAt}
        mediaTags={mediaTags}
        allTags={allTags}
        onAddMediaTag={onAddMediaTag}
        onRemoveMediaTag={onRemoveMediaTag}
        onDeleteMedia={onDeleteMedia}
        onRenameMedia={onRenameMedia ? setRenameItem : null}
        onDeleteRequest={handleDeleteRequest}
        selectedAudioItems={selectedAudioItems}
        onOpenAssembly={openAudioAssembly}
        onOpenWorkshop={workshop.openWorkshop}
        onEditImage={(item) => {
          setActivePopover(null);
          void imageEdit.openImageEditor(item);
        }}
        selectedIds={selectedIds}
        selectedItems={visibleSelectedItems}
        onSelectItem={handleSelectItem}
        onContextMenuSelect={handleContextMenuSelect}
        onUsage={(item, point) => openAssociation(item, point)}
        onAssociate={(item, point) => openAssociation(item, point, ASSOCIATE_MODE)}
        onSelectNode={onSelectNode}
        onRevealGraphNode={onRevealGraphNode}
        dropOnNode={dropOnNode}
        onImportMedia={onImportMedia}
        onImportStories={onImportStories}
        onImportMediaFolder={onImportMediaFolder}
      />
      {previewItem && (
        <MediaPopover
          item={previewItem}
          anchorRect={activePopover.rect}
          getMeta={getMeta}
          onSelectNode={onSelectNode}
          onRevealGraphNode={onRevealGraphNode}
          onClose={() => setActivePopover(null)}
          onNavigate={handleNavigate}
          itemTags={tagsOf(previewItem.path)}
          allProjectTags={allTags}
          onAddMediaTag={onAddMediaTag}
          onRemoveMediaTag={onRemoveMediaTag}
          onOpenWorkshop={() => workshop.openWorkshop(previewItem)}
          onEditImage={(item) => {
            setActivePopover(null);
            void imageEdit.openImageEditor(item);
          }}
        />
      )}
      {workshop.session && (
        <Suspense fallback={null}>
          <AudioWorkshop
            item={workshop.session.item}
            initialItems={workshop.session.initialItems}
            initialName={workshop.session.initialName}
            contextRequest={workshop.session.request}
            sourceTags={workshop.session.item ? tagsOf(workshop.session.item.path) : []}
            onAddMediaTag={onAddMediaTag}
            projectEpoch={projectEpoch}
            onClose={workshop.closeWorkshop}
          />
        </Suspense>
      )}
      {imageEdit.editSession && (
        <Suspense fallback={null}>
          <ImageEditorModal
            sourcePath={imageEdit.editSession.sourcePath}
            outputNameSourcePath={imageEdit.editSession.item.path}
            initialTransform={imageEdit.editSession.initialTransform}
            initialFilters={imageEdit.editSession.initialFilters}
            title={t('media:explorer.imageEditor.title')}
            confirmLabel={t('media:explorer.imageEditor.confirm')}
            workspaceDir={imageEdit.editSession.workspaceDir}
            requireManagedOutput
            forceExport
            onConfirm={imageEdit.handleImageEditorConfirm}
            onCancel={imageEdit.closeImageEditor}
          />
        </Suspense>
      )}
      {/* eslint-disable-next-line i18next/no-literal-string -- Severity of the shared notification. */}
      <NotificationToast severity="success" visible={Boolean(creationNotice)} resetKey={creationNotice}
        title={creationNotice && presentMedia(creationNotice)} onClose={() => setCreationNotice(null)} />
      <NotificationToast visible={Boolean(operationNotice)} severity={operationNotice?.severity ?? 'error'} longDetail
        title={operationNotice?.title} detail={operationNotice && (typeof operationNotice.message === 'string' ? operationNotice.message : <UserMessage value={operationNotice.message} />)}
        onClose={() => setOperationNotice(null)} />
      <NotificationToast severity="warning" visible={Boolean(imageEdit.refusal)}
        title={imageEdit.refusal && presentMedia(imageEdit.refusal.title)}
        detail={imageEdit.refusal && presentMedia(imageEdit.refusal.message)} onClose={imageEdit.closeRefusal} />
      <NotificationToast severity="error" visible={associationFailed} title={t('media:explorer.usage.failed')}
        onClose={() => setAssociationFailed(false)} />
      {/* eslint-disable-next-line i18next/no-literal-string -- Gravité de la carte commune, pas un texte. */}
      <NotificationToast severity="success" visible={Boolean(associationNotice)} resetKey={associationNotice}
        title={associationNotice && presentMedia(associationNotice)} onClose={() => setAssociationNotice(null)} />
      {association && <AssociatePopover view={association} onPick={pickAssociation}
        onClose={() => setAssociation(null)}
        onAssociate={() => openAssociation(association.item, association, ASSOCIATE_MODE)}
        onUsage={usage => { setAssociation(null); revealUsageField(usage, { onSelectNode, onRevealGraphNode }); }} />}
      {bgCtxMenu && (
        <ContextMenu
          x={bgCtxMenu.x}
          y={bgCtxMenu.y}
          onClose={() => setBgCtxMenu(null)}
          actions={[
            { icon: <Download />, label: t('media:explorer.context.importMedia'), fn: () => { setBgCtxMenu(null); (onImportMedia || onImportStories)?.(); } },
            ...(onImportMediaFolder ? [{ icon: <FolderInput />, label: t('media:explorer.context.importFolder'), fn: () => { setBgCtxMenu(null); onImportMediaFolder(); } }] : []),
            ...(selectedCount > 0 ? [
              'sep',
              ...(selectedAudioItems.length > 0 ? [
                { icon: <Copy />, label: t('media:selection.audio.copy', { count: selectedAudioItems.length }), fn: () => { setBgCtxMenu(null); copySelectedAudio('copy'); } },
                { icon: <Scissors />, label: t('media:selection.audio.cut', { count: selectedAudioItems.length }), fn: () => { setBgCtxMenu(null); copySelectedAudio('cut'); } },
              ] : []),
              ...(selectedAudioItems.length >= 2 ? [
                { icon: <ListMusic />, label: t('media:tile.audio.assemble', { count: selectedAudioItems.length }), fn: () => { setBgCtxMenu(null); openAudioAssembly(); } },
              ] : []),
              ...(onDeleteMedia ? [{ icon: <Trash2 />, label: t('media:tile.files.remove', { count: selectedCount }), fn: () => { setBgCtxMenu(null); handleDeleteRequest(visibleSelectedItems); }, danger: true }] : []),
            ] : []),
          ]}
        />
      )}
      {renameItem && <MediaRenameDialog
        key={renameItem.path}
        item={renameItem}
        onRename={onRenameMedia}
        onClose={() => setRenameItem(null)}
        onRenamed={(path) => {
          setPendingSelectPaths([path]);
          setActivePopover(null);
          onMediaCatalogChanged?.();
        }}
      />}
      <MediaDeleteDialog
        items={deleteConfirm?.items}
        deleteDisk={deleteDisk}
        canDeleteFromDisk={deleteConfirm?.diskPaths?.size > 0}
        keptOnDisk={deleteConfirm?.keptOnDisk}
        checkingDisk={!!deleteConfirm && !deleteConfirm.diskPaths}
        onDeleteDiskChange={setDeleteDisk}
        onCancel={() => { setDeleteConfirm(null); setDeleteDisk(false); }}
        onConfirm={confirmDelete}
      />
      {osDropHover && (
        <div className="media-os-drop-overlay">
          {t('media:explorer.drop.overlay')}
        </div>
      )}
    </div>
  );
}
