import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useRoutedAudioPreview } from '../../audio/useRoutedAudioPreview.js';
import { USAGE_WORKSHOP } from '../../audio/transportRouting.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { useProjectContext } from '../../store/ProjectContext';
import { mediaUsageLabel } from '../MediaExplorer/usageLabel.js';
import { inspectAudioRecipeSource } from '../../store/audioRecipes.js';
import { withProjectMediaOutput } from '../../store/projectMediaOutput.js';
import { acquireStoryMergeLock, isStoryMergeRunning, subscribeStoryMerge } from '../../store/storyMergeLock.js';
import { inspectTrimSources, parseTrimSeconds, trimPreview, trimRange, trimSounds } from '../../store/soundTrim.js';
import { Button } from '../common/Button';
import { ContentDialog } from '../common/ContentDialog.jsx';
import { NotificationToast } from '../common/NotificationToast.jsx';
import { Loader2 } from '../icons/LucideLocal.jsx';
import { framesToSeconds } from './workshopRecipe.js';
import { presentWorkshopError } from './workshopErrors.js';
import { formatSpan } from './workshopTimeline.js';
import './SoundTrimDialog.css';

export function SoundTrimDialog({ selection, onCreated, onClose }) {
  const { t, language } = useMediaTranslation();
  const decimal = (1.1).toLocaleString(language)[1];
  const duration = frames => formatSpan(framesToSeconds(frames), decimal);
  const context = useProjectContext();
  const { readWorkEpoch } = context;
  const [epoch] = useState(readWorkEpoch);
  const [rows, setRows] = useState(selection);
  const [loaded, setLoaded] = useState(0);
  const [start, setStart] = useState('0');
  const [end, setEnd] = useState('0');
  const [sample, setSample] = useState(selection[0].path);
  const [failures, setFailures] = useState(null);
  const [progress, setProgress] = useState(null);
  const [stopping, setStopping] = useState(false);
  const [done, setDone] = useState(0);
  const active = useRef(null);
  const created = useRef([]);
  const locked = useSyncExternalStore(subscribeStoryMerge, isStoryMergeRunning, isStoryMergeRunning);

  useEffect(() => {
    const controller = new AbortController();
    void inspectTrimSources(selection, inspectAudioRecipeSource, controller.signal, (results, count) => {
      setRows(results);
      setLoaded(count);
    });
    return () => {
      controller.abort();
      active.current?.abort();
    };
  }, [selection]);

  const from = parseTrimSeconds(start);
  const to = parseTrimSeconds(end);
  const loading = loaded < selection.length;
  const valid = from != null && to != null;
  const plan = rows.map(row => ({ ...row, range: trimRange(row.source?.length, from, to) }));
  const witness = plan.find(row => row.path === sample);
  const preview = useRoutedAudioPreview(USAGE_WORKSHOP, witness?.path, { rewindOnPause: true });
  const busy = progress != null;
  const canListen = !busy && witness?.range && !witness.range.short;
  const canApply = valid && from + to > 0 && !loading && plan.some(row => !row.range?.short);
  const sameProject = () => readWorkEpoch() === epoch;

  function listen(last) {
    void preview.playRange(...trimPreview(witness.range, last));
  }

  async function apply() {
    const lock = acquireStoryMergeLock({ notice: false });
    if (!lock) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    try {
      let pending = plan.filter(row => !row.range?.short);
      setProgress({ current: 1, total: failures?.length ?? pending.length });
      await preview.release();
      if (failures) {
        const retry = await inspectTrimSources(failures, inspectAudioRecipeSource, signal,
          (_, current) => setProgress({ current, total: failures.length, reading: true }));
        pending = retry.map(row => ({ ...row, range: trimRange(row.source?.length, from, to) }));
      }
      const failed = await trimSounds(pending, {
        env: {
          ...context, projectEpoch: epoch, isSameProject: sameProject,
          addAudioRecipe: (path, recipe) => { created.current.push(path); context.addAudioRecipe(path, recipe); },
        },
        invoke, runWithOutput: withProjectMediaOutput, signal,
        onProgress: current => setProgress({ current, total: pending.length }),
      });
      if (!failed) {
        onClose();
        return;
      }
      // Une durée inconnue avant la relance peut à présent se révéler trop courte.
      for (const row of pending) {
        if (row.range?.short) failed.push({ ...row, error: { key: 'workshop:trim.short' } });
      }
      // Les sons raccourcis prennent la sélection : recouper dans la foulée ne repart pas des originaux.
      onCreated(created.current);
      if (!failed.length) setDone(plan.filter(row => !row.range?.short).length);
      else setFailures(failed);
    } finally {
      lock.release();
      active.current = null;
      setProgress(null);
    }
  }

  function cancel() {
    if (!busy) return onClose();
    setStopping(true);
    active.current?.abort();
  }

  // eslint-disable-next-line i18next/no-literal-string -- Gravité de la carte commune, pas un texte.
  if (done) return <NotificationToast visible severity="success"
    title={t('workshop:trim.done', { count: done })} detail={t('workshop:trim.done.detail')} onClose={onClose} />;

  return (
    <ContentDialog className="sound-trim" label={t('workshop:trim.title')} busy={busy} onClose={onClose}>
      <div className="dialog-header"><h2>{t('workshop:trim.title')}</h2></div>
      {!failures && <>
        <div className="dialog-message">{t('workshop:trim.effect')}</div>
        <div className="sound-trim-controls">
          <label>{t('workshop:trim.start')}
            <input value={start} disabled={busy} aria-invalid={from == null}
              onChange={event => { void preview.release(); setStart(event.target.value); }} />
          </label>
          <label>{t('workshop:trim.end')}
            <input value={end} disabled={busy} aria-invalid={to == null}
              onChange={event => { void preview.release(); setEnd(event.target.value); }} />
          </label>
        </div>
        <div className="sound-trim-controls">
          <label>{t('workshop:trim.sample')}
            <select value={sample} disabled={busy} onChange={event => { void preview.release(); setSample(event.target.value); }}>
              {rows.map(row => <option key={row.path} value={row.path}>{row.name}</option>)}
            </select>
          </label>
          {preview.playing ? <Button onClick={preview.release}>{t('workshop:trim.stop')}</Button> : <>
            <Button disabled={!canListen} onClick={() => listen(false)}>{t('workshop:trim.listenStart')}</Button>
            <Button disabled={!canListen} onClick={() => listen(true)}>{t('workshop:trim.listenEnd')}</Button>
          </>}
        </div>
        {preview.error && <div role="alert">{presentWorkshopError(preview.error)}</div>}
      </>}
      {failures && <div className="dialog-message">{t('workshop:trim.failed')}</div>}
      <div className="sound-trim-list">
        <table>
          {!failures && <thead><tr>
            <th>{t('workshop:trim.sound')}</th><th>{t('workshop:trim.before')}</th><th>{t('workshop:trim.after')}</th>
          </tr></thead>}
          <tbody>{(failures ?? plan).map(row => (
            <tr key={row.path}>
              <td title={row.path}>{row.name}{row.projectUsedCount > 0 && <small>{mediaUsageLabel(row)}</small>}</td>
              {row.error ? <td colSpan={2}>{presentWorkshopError(row.error)}</td> : <>
                <td>{row.source ? duration(row.source.length) : '—'}</td>
                <td>{row.range?.short ? t('workshop:trim.short') : row.range ? duration(row.range.outFrame - row.range.inFrame) : '—'}</td>
              </>}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="dialog-actions">
        <span role="status">{(busy || loading) && <Loader2 className="sound-trim-spinner" aria-hidden="true" />}{stopping ? t('workshop:trim.stopping')
          : progress?.reading ? t('workshop:trim.loading', progress)
          : busy ? t('workshop:trim.progress', progress)
          : loading ? t('workshop:trim.loading', { current: loaded, total: rows.length })
          : locked ? t('workshop:merge.running') : null}</span>
        <Button onClick={cancel} disabled={stopping}>{failures && !busy ? t('workshop:window.close') : t('workshop:ask.cancel')}</Button>
        {!busy && <Button variant="primary" disabled={locked || !canApply || !sameProject()} onClick={apply}>
          {failures ? t('workshop:trim.retry') : t('workshop:trim.apply')}
        </Button>}
      </div>
    </ContentDialog>
  );
}
