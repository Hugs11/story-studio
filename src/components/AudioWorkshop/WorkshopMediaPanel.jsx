// Panneau Médias de l'atelier : la médiathèque du projet, sons seulement, avec les classes et
// les formats du panneau du bas de l'app (`MediaExplorer.css`). Double clic : ouvre le son dans la source ;
// appui + glisser : pose le son entier sur une piste. En bas par défaut, repliable, plaçable à droite.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useProjectContext } from '../../store/ProjectContext';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { fmtSize, useMediaMetadata } from '../../hooks/useMediaMetadata';
import { pathKey } from '../../utils/fileUtils.js';
import { Tooltip } from '../common/Tooltip';
import { SEARCH_INPUT_PROPS } from '../common/searchInputProps.js';
import { AudioWave } from '../MediaExplorer/AudioWave.jsx';
import { formatDate, tagStyle } from '../MediaExplorer/helpers.js';
import '../MediaExplorer/MediaExplorer.css';
import { span } from './workshopFormat.js';
import { DRAG_THRESHOLD, mediaTagsOf, revealMediaItem, sourceFromMedia, workshopMediaItems } from './workshopTimeline.js';
import {
  IconDockBottom, IconDockRight, IconFile, IconFolder, IconGrid, IconList, IconMic, IconPanelChevron, IconRecipe,
  IconSearch, IconSliders, IconVoice,
} from './workshopIcons.jsx';

const FILTERS = [
  { id: 'all', label: () => translateMedia('media:explorer.filter.all') },
  { id: 'images', label: () => translateMedia('media:explorer.filter.images'), disabled: true },
  { id: 'audio', label: () => translateMedia('media:explorer.filter.audio') },
  { id: 'zip', label: () => translateMedia('media:explorer.filter.zip'), disabled: true },
  { id: 'unused', label: () => translateMedia('media:explorer.filter.unused') },
  { id: 'recipe', label: () => translateMedia('workshop:media.filter.recipe') },
];
const COLUMNS = [
  { id: 'name', label: () => translateMedia('media:explorer.column.name'), width: 200 },
  { id: 'usage', label: () => translateMedia('media:explorer.column.usage'), width: 190 },
  { id: 'size', label: () => translateMedia('media:explorer.column.size'), width: 60 },
  { id: 'dur', label: () => translateMedia('media:explorer.column.duration'), width: 64 },
  { id: 'fmt', label: () => translateMedia('media:explorer.column.format'), width: 62 },
  { id: 'date', label: () => translateMedia('media:explorer.column.date'), width: 78 },
  { id: 'path', label: () => translateMedia('media:explorer.column.path'), width: 200 },
  { id: 'tags', label: () => translateMedia('media:explorer.column.tags'), width: 120 },
];
const RIGHT_COLUMNS = new Set(['name', 'usage', 'dur']);

function IconButton({ tip, children, disabled = false, onClick, className = 'me-ibtn', ...rest }) {
  return (
    <Tooltip text={tip} placement="above">
      <button type="button" className={className} aria-label={tip} disabled={disabled} onClick={onClick} {...rest}>{children}</button>
    </Tooltip>
  );
}

function usageCell(item, t) {
  if (item.exists === false) return { cls: 'miss', text: t('workshop:media.missing') };
  const usages = item.usages ?? [];
  if (!item.projectUsedCount || !usages.length) return { cls: 'none', text: t('workshop:media.associate') };
  return { cls: '', text: usages[0].label, more: usages.length > 1 ? usages.length - 1 : 0 };
}

/**
 * @param {{ items: object[], mediaTags: Record<string,string[]>, recipes: Record<string,object>, sourcePath: string|null,
 *   onOpen: (source: object) => void, onUsage?: (item: object, point: { x: number, y: number }) => void, onPressRow: (event: PointerEvent, source: object) => void,
 *   dock: 'bottom'|'right', onDock: () => void, open: boolean, onToggle: () => void }} props
 */
export function WorkshopMediaPanel({ items, mediaTags = {}, recipes = {}, sourcePath = null, revealPath = null, onOpen, onPressRow, onRowMenu = null, onUsage = null, inputs = null, dock, onDock, open, onToggle }) {
  const t = translateMedia;
  const { onImportMedia, onImportMediaFolder } = useProjectContext() ?? {};
  const [columnPicker, setColumnPicker] = useState(false);
  const [hiddenColumns, setHiddenColumns] = useState(new Set());
  const columnPickerRef = useRef(null);
  useEffect(() => {
    if (!columnPicker) return undefined;
    const closeOutside = (event) => { if (!columnPickerRef.current?.contains(event.target)) setColumnPicker(false); };
    window.addEventListener('pointerdown', closeOutside);
    return () => window.removeEventListener('pointerdown', closeOutside);
  }, [columnPicker]);
  const { getMeta, markForProbe } = useMediaMetadata();
  const [filter, setFilter] = useState('all');
  const [tag, setTag] = useState(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(null);
  const usageTimer = useRef(null);
  // Extrait créé : sa ligne est sélectionnée (filtres remis à « Tout »), dès qu'elle est dans la médiathèque.
  const revealed = useRef(null);
  useEffect(() => {
    if (!revealPath || revealed.current === revealPath) return;
    const reveal = revealMediaItem(items, revealPath);
    if (!reveal) return;
    revealed.current = revealPath;
    setFilter(reveal.filter); setTag(reveal.tag); setQuery(reveal.query); setSelected(reveal.id);
  }, [revealPath, items]);
  const audio = useMemo(() => workshopMediaItems(items, {}), [items]);
  const visible = useMemo(
    () => workshopMediaItems(items, { filter, tag, query, mediaTags, recipes }),
    [items, filter, tag, query, mediaTags, recipes],
  );
  useEffect(() => { for (const item of visible) markForProbe(item.path); }, [visible, markForProbe]);
  useEffect(() => () => clearTimeout(usageTimer.current), []);
  const recipeKeys = useMemo(() => new Set(Object.keys(recipes ?? {}).map(pathKey)), [recipes]);
  const tags = useMemo(() => [...new Set(audio.flatMap((item) => mediaTagsOf(mediaTags, item.path)))], [audio, mediaTags]);
  const right = dock === 'right';
  const columns = COLUMNS.filter((column) => !hiddenColumns.has(column.id) && (!right || RIGHT_COLUMNS.has(column.id)));
  // À droite (420 px), largeurs de la maquette : Durée entière, Nom et Usage se partagent le reste.
  const narrowWidth = { name: 132, usage: 112, dur: 56 };
  const grid = `${right ? 44 : 56}px ${columns.map((column) => `${right ? narrowWidth[column.id] : column.width}px`).join(' ')}`;
  const count = (id) => workshopMediaItems(items, { filter: id, mediaTags, recipes }).length;

  function press(event, item) {
    if (event.button !== 0) return;
    setSelected(item.id);
    const source = sourceFromMedia(item, getMeta(item.path));
    const start = { x: event.clientX, y: event.clientY };
    const move = (moveEvent) => {
      if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < DRAG_THRESHOLD) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      onPressRow(moveEvent, source);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function cell(column, item, meta) {
    switch (column.id) {
      case 'name': return <div className="media-name-col"><span className="a">{item.name}</span></div>;
      case 'usage': {
        const usage = usageCell(item, t);
        // Un clic ouvre les usages (ou Associer à… si le son n'en a pas) après 0,2 s : un double clic ouvre le son dans la source.
        const open = onUsage ? (event) => {
          if (event.button !== 0) return;
          const point = { x: event.clientX, y: event.clientY };
          clearTimeout(usageTimer.current);
          usageTimer.current = setTimeout(() => onUsage(item, point), 200);
        } : undefined;
        return (
          <div className="media-col media-col--usage">
            <span className={`us ${usage.cls}`} onClick={open}><span className="a">{usage.text}</span>{usage.more ? <span className="z"> <em>+{usage.more}</em></span> : null}</span>
          </div>
        );
      }
      case 'size': return <div className="media-col">{meta?.size_bytes ? fmtSize(meta.size_bytes) : '—'}</div>;
      case 'dur': return <div className="media-col">{meta?.duration_secs > 0 ? span(meta.duration_secs) : '—'}</div>;
      case 'fmt': return <div className="media-col">{(item.ext || '').replace('.', '').toUpperCase()}</div>;
      case 'date': return <div className="media-col media-col--date">{formatDate(meta?.modified_at)}</div>;
      case 'path': return <div className="media-col media-col--path">{item.path}</div>;
      default: return (
        <div className="media-col media-col--tags">
          {mediaTagsOf(mediaTags, item.path).map((name) => <span key={name} className="me-tag-chip" style={tagStyle(name)}>{name}</span>)}
        </div>
      );
    }
  }

  return (
    <div className={`wpanel ${right ? 'right' : 'bottom'}${open ? '' : ' closed'}`}>
      <div className="wp-tabs">
        <button type="button" className="is-active" onClick={open ? undefined : onToggle}>{t('common:workspace.media.tab')} <span>{audio.length}</span></button>
        <span className="wp-sp" />
        <IconButton className="wp-dock" tip={right ? t('workshop:media.dock.bottom') : t('workshop:media.dock.right')} onClick={onDock}>
          {right ? <IconDockBottom /> : <IconDockRight />}
        </IconButton>
        <span className="wp-vtxt">{t('common:workspace.media.tab')}</span>
        <IconButton className="wp-close" tip={t('workshop:media.toggle')} onClick={onToggle}>
          <span style={{ display: 'flex', transform: `rotate(${right ? (open ? -90 : 90) : (open ? 0 : 180)}deg)` }}><IconPanelChevron /></span>
        </IconButton>
      </div>
      {open ? (
        <div className="wp-body">
          <div className={`media-explorer${right ? ' narrow' : ''}`} style={{ containerType: 'inline-size' }}>
            <div className="media-toolbar">
              <div className="pills-wrap">
                <div className="media-filter-pills">
                  {FILTERS.map((entry) => {
                    const pill = (
                      <button
                        key={entry.id}
                        type="button"
                        className={`media-filter${filter === entry.id && !tag ? ' is-active' : ''}${entry.disabled ? ' is-disabled' : ''}`}
                        disabled={entry.disabled}
                        onClick={() => { setFilter(entry.id); setTag(null); }}
                      >{entry.label()}<span>{entry.disabled ? 0 : count(entry.id)}</span></button>
                    );
                    return entry.disabled ? <Tooltip key={entry.id} text={t('workshop:media.filter.audioOnly')} placement="above">{pill}</Tooltip> : pill;
                  })}
                  {tags.length ? <span className="media-filter-sep" /> : null}
                  {tags.map((name) => (
                    <button key={name} type="button" className={`media-filter${tag === name ? ' is-active' : ''}`} onClick={() => setTag(tag === name ? null : name)}>
                      <i className="tdot" style={{ background: tagStyle(name).background }} />{name}
                      <span>{audio.filter((item) => mediaTagsOf(mediaTags, item.path).includes(name)).length}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="media-search-wrap">
                <span className="media-search-icon"><IconSearch /></span>
                <input
                  {...SEARCH_INPUT_PROPS}
                  className="media-search"
                  placeholder={t('media:explorer.search.placeholder')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query ? <button type="button" className="media-search-clear" aria-label={t('media:explorer.search.clear')} onClick={() => setQuery('')}>×</button> : null}
              </div>
              <div className="me-toolbar-right">
                <div className="media-view-switch">
                  {/* Vue en vignettes : pas encore disponible. */}
                  <button type="button" aria-label={t('media:explorer.view.grid')} disabled><IconGrid /></button>
                  <button type="button" className="is-active" aria-label={t('media:explorer.view.list')}><IconList /></button>
                </div>
                <div ref={columnPickerRef} className="me-col-picker-wrap" onKeyDown={(event) => { if (event.key === 'Escape' && columnPicker) { event.stopPropagation(); setColumnPicker(false); } }}>
                  <IconButton tip={t('media:explorer.columns.tooltip')} aria-expanded={columnPicker} onClick={() => setColumnPicker((value) => !value)}><IconSliders /></IconButton>
                  {columnPicker ? <div className="me-col-picker-panel">
                    {COLUMNS.filter((column) => !right || RIGHT_COLUMNS.has(column.id)).map((column) => <label key={column.id} className="me-col-picker-row">
                      <input type="checkbox" checked={!hiddenColumns.has(column.id)} disabled={column.id === 'name'} onChange={() => setHiddenColumns((current) => { const next = new Set(current); if (next.has(column.id)) next.delete(column.id); else next.add(column.id); return next; })} />
                      <span>{column.label()}</span>
                    </label>)}
                  </div> : null}
                </div>
                <IconButton tip={t('workshop:media.record')} disabled={!inputs?.canRecord} onClick={inputs?.record}><IconMic /></IconButton>
                <IconButton tip={t('workshop:media.voice')} disabled={!inputs?.canVoice} onClick={inputs?.voice}><IconVoice /></IconButton>
                <IconButton tip={t('workshop:media.import.files')} disabled={!onImportMedia} onClick={onImportMedia}><IconFile /></IconButton>
                <IconButton tip={t('workshop:media.import.folder')} disabled={!onImportMediaFolder} onClick={onImportMediaFolder}><IconFolder /></IconButton>
              </div>
            </div>
            <div className="media-list is-list" style={{ '--me-grid': grid }}>
              <div className="media-list-header">
                <div />
                {columns.map((column) => <div key={column.id} className="me-col-head"><span className="me-col-sort-btn">{column.label()}</span></div>)}
              </div>
              <div className="media-list-scroll">
                {visible.length ? visible.map((item) => {
                  const meta = getMeta(item.path);
                  const uses = item.projectUsedCount ?? 0;
                  const inSource = sourcePath && pathKey(sourcePath) === pathKey(item.path);
                  return (
                    <div
                      key={item.id}
                      className={`me-list-row${selected === item.id ? ' is-selected' : ''}${item.exists === false ? ' is-missing' : ''}${inSource ? ' is-insrc' : ''}`}
                      onPointerDown={(event) => press(event, item)}
                      onDoubleClick={() => { clearTimeout(usageTimer.current); onOpen(sourceFromMedia(item, meta)); }}
                      onContextMenu={onRowMenu ? (event) => { event.preventDefault(); setSelected(item.id); onRowMenu(event, item, sourceFromMedia(item, meta)); } : undefined}
                    >
                      <div className="media-thumb-wrap">
                        <div className="media-thumb-fallback is-audio"><AudioWave name={item.name} bars={14} /></div>
                        {recipeKeys.has(pathKey(item.path)) ? (
                          <Tooltip text={t('workshop:media.recipe')} placement="above"><span className="media-recipe-badge"><IconRecipe /></span></Tooltip>
                        ) : null}
                        {item.exists === false ? <span className="media-missing-badge">{t('workshop:media.absent')}</span> : null}
                        <span className={`media-usage-badge${uses ? '' : ' is-zero'}`}>×{uses}</span>
                      </div>
                      {columns.map((column) => <div key={column.id} style={{ display: 'contents' }}>{cell(column, item, meta)}</div>)}
                    </div>
                  );
                }) : <div className="media-empty">{t('workshop:media.empty')}</div>}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
