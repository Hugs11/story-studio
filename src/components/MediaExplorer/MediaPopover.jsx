import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocalFile } from '../../hooks/useLocalFile';
import { Button } from '../common/Button';
import { AudioLines, FilePen } from '../icons/LucideLocal';
import { resolveUsageTarget } from './usageTarget';
import { createQuickListen, quickLookKeyAction, seekRatio } from './quickListen';
import { presentWorkshopError } from '../AudioWorkshop/workshopErrors.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import './MediaPopover.css';

function fmt(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '--:--';
  const s = Math.floor(secs);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function tagHue(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = ((h * 31) + name.charCodeAt(i)) >>> 0;
  return (h * 137.5) % 360;
}
function tagStyle(name) {
  return { background: `hsl(${Math.round(tagHue(name))},55%,45%)`, color: '#fff' };
}

// Écoute rapide (D4) : le son lu sur le transport natif de la médiathèque, sans URL blob ; la barre se clique
// et se glisse (saut). Le lecteur suit le son montré : une flèche qui change de son en ouvre un nouveau.
function QuickListenPlayer({ path, durationSeconds }) {
  const { t } = useMediaTranslation();
  const [state, setState] = useState({ playing: false, current: 0, duration: durationSeconds ?? null, error: null });
  const listenRef = useRef(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    if (!path) return undefined;
    const listen = createQuickListen(path, { durationSeconds, onState: setState });
    listenRef.current = listen;
    return () => {
      listen.destroy();
      if (listenRef.current === listen) listenRef.current = null;
    };
    // La durée sondée ne sert qu'à l'ouverture : la changer ne rouvre pas le son.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  const { playing, current, duration, error } = state;
  const progress = duration ? Math.min(1, current / duration) : 0;

  function seekFromPointer(e) {
    listenRef.current?.seekToRatio(seekRatio(e.clientX, e.currentTarget.getBoundingClientRect()));
  }

  return (
    <div className="mp-audio-player">
      <div
        className="mp-seekbar"
        role="slider"
        tabIndex={-1}
        aria-label={t('media:popover.audio.seek')}
        aria-valuemin={0}
        aria-valuemax={duration ? Math.round(duration) : 0}
        aria-valuenow={Math.round(current)}
        aria-valuetext={`${fmt(current)} / ${duration != null ? fmt(duration) : '--:--'}`}
        title={t('media:popover.audio.seek')}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          draggingRef.current = true;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          seekFromPointer(e);
        }}
        onPointerMove={(e) => { if (draggingRef.current) seekFromPointer(e); }}
        onPointerUp={(e) => {
          draggingRef.current = false;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
        }}
        onPointerCancel={() => { draggingRef.current = false; }}
      >
        <div className="mp-seekbar-track" />
        <div className="mp-seekbar-fill" style={{ width: `${progress * 100}%` }} />
        <div className="mp-seekbar-thumb" style={{ left: `${progress * 100}%` }} />
      </div>
      <div className="mp-transport">
        <button
          className="mp-play-btn"
          type="button"
          onClick={() => listenRef.current?.toggle()}
          title={playing ? t('media:popover.audio.pause') : t('media:popover.audio.play')}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <span className="mp-timer">{fmt(current)} / {duration != null ? fmt(duration) : '--:--'}</span>
        <span className="mp-keys">{t('media:popover.audio.keys')}</span>
      </div>
      {error ? <div className="mp-audio-error" role="alert">{presentWorkshopError(error)}</div> : null}
    </div>
  );
}

function TagEditor({ path, itemTags, allProjectTags, onAddMediaTag, onRemoveMediaTag }) {
  const { t } = useMediaTranslation();
  const [newTag, setNewTag] = useState('');

  function handleSubmit(e) {
    e.preventDefault();
    const tag = newTag.trim();
    if (tag) { onAddMediaTag(path, tag); setNewTag(''); }
  }

  return (
    <div className="mp-tag-section">
      <div className="mp-tag-chips">
        {itemTags.map((tag) => (
          <span key={tag} className="mp-tag-chip" style={tagStyle(tag)}>
            {tag}
            <button
              type="button"
              className="mp-tag-remove"
              onClick={() => onRemoveMediaTag(path, tag)}
              title={t('media:explorer.tags.removeTooltip', { tag })}
            >×</button>
          </span>
        ))}
        {allProjectTags.filter((candidate) => !itemTags.includes(candidate)).map((tag) => (
          <button
            key={tag}
            type="button"
            className="mp-tag-available"
            style={{ borderColor: tagStyle(tag).background, color: tagStyle(tag).background }}
            onClick={() => onAddMediaTag(path, tag)}
            title={t('media:explorer.tags.addTooltip', { tag })}
          >
            + {tag}
          </button>
        ))}
      </div>
      <form className="mp-tag-form" onSubmit={handleSubmit}>
        <input
          className="mp-tag-input"
          value={newTag}
          onChange={(e) => setNewTag(e.target.value)}
          placeholder={t('media:explorer.tags.newPlaceholder')}
          onKeyDown={(e) => e.stopPropagation()}
        />
      </form>
    </div>
  );
}

export function MediaPopover({
  item, anchorRect, getMeta, onSelectNode, onRevealGraphNode, onClose,
  itemTags = [], allProjectTags = [], onAddMediaTag, onRemoveMediaTag, onOpenWorkshop, onEditImage, onNavigate,
}) {
  const { t } = useMediaTranslation();
  const popRef = useRef(null);
  const imageUrl = useLocalFile(item.kind === 'image' ? item.path : null);
  const meta = getMeta ? getMeta(item.path) : null;
  const [pos, setPos] = useState(null);

  // Calculate position after first paint (needs rendered dimensions)
  useLayoutEffect(() => {
    const pop = popRef.current;
    if (!pop || !anchorRect) return;
    const { width: pw, height: ph } = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = anchorRect.left + anchorRect.width / 2 - pw / 2;
    let top = anchorRect.top - ph - 10;
    if (top < 8) top = anchorRect.bottom + 10;
    left = Math.max(8, Math.min(vw - pw - 8, left));
    top = Math.max(8, Math.min(vh - ph - 8, top));
    setPos({ left, top });
  }, [anchorRect]);

  // Clavier de l'aperçu, avant tout autre écouteur (le focus peut être dans l'aperçu après un clic sur la
  // barre) : Espace ou Échap ferme, les flèches passent au voisin ; dans le champ des étiquettes, seule Échap.
  useEffect(() => {
    function onKey(e) {
      const target = e.target;
      const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
      const action = quickLookKeyAction(e.key, { typing });
      if (!action) return;
      e.preventDefault();
      e.stopPropagation();
      // Espace maintenue après l'ouverture : la répétition ne referme pas l'aperçu.
      if (action === 'close' && e.repeat && e.key !== 'Escape') return;
      if (action === 'close') onClose();
      else onNavigate?.(action === 'next' ? 1 : -1);
    }
    function onDown(e) {
      if (popRef.current && !popRef.current.contains(e.target)) onClose();
    }
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose, onNavigate]);

  const usageTarget = resolveUsageTarget(item, { onSelectNode, onRevealGraphNode });
  const canGoTo = Boolean(usageTarget);

  function handleGoTo() {
    usageTarget?.go();
    onClose();
  }

  // Une étiquette est posée **sur un chemin**. Une référence du document sans
  // fichier lié n'en a pas : offrir le geste le rendrait silencieusement sans
  // effet, ce qui est pire que de ne pas l'offrir.
  const hasTagActions = Boolean(onAddMediaTag && onRemoveMediaTag && item.path);

  const style = pos
    ? { position: 'fixed', left: pos.left, top: pos.top, opacity: 1 }
    : { position: 'fixed', left: -9999, top: -9999, opacity: 0 };

  return createPortal(
    <div ref={popRef} className="media-popover" style={style} role="dialog" aria-modal="true" aria-label={item.name}>
      <div className="mp-header">
        <span className="mp-filename" title={item.path}>{item.name}</span>
        <button className="mp-close-btn" type="button" onClick={onClose} title={t('common:dialog.close.label')}>×</button>
      </div>

      {item.kind === 'image' && (
        <>
          <div className="mp-image-preview">
            {imageUrl
              ? <img src={imageUrl} alt={item.name} draggable={false} />
              : <div className="mp-image-placeholder" />}
          </div>
          {meta?.width ? (
            <div className="mp-meta-row">{t('media:popover.image.size', { width: meta.width, height: meta.height })}</div>
          ) : null}
          {item.exists && onEditImage ? (
            <Button
              className="mp-action-btn"
              onClick={() => {
                onClose();
                onEditImage(item);
              }}
            >
              <FilePen width={14} height={14} strokeWidth={2} absoluteStrokeWidth />
              {t('media:popover.image.edit')}
            </Button>
          ) : null}
        </>
      )}

      {item.kind === 'audio' && (
        <>
          <QuickListenPlayer path={item.path} durationSeconds={meta?.duration_secs ?? null} />
          {canGoTo ? (
            <Button
              className="mp-action-btn mp-action-btn--goto"
              onClick={handleGoTo}
              title={t('media:popover.usage.openTooltip', { target: usageTarget.label })}
            >
              {t('media:popover.usage.show')}
            </Button>
          ) : null}
          {onOpenWorkshop ? (
            <Button
              className="mp-action-btn"
              onClick={() => {
                onClose();
                onOpenWorkshop(item);
              }}
            >
              <AudioLines width={14} height={14} strokeWidth={2} absoluteStrokeWidth />
              {t('workshop:entry.open')}
            </Button>
          ) : null}
        </>
      )}

      {hasTagActions && (
        <>
          <div className="mp-sep" />
          <TagEditor
            path={item.path}
            itemTags={itemTags}
            allProjectTags={allProjectTags}
            onAddMediaTag={onAddMediaTag}
            onRemoveMediaTag={onRemoveMediaTag}
          />
        </>
      )}
    </div>,
    document.body,
  );
}
