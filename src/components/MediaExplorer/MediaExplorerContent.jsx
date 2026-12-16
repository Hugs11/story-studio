import { Package } from '../icons/LucideLocal';
import { useStableCallback } from '../../hooks/useStableCallback';
import { Button } from '../common/Button';
import { COLUMNS } from './useColumnWidths';
import { MediaTile } from './MediaTile';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';

const NO_ITEMS = Object.freeze([]);

export function MediaExplorerContent({
  isEmpty,
  sortedVisible,
  view,
  gridCols,
  visibleCols,
  sortCol,
  sortDir,
  onSortClick,
  onStartResize,
  headerRef,
  listScrollRef,
  onBackgroundClick,
  onBackgroundContextMenu,
  getMeta,
  markForProbe,
  activePopover,
  onActivate,
  onOpenTile,
  mediaTags,
  tagsOf,
  allTags,
  onAddMediaTag,
  onRemoveMediaTag,
  onDeleteMedia,
  onDeleteRequest,
  selectedAudioItems,
  onOpenAssembly,
  onOpenWorkshop,
  onEditImage,
  onRenameMedia,
  onUsage,
  onAssociate,
  selectedIds,
  selectedItems,
  onSelectItem,
  onContextMenuSelect,
  onSelectNode,
  onRevealGraphNode,
  dropOnNode,
  onImportMedia,
  onImportStories,
  onImportMediaFolder,
}) {
  const { t } = useMediaTranslation();
  // Les tuiles sont mémoïsées : tout ce qui leur est passé doit garder la même
  // identité d'un rendu à l'autre tant que sa valeur ne change pas.
  const stableMarkForProbe = useStableCallback(markForProbe);
  const stableOnActivate = useStableCallback(onActivate);
  const stableOnOpenTile = useStableCallback(onOpenTile);
  const stableOnAddMediaTag = useStableCallback(onAddMediaTag);
  const stableOnRemoveMediaTag = useStableCallback(onRemoveMediaTag);
  const stableOnDeleteRequest = useStableCallback(onDeleteMedia ? onDeleteRequest : null);
  const stableOnAssemble = useStableCallback(onOpenAssembly);
  const stableOnOpenWorkshop = useStableCallback(onOpenWorkshop);
  const stableOnEditImage = useStableCallback(onEditImage);
  const stableOnSelect = useStableCallback(onSelectItem);
  const stableOnContextMenuSelect = useStableCallback(onContextMenuSelect);
  const stableOnSelectNode = useStableCallback(onSelectNode);
  const stableOnRevealGraphNode = useStableCallback(onRevealGraphNode);
  const stableDropOnNode = useStableCallback(dropOnNode);
  const stableOnUsage = useStableCallback(onUsage);
  const stableOnAssociate = useStableCallback(onAssociate);

  const commonTileProps = {
    view,
    markForProbe: stableMarkForProbe,
    onActivate: stableOnActivate,
    onOpenTile: stableOnOpenTile,
    allProjectTags: allTags,
    onAddMediaTag: stableOnAddMediaTag,
    onRemoveMediaTag: stableOnRemoveMediaTag,
    onDeleteRequest: stableOnDeleteRequest,
    // Le menu « assembler » n'est offert que sur une tuile sélectionnée, quand
    // au moins deux sons le sont : le gestionnaire est donc toujours transmis.
    onAssemble: stableOnAssemble,
    onOpenWorkshop: stableOnOpenWorkshop,
    onEditImage: stableOnEditImage,
    onRenameMedia,
    onUsage: stableOnUsage,
    onAssociate: stableOnAssociate,
    mediaTags,
    onSelect: stableOnSelect,
    onContextMenuSelect: stableOnContextMenuSelect,
    onSelectNode: stableOnSelectNode,
    onRevealGraphNode: stableOnRevealGraphNode,
    dropOnNode: stableDropOnNode,
  };

  // Les listes de sélection ne servent qu'aux tuiles sélectionnées (menu
  // contextuel, glisser) : les autres reçoivent une liste vide partagée, pour
  // qu'un changement de sélection ne les re-rende pas.
  const tileProps = (item) => {
    const isSelected = selectedIds.has(item.id);
    return {
      itemTags: tagsOf(item.path),
      isSelected,
      meta: getMeta ? getMeta(item.path) : null,
      selectedItems: isSelected ? selectedItems : NO_ITEMS,
      selectedAudioItems: isSelected ? selectedAudioItems : NO_ITEMS,
    };
  };

  if (isEmpty) {
    return (
      <div className="media-empty">
        <Package className="media-empty-icon" strokeWidth={1.8} absoluteStrokeWidth />
        <span>{t('media:explorer.empty.title')}</span>
        <p className="media-empty-hint">{t('media:explorer.empty.hint')}</p>
        <div className="media-empty-actions">
          <Button className="media-empty-btn" onClick={onImportMedia || onImportStories}>
            {t('media:explorer.media.importAction')}
          </Button>
          {onImportMediaFolder && (
            <Button className="media-empty-btn" onClick={onImportMediaFolder}>
              {t('media:explorer.folder.importAction')}
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (sortedVisible.length === 0) {
    return (
      <div className="media-empty">
        <Package className="media-empty-icon" strokeWidth={1.8} absoluteStrokeWidth />
        <span>{t('media:explorer.filter.empty')}</span>
      </div>
    );
  }

  if (view === 'list') {
    return (
      <div className="media-list is-list" style={{ '--me-grid': gridCols }}>
        <div className="media-list-header" ref={headerRef}>
          <div />
          {COLUMNS.filter((c) => visibleCols.has(c.id)).map((col) => (
            <div key={col.id} className={`me-col-head${sortCol === col.id ? ' is-sorted' : ''}`}>
              <button type="button" className="me-col-sort-btn" onClick={() => onSortClick(col.id)}>
                {t(col.labelKey)}
                {sortCol === col.id && <span className="me-col-sort-icon">{sortDir === 'asc' ? '↑' : '↓'}</span>}
              </button>
              <span className="me-col-resize" onPointerDown={(e) => onStartResize(e, col.id)} />
            </div>
          ))}
          <div />
        </div>
        <div className="media-list-scroll" ref={listScrollRef} onClick={onBackgroundClick} onContextMenu={onBackgroundContextMenu}>
          {sortedVisible.map((item, idx) => (
            <MediaTile
              key={item.id}
              item={item}
              index={idx}
              isPopoverOpen={activePopover?.idx === idx}
              {...tileProps(item)}
              visibleCols={visibleCols}
              {...commonTileProps}
            />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="media-list is-grid" onClick={onBackgroundClick} onContextMenu={onBackgroundContextMenu}>
      {sortedVisible.map((item, idx) => (
        <MediaTile
          key={item.id}
          item={item}
          index={idx}
          isPopoverOpen={activePopover?.idx === idx}
          {...tileProps(item)}
          {...commonTileProps}
        />
      ))}
    </div>
  );
}
