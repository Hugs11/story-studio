// Zone SOURCE de l'atelier : en-tête (nom, durée, « Ce qui partira », Rouvrir le montage),
// gouttière des marques, forme d'onde (clic = aiguille, appui + glisser = poser sur une piste), barre d'icônes
// (transport │ Entrée, Sortie, Écouter la plage │ Poser, Créer un extrait). Sans son : bande d'invite.
import { sourceNeedleHit } from './workshopGestures.js';
import { useCallback, useState } from 'react';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { getCurrentShortcuts, getShortcutLabelMap, withShortcut } from '../../store/keyboardShortcuts.js';
import { Loader2 } from '../icons/LucideLocal';
import { Tooltip } from '../common/Tooltip';
import { useThemeEpoch } from '../AdvancedGraphCanvas/useThemeEpoch.js';
import { WaveformCanvas } from './WaveformCanvas.jsx';
import { ZoneButton } from './ZoneButton.jsx';
import { clock, decimalMark, span } from './workshopFormat.js';
import { presentWorkshopError } from './workshopErrors.js';
import { readCanvasPalette, paintNeedle, paintSource } from './workshopPaint.js';
import { framesToSeconds } from './workshopRecipe.js';
import { shuttleIndicator } from './workshopShuttle.js';
import {
  IconBack, IconChevronDown, IconForward, IconMarkIn, IconMarkOut, IconPause, IconPlay, IconPose, IconRecipe, IconStart,
} from './workshopIcons.jsx';

export function describeRange(range, { markIn, markOut, duration }) {
  if (!range.ok) return translateMedia('workshop:range.invalid');
  if (range.whole && markIn === null && markOut === null) {
    return translateMedia('workshop:range.whole', { duration: span(duration) });
  }
  return translateMedia('workshop:range.marked', {
    start: clock(markIn ?? 0),
    end: clock(markOut ?? duration),
    duration: span(framesToSeconds(range.frames)),
  });
}

export function shuttleText(transport) {
  const t = translateMedia;
  const shuttle = shuttleIndicator(transport.shuttle);
  if (transport.reversePreparing) return t('workshop:shuttle.reversePreparing');
  if (!shuttle) return '';
  return shuttle.direction === 'reverse'
    ? t('workshop:shuttle.reverse', { rate: shuttle.rate })
    : t('workshop:shuttle.forward', { rate: shuttle.rate });
}

/** Transport d'une zone : début, reculer, lecture, avancer, temps / durée, navette. */
export function ZoneTransport({ transport, duration, disabled = false, onGoStart }) {
  const t = translateMedia;
  const shortcuts = getShortcutLabelMap(getCurrentShortcuts());
  const live = shuttleText(transport);
  return (
    <div className="zg tr">
      <ZoneButton icon={<IconStart />} name={withShortcut(t('workshop:bar.start'), shortcuts.audioGoStart)} disabled={disabled} onClick={onGoStart} />
      <ZoneButton icon={<IconBack />} name={t('workshop:bar.back')} disabled={disabled} onClick={() => transport.nudge?.(-5)} />
      <ZoneButton
        icon={transport.playing ? <IconPause /> : <IconPlay />}
        className="go"
        name={withShortcut(t('workshop:tool.play'), shortcuts.audioPlayPause)}
        detail={t('workshop:bar.play.detail')}
        pressed={transport.playing}
        disabled={disabled}
        onClick={transport.playPause}
        onMouseEnter={transport.warm}
        onFocus={transport.warm}
      />
      <ZoneButton icon={<IconForward />} name={t('workshop:bar.forward')} disabled={disabled} onClick={() => transport.nudge?.(5)} />
      <span className="tcode" data-time={transport.time}><b>{clock(transport.time)}</b> / {clock(duration)}</span>
      <span className="aw-shuttle-live" aria-live="polite">{live ? <span className="aw-shuttle">{live}</span> : null}</span>
    </div>
  );
}

export function SourcePanel({
  name, path, duration, peaks, peaksError, view, onViewChange,
  markIn, markOut, range, transport, extract, onMarkIn, onMarkOut, onGoStart, onAskExtract,
  empty = false, active = true, onActivate = undefined, targetIndex = 0, onPressWave = null, dragNeedle, hasRecipe = false,
  reopenLocked = false, reopenTip = '', onReopen = null, height = 72, onResizeStart = null, onPoseMenu = null,
}) {
  const shortcuts = getShortcutLabelMap(getCurrentShortcuts());
  const t = translateMedia;
  const extractTip = extract.status === 'failed' ? t('workshop:tool.extract.unavailable')
    : extract.status === 'pending' ? t('workshop:tool.extract.preparing')
      : extract.busy ? t('workshop:tool.extract.busy')
        : t('workshop:tool.extract.detail');
  const extractDisabled = empty || extract.status !== 'ready' || extract.busy;
  const [overNeedle, setOverNeedle] = useState(false);
  const transportError = transport.error ? presentWorkshopError(transport.error) : '';
  const decimal = decimalMark();
  // Le fond ne dépend pas de la position : l'aiguille a son calque (`paintNeedle`), seul repeint pendant la lecture.
  const themeEpoch = useThemeEpoch();
  const paint = useCallback((context, geometry) => paintSource(context, geometry, {
    peaks, duration, markIn, markOut, time: null, active, targetIndex, decimal, palette: readCanvasPalette(context.canvas),
  }), [themeEpoch, peaks, duration, markIn, markOut, active, targetIndex, decimal]);
  const paintOverlay = useCallback((context, geometry) => paintNeedle(context, geometry, {
    palette: readCanvasPalette(context.canvas), time: transport.time, active,
  }), [themeEpoch, transport.time, active]);

  return (
    <section
      className={`zone src-sec${active ? ' act' : ''}${empty ? ' empty' : ''}`}
      data-listen={transport.listen ?? 'direct'}
      data-active={active ? 'true' : 'false'}
      aria-label={t('workshop:source.title')}
      onPointerDownCapture={onActivate}
      onFocusCapture={onActivate}
    >
      <header className="zh">
        <span className="zt">{t('workshop:source.title')}</span>
        <span className="zn" title={path}>
          {empty ? <small style={{ marginLeft: 0 }}>{t('workshop:source.none')}</small> : <>{name}<small>{span(duration)}</small></>}
        </span>
        <div className="zr">
          {empty ? null : (
            <Tooltip text={t('workshop:source.piece.tip')} placement="below">
              <span className={`piece${range.ok ? '' : ' dis'}`}>
                <span className="lbl">{t('workshop:source.piece.label')} <b>{describeRange(range, { markIn, markOut, duration })}</b></span>
              </span>
            </Tooltip>
          )}
          {!empty && hasRecipe ? (
            <ZoneButton
              icon={<IconRecipe />}
              className="lab"
              name={t('workshop:source.reopen')}
              detail={reopenTip || (reopenLocked ? t('workshop:source.reopen.locked') : t('workshop:source.reopen.detail'))}
              disabled={reopenLocked}
              onClick={onReopen}
            ><span className="t">{t('workshop:source.reopen')}</span></ZoneButton>
          ) : null}
        </div>
      </header>

      <div className="zbody" style={empty ? undefined : { height: 26 + height }}>
        {empty ? null : (
          <div className="zgut">
            <div className="gm">{t('workshop:source.marks')}</div>
            <div className="gd">{t('workshop:source.mark.in', { time: markIn === null ? '—' : clock(markIn) })}</div>
            <div className="gd">{t('workshop:source.mark.out', { time: markOut === null ? '—' : clock(markOut) })}</div>
          </div>
        )}
        <div className="cvwrap">
          {empty ? (
            <div className="src-empty">{t('workshop:source.empty')}</div>
          ) : peaks ? (
            <WaveformCanvas
              className="aw-src-wave"
              duration={duration}
              view={view}
              onViewChange={onViewChange}
              time={transport.time}
              following={transport.playing}
              onSeek={transport.seek}
              cursor={overNeedle ? 'pointer' : undefined}
              onHover={at => setOverNeedle(!!at && sourceNeedleHit(at, transport.time))}
              onPress={(event, at) => sourceNeedleHit(at, transport.time)
                ? dragNeedle(event, at, transport, duration)
                : onPressWave?.(event, at)}
              repaintKey={themeEpoch}
              paint={paint}
              paintOverlay={paintOverlay}
              label={t('workshop:source.waveform.label')}
            />
          ) : peaksError ? (
            <div className="src-empty" role="alert">{t('workshop:source.peaks.failed')}</div>
          ) : (
            <div className="src-empty">{t('workshop:source.loading')}</div>
          )}
        </div>
      </div>

      {empty ? null : (
        <div className="zbar">
          <ZoneTransport transport={transport} duration={duration} onGoStart={onGoStart} />
          <div className="zg mid">
            <ZoneButton icon={<IconMarkIn />} name={withShortcut(t('workshop:tool.markIn'), shortcuts.audioMarkIn)} detail={t('workshop:bar.markIn.source')} onClick={onMarkIn} />
            <ZoneButton icon={<IconMarkOut />} name={withShortcut(t('workshop:tool.markOut'), shortcuts.audioMarkOut)} detail={t('workshop:bar.markOut.source')} onClick={onMarkOut} />
            {/* Écouter la plage : absente de la maquette, gardée à côté des marques. */}
            <ZoneButton
              icon={transport.listening ? <IconPause /> : <IconPlay />}
              className="aw-listen"
              name={t('workshop:tool.listen')}
              detail={t('workshop:tool.listen.detail')}
              pressed={transport.listening}
              disabled={!range.ok}
              onClick={() => (transport.listening ? transport.pause() : transport.listenRange(markIn ?? 0, markOut ?? duration))}
              onMouseEnter={transport.warm}
            />
          </div>
          <div className="zg act">
            <ZoneButton
              icon={<><IconPose /><IconChevronDown /></>}
              className="chv"
              name={t('workshop:bar.pose')}
              detail={t('workshop:bar.pose.detail')}
              disabled={!range.ok || extract.busy || !onPoseMenu}
              onClick={(event) => onPoseMenu?.(event.currentTarget.getBoundingClientRect())}
            />
            <ZoneButton
              icon={extract.status === 'pending' || extract.busy ? <Loader2 className="aw-spin" /> : <IconRecipe />}
              className="aw-extract-btn"
              name={t('workshop:tool.extract')}
              detail={extractTip}
              aria-busy={extract.status === 'pending' || extract.busy}
              disabled={extractDisabled}
              onClick={onAskExtract}
            />
          </div>
        </div>
      )}
      {empty || !onResizeStart ? null : (
        <Tooltip text={t('workshop:source.resize')} placement="below">
          <div className="rz" onPointerDown={onResizeStart} />
        </Tooltip>
      )}
      {transportError ? <div className="aw-error" role="alert">{transportError}</div> : null}
    </section>
  );
}
