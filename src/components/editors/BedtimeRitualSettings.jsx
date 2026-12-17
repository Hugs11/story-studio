import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { BEDTIME_STORY_COUNTS, DEFAULT_BEDTIME_STORY_COUNT, ritualSourceSummary } from '../../store/bedtimeRitual.js';
import { useProjectContext } from '../../store/ProjectContext';
import { TextImagePromptModal } from '../TextImageGenerator/TextImagePromptModal';
import { generateTextImage } from '../TextImageGenerator/generateTextImage';
import { Select } from '../common/Select';
import { Button } from '../common/Button';
import { Toggle } from '../common/Toggle';
import { UserMessage } from '../common/UserMessage';
import { formatDuration } from '../MediaExplorer/durationLabel';
import { pathKey } from '../../utils/fileUtils.js';
import { AudioField } from './AudioField';
import { ImageField } from './ImageField';

const COUNTS = BEDTIME_STORY_COUNTS.map((value) => ({ value, label: String(value) }));
export function BedtimeRitualSettings({ project, onChange }) {
  const { t } = useTranslation('tree');
  const media = [
    { field: 'title', audio: 'titleAudio', image: 'titleImage', heading: t('tree:ritual.title'), audioLabel: t('tree:ritual.titleAudio'), imageLabel: t('tree:ritual.titleImage'), audioRef: 'tree:ritual.titleAudio' },
    { field: 'message', audio: 'messageAudio', image: 'messageImage', heading: t('tree:ritual.message'), audioLabel: t('tree:ritual.messageAudio'), imageLabel: t('tree:ritual.messageImage'), audioRef: 'tree:ritual.messageAudio' },
  ];
  const { onMediaCreated, readWorkEpoch, workspaceDir, mediaStorage } = useProjectContext();
  const labelId = useId();
  const [imageField, setImageField] = useState(null);
  const [imagesBusy, setImagesBusy] = useState(false);
  const [imageError, setImageError] = useState(null);
  const [estimate, setEstimate] = useState(null);
  const [estimating, setEstimating] = useState(false);
  const { ritual } = project.globalOptions ?? {};
  const update = (patch) => onChange('ritual', (current) => ({ ...current, ...patch }));
  async function toggle(enabled) {
    const config = {
      count: DEFAULT_BEDTIME_STORY_COUNT, sourceMenuId: null, title: t('tree:ritual.defaultTitle'), message: t('tree:ritual.defaultMessage'),
      ...ritual, enabled,
    };
    onChange('ritual', config);
    if (!enabled) return;
    const epoch = readWorkEpoch?.();
    const isCurrent = () => readWorkEpoch?.() === epoch;
    setImageError(null);
    setImagesBusy(true);
    try {
      for (const { field, image } of media) {
        if (!isCurrent()) return;
        if (config[image] || !config[field]?.trim()) continue;
        try {
          const path = await generateTextImage(config[field], workspaceDir, { mediaStorage });
          if (!isCurrent()) return;
          onChange('ritual', (current) => current?.enabled && !current[image] && current[field] === config[field]
            ? { ...current, [image]: path } : current);
          onMediaCreated?.(path);
        } catch (error) {
          if (isCurrent()) setImageError(error);
        }
      }
    } finally {
      if (isCurrent()) setImagesBusy(false);
    }
  }
  const menus = [{ value: '', label: t('tree:ritual.all') }];
  const collectMenus = (entries, parents = []) => {
    for (const entry of entries ?? []) {
      if (entry.type !== 'menu') continue;
      const path = [...parents, entry.name || t('tree:media.menu.fallback')];
      menus.push({ value: entry.id, label: path.join(' / ') });
      collectMenus(entry.children, path);
    }
  };
  if (ritual?.enabled) collectMenus(project.rootEntries);
  const source = ritual?.sourceMenuId ?? '';
  const summary = ritual?.enabled ? ritualSourceSummary(project.rootEntries, source, ritual.count) : null;
  if (summary && !summary.sourceExists) menus.push({ value: source, label: t('tree:ritual.missingFolder'), disabled: true });
  const estimateKey = summary?.count ? JSON.stringify([summary.count, ...summary.paths]) : null;
  async function estimateDuration() {
    setEstimating(true);
    try {
      const results = await invoke('probe_media_files', { paths: [...new Set(summary.paths)] });
      const byPath = new Map(results.map((result) => [pathKey(result.path), result.duration_secs]));
      const durations = summary.paths.map((path) => byPath.get(pathKey(path)));
      const seconds = durations.every((duration) => Number.isFinite(duration) && duration > 0)
        ? durations.reduce((sum, duration) => sum + duration, 0) * summary.count / durations.length : null;
      setEstimate({ key: estimateKey, seconds });
    } catch {
      setEstimate({ key: estimateKey, seconds: null });
    } finally {
      setEstimating(false);
    }
  }

  return (
    <section className="card">
      <label className="sequence-control">
        <Toggle on={ritual?.enabled === true} onChange={toggle} disabled={imagesBusy} ariaLabel={t('tree:ritual.label')} />
        <span className="card-title">{t('tree:ritual.label')}</span>
      </label>
      {summary && (
        <div className="editor-setting-stack">
          {imageError && <div className="info-box warn"><UserMessage value={imageError} /></div>}
          <label htmlFor={`${labelId}-count`}>{t('tree:ritual.count')}</label>
          <Select id={`${labelId}-count`} value={ritual.count} options={COUNTS} onChange={(count) => update({ count })} />
          <label htmlFor={`${labelId}-source`}>{t('tree:ritual.source')}</label>
          <Select id={`${labelId}-source`} value={source} options={menus} onChange={(sourceMenuId) => update({ sourceMenuId: sourceMenuId || null })} />
          <p className="card-copy">{summary.poolSize === 1 && summary.count > 1
            ? t('tree:ritual.singleStory') : t('tree:ritual.repeats')}</p>
          {!summary.candidates && (
            <p className="info-box warn">{summary.sourceExists ? t('tree:ritual.emptyPool') : t('tree:ritual.missingFolder')}</p>
          )}
          {summary.candidates > 0 && (summary.count < ritual.count || summary.poolSize < summary.candidates) && (
            <p className="info-box warn">{t('tree:ritual.limit', { steps: summary.count, stories: summary.poolSize })}</p>
          )}
          {estimateKey && (
            <div className="field-row">
              <Button size="sm" onClick={estimateDuration} disabled={estimating}>{t('tree:ritual.estimate')}</Button>
              <span role="status">{estimate?.key === estimateKey && (estimate.seconds === null
                ? t('tree:ritual.estimateUnavailable')
                : t('tree:ritual.estimatedDuration', { duration: formatDuration(estimate.seconds) }))}</span>
            </div>
          )}
          {media.map(({ field, audio, image, heading, audioLabel, imageLabel, audioRef }) => (
            <div className="editor-setting-stack" key={field}>
              <label htmlFor={`${labelId}-${field}`}>{heading}</label>
              <input id={`${labelId}-${field}`} className="field-input" maxLength={200} value={ritual[field]}
                onChange={(event) => update({ [field]: event.target.value })} />
              <AudioField
                label={audioLabel} labelRef={{ key: audioRef }} file={ritual[audio]}
                ttsTextSuggestion={ritual[field]} ttsFilenameHint={`rituel-${field}`}
                xttsTarget={{ kind: 'bedtimeRitual', field, previousText: ritual[field], previousPath: ritual[audio] }}
                mediaTarget={{ kind: 'bedtimeRitual', field: audio }}
                onPick={(path) => update({ [audio]: path })} onClear={() => update({ [audio]: null })}
              />
              <ImageField
                fieldId={`ritual:${image}`} label={imageLabel} file={ritual[image]}
                mediaTarget={{ kind: 'bedtimeRitual', field: image }}
                onPick={(path) => update({ [image]: path })} onClear={() => update({ [image]: null })}
                extraActions={[{ key: 'generate-text', onClick: () => setImageField({ image, text: ritual[field], epoch: readWorkEpoch?.() }) }]}
              />
            </div>
          ))}
        </div>
      )}
      {imageField && (
        <TextImagePromptModal defaultText={imageField.text}
          onCancel={() => setImageField(null)}
          onConfirm={(path) => {
            if (readWorkEpoch?.() === imageField.epoch) {
              update({ [imageField.image]: path });
              onMediaCreated?.(path);
            }
            setImageField(null);
          }}
        />
      )}
    </section>
  );
}
