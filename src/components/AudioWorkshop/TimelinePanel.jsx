// Zone MONTAGE de l'atelier : en-tête (destination, alerte des silences, pistes · durée), bandeau
// de réouverture, gouttière des pistes (chaîne, nom, retrait, volume, « + »), ligne de temps à plusieurs pistes
// (règle, blocs, plage I → O, repères, aiguille, fantôme du dépôt) et barre d'icônes (transport │ Entrée, Sortie │
// Couper la plage, Rogner, Créer un extrait, Couper au curseur, Repère │ fondus │ zoom).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { getCurrentShortcuts, getShortcutLabelMap, withShortcut } from '../../store/keyboardShortcuts.js';
import { Tooltip } from '../common/Tooltip';
import { useThemeEpoch } from '../AdvancedGraphCanvas/useThemeEpoch.js';
import { WaveformCanvas } from './WaveformCanvas.jsx';
import { ZoneButton } from './ZoneButton.jsx';
import { ZoneTransport } from './SourcePanel.jsx';
import { decimalMark, span } from './workshopFormat.js';
import { presentWorkshopError } from './workshopErrors.js';
import { readCanvasPalette, paintNeedle, paintTimeline } from './workshopPaint.js';
import { useHeightDrag } from './useWorkshopSizes.js';
import {
  EDGE_GRAB_PX, MAX_TRACKS, RULER_HEIGHT, boundTrackScroll, contentHeight, headerLayout, isCompact, laneGeometry, maxTrackScroll, minBodyHeight, newRowHeight, targetTrackScroll,
  trackEdges,
} from './workshopTimeline.js';
import { ZOOM_MAX, ZOOM_MIN } from './waveformMath.js';
import {
  IconAlert, IconChain, IconChainOff, IconClose, IconCrossfade, IconCutCursor, IconCutRange, IconFadeIn, IconFadeOut, IconFlag,
  IconKeepRange, IconMarkIn, IconMarkOut, IconPlus, IconRecipe, IconZoomFit, IconZoomIn, IconZoomOut,
} from './workshopIcons.jsx';

function tracksText(lanes) {
  const t = translateMedia;
  const count = lanes.length;
  const empty = lanes.filter((lane) => lane.blocks.length === 0).length;
  if (empty && count > 1) return empty > 1 ? t('workshop:timeline.tracks.emptyMany', { count, empty }) : t('workshop:timeline.tracks.emptyOne', { count });
  return count > 1 ? t('workshop:timeline.tracks.many', { count }) : t('workshop:timeline.tracks.one');
}

/** Échelle du curseur de zoom (0..100) : logarithmique entre tout voir et le zoom maximal. */
const zoomToSlider = (zoom) => Math.round((100 * Math.log(zoom / ZOOM_MIN)) / Math.log(ZOOM_MAX / ZOOM_MIN));
const sliderToZoom = (value) => ZOOM_MIN * Math.exp((Number(value) / 100) * Math.log(ZOOM_MAX / ZOOM_MIN));

export function TimelinePanel({
  title, duration, extent, lanes, peaksBySource, gaps = [], markers = [], status, view, onViewChange, onFit, markIn, markOut, range,
  transport, busy, active, onActivate, onMarkIn, onMarkOut, onGoStart, onCut, onKeep, onSplit, cutter = false, onMarker, onAddTrack,
  onRemoveTrack, onToggleFollow, onGotoGap, drop = null, dragging = false, waveRef, banner = null, targetIndex = 0, onTarget,
  selection = null, selGap = null, overlay = null, canvas = {}, onExtract, extractBusy = false, onFade, onCrossfade, canFade = false,
  canCrossfade = false, onTrackGain, trackScroll = 0, onTrackScroll, onTrackResize, onTrackResizeEnd,
}) {
  // Volume de piste en cours de réglage (une seule étape d'historique, au relâchement).
  const [volume, setVolume] = useState(null);
  const shortcuts = getShortcutLabelMap(getCurrentShortcuts());
  const t = translateMedia;
  const ready = status === 'ready';
  const hasMarks = markIn !== null && markOut !== null;
  const hasWork = ready && duration > 0;
  const gestureDisabled = !ready || busy || !range.ok || !hasMarks;
  const transportError = transport.error ? presentWorkshopError(transport.error) : '';
  // Pistes plus hautes que la place : elles défilent sous la règle (molette), la barre de commandes reste fixe.
  const bodyRef = useRef(null);
  const [bodyHeight, setBodyHeight] = useState(0);
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setBodyHeight(body.clientHeight));
    observer.observe(body);
    setBodyHeight(body.clientHeight);
    return () => observer.disconnect();
  }, []);
  const maxScroll = bodyHeight ? maxTrackScroll(lanes, bodyHeight) : 0;
  const scrollY = boundTrackScroll(lanes, bodyHeight, trackScroll);
  useEffect(() => { if (scrollY !== trackScroll) onTrackScroll?.(scrollY); }, [scrollY, trackScroll, onTrackScroll]);
  const wheelRef = useRef(null);
  // Geste en cours (bloc, lasso, gain, dépôt depuis la source) : le défilement est figé à l'appui, la molette ne fait
  // pas glisser les pistes sous le pointeur (maquette `onTlWheel` : `if (A.G) return`).
  wheelRef.current = { scrollY, maxScroll, onTrackScroll, locked: !!canvas.zoomLocked || dragging };
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return undefined;
    // Écouteur natif non passif : Ctrl+molette reste au zoom, Maj+molette au défilement horizontal.
    function handleWheel(event) {
      const state = wheelRef.current;
      if (event.ctrlKey || event.shiftKey || state.maxScroll <= 0 || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
      event.preventDefault();
      if (state.locked) return;
      state.onTrackScroll?.(Math.min(Math.max(0, state.scrollY + event.deltaY), state.maxScroll));
    }
    body.addEventListener('wheel', handleWheel, { passive: false });
    return () => body.removeEventListener('wheel', handleWheel);
  }, []);
  const { rows, bottom: lanesBottom } = laneGeometry(lanes, scrollY);
  const compact = isCompact(lanes);
  const edges = trackEdges(lanes, scrollY);
  const resizeTip = t('workshop:track.resize');
  const dragHeight = useHeightDrag();
  const startResize = (event, index) => dragHeight(event, rows[index].height, (height) => onTrackResize?.(index, height), onTrackResizeEnd);
  const decimal = decimalMark();
  const dropHere = t('workshop:timeline.dropHere');
  const newTrack = t('workshop:timeline.dropNewTrack');
  const limitText = t('workshop:drag.limit');
  const fadeText = t('workshop:fade.label');
  const crossfadeText = t('workshop:fade.crossLabel');
  const texts = useMemo(() => ({ dropHere, newTrack, limit: limitText, fade: fadeText, crossfade: crossfadeText }), [dropHere, newTrack, limitText, fadeText, crossfadeText]);
  // Le fond ne dépend pas de la position : l'aiguille a son calque (`paintNeedle`), seul repeint pendant la lecture.
  // Le volume de piste en cours de réglage se voit tout de suite sur la forme d'onde (dessin seulement).
  const paintedLanes = useMemo(
    () => (volume ? lanes.map((lane) => (lane.id === volume.id ? { ...lane, gainDb: volume.value } : lane)) : lanes),
    [lanes, volume],
  );
  const selFade = canvas.fades?.selected ?? null;
  const hoverFade = canvas.fades?.hover ?? null;
  const themeEpoch = useThemeEpoch();
  const paint = useCallback((context, geometry) => {
    paintTimeline(context, geometry, {
      lanes: paintedLanes, peaksBySource, gaps, markIn, markOut, markers, time: null, active, drop, dragging, decimal, texts,
      selection, selGap, overlay, targetIndex, scrollY, selFade, hoverFade, palette: readCanvasPalette(context.canvas),
    });
  }, [themeEpoch, paintedLanes, peaksBySource, gaps, markIn, markOut, markers, active, drop, dragging, decimal, texts, selection, selGap, overlay, targetIndex, scrollY, selFade, hoverFade]);
  const needleBottom = lanesBottom;
  const paintOverlay = useCallback((context, geometry) => paintNeedle(context, geometry, {
    palette: readCanvasPalette(context.canvas), time: transport.time, active, bottom: needleBottom,
  }), [themeEpoch, transport.time, active, needleBottom]);
  const gapCount = gaps.length;
  function commitVolume(lane) {
    const pending = volume;
    setVolume(null);
    if (pending?.id === lane.id && pending.value !== (lane.gainDb ?? 0)) onTrackGain?.(lane, pending.value);
  }

  return (
    <section
      className={`zone tl-sec${active ? ' act' : ''}`}
      data-listen={transport.listen ?? 'direct'}
      data-active={active ? 'true' : 'false'}
      aria-label={t('workshop:timeline.title')}
      onPointerDownCapture={onActivate}
      onFocusCapture={onActivate}
    >
      <header className="zh">
        <span className="zt">{t('workshop:timeline.title')}</span>
        <span className="zn">{title}</span>
        <div className="zr">
          {gapCount ? (
            <ZoneButton
              icon={<IconAlert />}
              className="warn"
              name={gapCount > 1 ? t('workshop:timeline.gaps.many', { count: gapCount }) : t('workshop:timeline.gaps.one')}
              detail={t('workshop:timeline.gaps.detail')}
              onClick={onGotoGap}
            />
          ) : null}
          <span className="tcode" style={{ margin: 0 }}>
            {duration > 0 ? <>{tracksText(lanes)} · <b>{span(duration)}</b></> : t('workshop:timeline.nothing')}
          </span>
        </div>
      </header>
      {banner ? <div className="banner"><span>{banner}</span></div> : null}

      <div
        className="tl-body"
        ref={bodyRef}
        onClick={(event) => {
          // Attendre la fin du geste pour ne pas déplacer les blocs sous le pointeur.
          const y = event.clientY - event.currentTarget.getBoundingClientRect().top;
          if (maxScroll && y >= RULER_HEIGHT && y < lanesBottom) {
            onTrackScroll?.(targetTrackScroll(lanes, bodyHeight, scrollY, targetIndex));
          }
        }}
        style={{ height: contentHeight(lanes) + (dragging && lanes.length < MAX_TRACKS ? 28 : 0), minHeight: minBodyHeight(lanes) }}
      >
        <div className="tl-gut">
          <div className="rl">{t('workshop:timeline.gutter')}</div>
          {lanes.map((lane, index) => {
            const layout = headerLayout(rows[index].height, compact);
            return (
            <div
              key={lane.id}
              className={`th${targetIndex === index ? ' target' : ''}${layout.sm ? ' sm' : ''}${layout.tight ? ' tight' : ''}`}
              style={{ top: rows[index].top, height: rows[index].height }}
              onPointerDown={() => onTarget?.(index)}
            >
              <div className="r1">
                <Tooltip text={lane.followTime ? t('workshop:track.follow.on') : t('workshop:track.follow.off')} placement="below">
                  <button
                    type="button"
                    className={`chain${lane.followTime ? ' on' : ''}`}
                    aria-label={lane.followTime ? t('workshop:track.follow.on') : t('workshop:track.follow.off')}
                    aria-pressed={lane.followTime}
                    disabled={busy || !ready}
                    onClick={() => onToggleFollow(lane)}
                  >{lane.followTime ? <IconChain /> : <IconChainOff />}</button>
                </Tooltip>
                <span className="nm">{t('workshop:timeline.track.name', { n: lane.n })}</span>
                {lanes.length > 1 ? (
                  <Tooltip text={t('workshop:track.remove')} placement="below">
                    <button type="button" className="tx" aria-label={t('workshop:track.remove')} disabled={busy} onClick={() => onRemoveTrack(lane)}>
                      <IconClose width={14} height={14} />
                    </button>
                  </Tooltip>
                ) : null}
              </div>
              {layout.sm ? null : (
                <div className="r2">
                  <Tooltip text={t('workshop:track.volume')} placement="below">
                    <input
                      type="range" min="-24" max="6" step="1" aria-label={t('workshop:track.volume')} disabled={busy || !ready}
                      value={volume?.id === lane.id ? volume.value : lane.gainDb ?? 0}
                      onChange={(event) => setVolume({ id: lane.id, value: Number(event.target.value) })}
                      onPointerUp={() => commitVolume(lane)}
                      onKeyUp={() => commitVolume(lane)}
                      onBlur={() => commitVolume(lane)}
                    />
                  </Tooltip>
                  <span className="db">{`${volume?.id === lane.id ? volume.value : lane.gainDb ?? 0} dB`}</span>
                </div>
              )}
              {compact ? null : (
                <Tooltip text={resizeTip} placement="below" asChild>
                  <div className="th-rz" onPointerDown={(event) => startResize(event, index)} />
                </Tooltip>
              )}
            </div>
            );
          })}
          {lanes.length < MAX_TRACKS ? (
            <div className="th-add" style={{ top: lanesBottom, height: newRowHeight(lanes) }}>
              <ZoneButton icon={<IconPlus />} name={t('workshop:track.add')} disabled={busy || !ready} onClick={onAddTrack} />
            </div>
          ) : null}
        </div>
        <div className="tlc" ref={waveRef}>
          <WaveformCanvas
            className="aw-tl-wave"
            duration={extent}
            view={view}
            onViewChange={onViewChange}
            time={transport.time}
            following={transport.playing}
            onSeek={(time) => transport.seek(Math.min(time, duration))}
            onPress={canvas.onPress && ((event, at) => canvas.onPress(event, { ...at, scrollY }))}
            onContextMenu={canvas.onContextMenu && ((event, at) => canvas.onContextMenu(event, { ...at, scrollY }))}
            onHover={canvas.onHover && ((at) => canvas.onHover(at && { ...at, scrollY }))}
            cursor={canvas.cursor}
            zoomLocked={canvas.zoomLocked}
            repaintKey={themeEpoch}
            paint={paint}
            paintOverlay={paintOverlay}
            label={t('workshop:timeline.waveform.label')}
          />
          {edges.map((edge) => {
            // La bande ne remonte pas sur la règle : ses derniers pixels restent à l'aiguille.
            const top = Math.max(RULER_HEIGHT, edge.y - EDGE_GRAB_PX);
            return (
              <Tooltip key={edge.index} text={resizeTip} placement="below" asChild>
                <div
                  className="tl-rz"
                  style={{ top, height: edge.y + EDGE_GRAB_PX + 1 - top }}
                  onPointerDown={(event) => startResize(event, edge.index)}
                />
              </Tooltip>
            );
          })}
          {status === 'failed' ? <div className="aw-wave-note" role="alert">{t('workshop:source.peaks.failed')}</div> : null}
          {status === 'loading' ? <div className="aw-wave-note">{t('workshop:timeline.loading')}</div> : null}
        </div>
      </div>

      <div className="zbar">
        <ZoneTransport transport={transport} duration={duration} disabled={!hasWork} onGoStart={onGoStart} />
        <div className="zg mid">
          <ZoneButton icon={<IconMarkIn />} name={withShortcut(t('workshop:tool.markIn'), shortcuts.audioMarkIn)} detail={t('workshop:bar.markIn.timeline')} onClick={onMarkIn} />
          <ZoneButton icon={<IconMarkOut />} name={withShortcut(t('workshop:tool.markOut'), shortcuts.audioMarkOut)} detail={t('workshop:bar.markOut.timeline')} onClick={onMarkOut} />
        </div>
        <div className="zg act">
          <ZoneButton icon={<IconCutRange />} className="aw-cut-btn" name={t('workshop:tool.cut')} detail={hasMarks ? t('workshop:bar.cut.detail') : t('workshop:tool.cut.needMarks')} disabled={gestureDisabled} onClick={onCut} />
          <ZoneButton icon={<IconKeepRange />} className="aw-keep-btn" name={t('workshop:tool.keep')} detail={hasMarks ? t('workshop:tool.keep.detail') : t('workshop:tool.cut.needMarks')} disabled={gestureDisabled} onClick={onKeep} />
          <ZoneButton
            icon={<IconRecipe />} name={t('workshop:tool.extract')}
            detail={t('workshop:bar.extract.timeline')}
            disabled={!hasWork || busy || extractBusy || (hasMarks && !range.ok)} onClick={onExtract}
          />
          <ZoneButton icon={<IconCutCursor />} pressed={cutter} name={t('workshop:bar.split')} detail={t('workshop:bar.split.detail')} disabled={!hasWork || busy} onClick={onSplit} />
          <ZoneButton icon={<IconFlag />} name={t('workshop:bar.marker')} detail={t('workshop:bar.marker.detail')} disabled={!ready || busy} onClick={onMarker} />
        </div>
        <div className="zg fad">
          <ZoneButton icon={<IconFadeIn />} name={t('workshop:bar.fadeIn')} detail={t('workshop:bar.fade.detail')} disabled={!canFade} onClick={() => onFade('in')} />
          <ZoneButton icon={<IconFadeOut />} name={t('workshop:bar.fadeOut')} detail={t('workshop:bar.fade.detail')} disabled={!canFade} onClick={() => onFade('out')} />
          <ZoneButton icon={<IconCrossfade />} name={t('workshop:bar.crossfade')} detail={t('workshop:bar.crossfade.detail')} disabled={!canCrossfade} onClick={onCrossfade} />
        </div>
        <div className="zg zm">
          <span className="zb-zoom">
            <IconZoomOut />
            <Tooltip text={t('workshop:bar.zoom')} placement="above">
              <input
                type="range" min="0" max="100" aria-label={t('workshop:bar.zoom')}
                value={zoomToSlider(view.zoom)}
                onChange={(event) => onViewChange({ zoom: sliderToZoom(event.target.value), anchor: { time: transport.time, x: null } })}
              />
            </Tooltip>
            <IconZoomIn />
          </span>
          <ZoneButton icon={<IconZoomFit />} name={t('workshop:bar.fit')} detail={t('workshop:bar.fit.detail')} onClick={onFit ?? (() => onViewChange({ zoom: ZOOM_MIN, anchor: null }))} />
        </div>
      </div>
      {transportError ? <div className="aw-error" role="alert">{transportError}</div> : null}
    </section>
  );
}
