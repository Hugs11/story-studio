import { useEffect, useRef, useState } from 'react';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { MEDIA_TOOL_ACTIONS } from '../../store/mediaToolSurface';
import { IconActionBar, IconActionButton, IconActionGlyph, IconActionGroup } from '../common/IconActionBar';
import { FilePlus, FolderPlus, Grid2X2, List, SlidersHorizontal } from '../icons/LucideLocal';
import { MediaExplorerAudioActions } from './MediaExplorerAudioActions';
import { COLUMNS } from './useColumnWidths';

function MediaColumnPicker({ visibleCols, onToggleCol }) {
  const { t } = useMediaTranslation();
  const [open, setOpen] = useState(false);
  const pickerRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    function closeOnOutsideClick(event) {
      if (!pickerRef.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('mousedown', closeOnOutsideClick);
    return () => document.removeEventListener('mousedown', closeOnOutsideClick);
  }, [open]);

  return (
    <div className="me-col-picker-wrap" ref={pickerRef}>
      <IconActionButton
        label={t('media:explorer.columns.tooltip')}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <IconActionGlyph Icon={SlidersHorizontal} />
      </IconActionButton>
      {open && (
        <div className="me-col-picker-panel">
          {COLUMNS.map((col) => (
            <label key={col.id} className="me-col-picker-row">
              <input
                type="checkbox"
                checked={visibleCols.has(col.id)}
                onChange={() => onToggleCol(col.id)}
              />
              <span>{t(col.labelKey)}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export function MediaExplorerActions({
  view,
  onViewChange,
  visibleCols,
  onToggleCol,
  onImportMedia,
  onImportMediaFolder,
  projectEpoch,
  onRecordingSaved,
  onNewMontage,
}) {
  const { t } = useMediaTranslation();

  return (
    <IconActionBar className="me-toolbar-right">
      <IconActionButton
        label={t('media:explorer.view.grid')}
        aria-pressed={view === 'grid'}
        onClick={() => onViewChange('grid')}
      >
        <IconActionGlyph Icon={Grid2X2} />
      </IconActionButton>
      <IconActionButton
        label={t('media:explorer.view.list')}
        aria-pressed={view === 'list'}
        onClick={() => onViewChange('list')}
      >
        <IconActionGlyph Icon={List} />
      </IconActionButton>
      {view === 'list' && <MediaColumnPicker visibleCols={visibleCols} onToggleCol={onToggleCol} />}
      <IconActionGroup className="media-import-actions">
        <IconActionButton
          data-media-tool={MEDIA_TOOL_ACTIONS.IMPORT_MEDIA}
          label={t('media:explorer.import.tooltip')}
          disabled={!onImportMedia}
          onClick={onImportMedia}
        >
          <IconActionGlyph Icon={FilePlus} />
        </IconActionButton>
        {onImportMediaFolder && (
          <IconActionButton
            data-media-tool={MEDIA_TOOL_ACTIONS.IMPORT_MEDIA_FOLDER}
            label={t('media:explorer.importFolder.tooltip')}
            onClick={onImportMediaFolder}
          >
            <IconActionGlyph Icon={FolderPlus} />
          </IconActionButton>
        )}
      </IconActionGroup>
      <MediaExplorerAudioActions
        key={projectEpoch}
        projectEpoch={projectEpoch}
        onRecordingSaved={onRecordingSaved}
        onNewMontage={onNewMontage}
      />
    </IconActionBar>
  );
}
