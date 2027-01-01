// Fenêtres du panneau Médias : « Utilisation » (où le son sert, puis Associer à…) et « Associer à… »
// (histoires puis champs, suggestion en tête, champ que l'atelier remplace grisé). Bornées au corps de l'atelier.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { basename } from '../../utils/fileUtils';
import { clampToFrame } from '../AudioWorkshop/workshopMenus.js';
import { SEARCH_INPUT_PROPS } from './searchInputProps.js';
import './AssociatePopover.css';

function subline(target, t) {
  if (target.disabled === 'replaced') return t('workshop:assoc.sub.replaced');
  if (target.disabled === 'same') return t('workshop:assoc.sub.same');
  return target.current ? t('workshop:assoc.sub.replaces', { name: basename(target.current) }) : t('workshop:assoc.sub.empty');
}

function fieldLabel(field, t) {
  if (['stageImage', 'image', 'itemImage', 'rootImage'].includes(field)) return t('media:usage.field.image');
  if (field === 'audio' || field === 'rootAudio' || field === 'afterPlaybackPromptAudio' || field === 'nightModeAudio') return t('media:usage.field.audio');
  if (field === 'recit') return t('workshop:assoc.field.recit');
  if (field === 'stage') return t('workshop:assoc.field.stage');
  return t('workshop:assoc.field.selection');
}

/**
 * @param {{ view: { mode: 'usage'|'associate', name: string, usages: { label: string }[], targets: object[],
 *   x: number, y: number }, onPick: (target: object) => void, onAssociate: () => void, onClose: () => void }} props
 */
export function AssociatePopover({ view, onPick, onAssociate, onClose, onUsage }) {
  const t = translateMedia;
  const ref = useRef(null);
  const [query, setQuery] = useState('');
  const [position, setPosition] = useState({ left: view.x, top: view.y });
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return view.targets
      .map((target) => ({ target, field: fieldLabel(target.field, t) }))
      .filter(({ target, field }) => !needle || `${target.storyName} ${field}`.toLowerCase().includes(needle));
  }, [view.targets, query, t]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Corps de l'atelier (ni en-tête ni pied) ; à défaut, tout l'atelier, puis la fenêtre.
    const atelier = element.closest('.atelier');
    const frame = (atelier?.querySelector('.at-body') ?? atelier)?.getBoundingClientRect()
      ?? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
    const { width, height } = element.getBoundingClientRect();
    setPosition(clampToFrame({ x: view.x, y: view.y, width, height, frame }));
  }, [view, rows.length]);

  useEffect(() => {
    const away = (event) => { if (!ref.current?.contains(event.target)) onClose(); };
    const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="aw-menu aw-pop media-associate-popover" role="dialog" aria-label={view.mode === 'usage' ? t('workshop:usage.title') : t('workshop:assoc.title', { name: view.name })} style={position} onContextMenu={(event) => event.preventDefault()}>
      {view.mode === 'usage' ? (
        <>
          <div className="hd">{t('workshop:usage.title')}</div>
          {view.usages.length
            ? view.usages.map((usage, index) => onUsage
              ? <button type="button" key={index} className="it" onClick={() => onUsage(usage)}>{usage.label}</button>
              : <div key={index} className="li">{usage.label}</div>)
            : <div className="li">{view.usageKnown === false ? '?' : t('workshop:usage.none')}</div>}
          <div className="row"><button type="button" className="aw-btn aw-btn-violet" onClick={onAssociate}>{t('workshop:usage.assoc')}</button></div>
        </>
      ) : (
        <>
          <div className="hd">{t('workshop:assoc.title', { name: view.name })}</div>
          <input
            {...SEARCH_INPUT_PROPS}
            autoFocus
            value={query}
            placeholder={t('workshop:assoc.search')}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="aw-pop-list">
            {rows.length ? rows.map(({ target, field }) => (
              <button
                key={`${target.entryId}:${target.scope ?? ''}:${target.stepId ?? ''}:${target.field}`}
                type="button"
                className={`it${target.disabled ? ' dis' : ''}${target.suggested ? ' sug' : ''}`}
                aria-disabled={target.disabled ? 'true' : undefined}
                onClick={() => { if (!target.disabled) onPick(target); }}
              >
                <span className="tt">{t('workshop:assoc.row', { story: target.storyName || t('media:story.unnamed'), field })}<span className="sb">{subline(target, t)}</span></span>
                {target.suggested ? <span className="pillm">{t('workshop:assoc.suggestion')}</span> : null}
              </button>
            )) : <div className="li">{t('workshop:assoc.none')}</div>}
          </div>
        </>
      )}
    </div>
  );
}
