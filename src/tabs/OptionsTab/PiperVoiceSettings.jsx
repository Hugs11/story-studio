import { useNumberPreference } from '../../hooks/useNumberPreference.js';
import { usePiperPreview } from '../../hooks/usePiperPreview.js';
import { presentTechnicalMessage } from '../../i18n/userMessage.js';
import { Select } from '../../components/common/Select.jsx';
import { TechnicalDetail, UserMessage } from '../../components/common/UserMessage.jsx';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/common/Button';
import { PIPER_LANGUAGE_OPTIONS } from '../../store/xttsSettings';

export function PiperVoiceSettings({
  piperVoices,
  piperProvision,
  piperLanguage,
  piperVoice,
  piperSpeed,
  updatePiperLanguage,
  updatePiperVoice,
  updatePiperSpeed,
  preparePiperVoice, markInstalled, clearProvision,
}) {
  const { t } = useTranslation('settings');
  const speedInput = useNumberPreference(piperSpeed, updatePiperSpeed);
  const visibleVoices = piperVoices.filter((voice) => voice.language === piperLanguage);
  const preview = usePiperPreview({
    voice: piperVoice, speed: piperSpeed, language: piperLanguage,
    installed: visibleVoices.find((voice) => voice.id === piperVoice)?.installed,
    onInstalled: markInstalled,
  });
  const voiceOptions = visibleVoices.length > 0
    ? visibleVoices
    : [{ id: piperVoice, label: piperVoice, installed: false }];

  return (
    <div className="xtts-settings">
      <div className="opts-row-sub" style={{ marginBottom: 8 }}>{t('settings:piper.help.description')}</div>
      <div className="xtts-grid">
        <label className="xtts-label">{t('settings:voice.language.label')} <Select
            className="xtts-input"
            value={piperLanguage}
            onChange={updatePiperLanguage}
            disabled={piperVoices.length === 0}
            aria-label={t('settings:voice.language.label')}
            options={PIPER_LANGUAGE_OPTIONS.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
          />
        </label>

        <label className="xtts-label">{t('settings:voice.voice.label')} <Select
            className="xtts-input"
            value={piperVoice}
            onChange={updatePiperVoice}
            disabled={piperVoices.length === 0}
            aria-label={t('settings:voice.voice.label')}
            options={voiceOptions.map(voice => ({
              value: voice.id,
              label: voice.installed ? voice.label : t('settings:piper.voice.download', { name: voice.label }),
            }))}
          />
        </label>

        <label className="xtts-label">
          {t('settings:piper.speed.label', { speed: piperSpeed.toFixed(2) })}
          <input
            className="xtts-input"
            type="number"
            min="0.5"
            max="1.5"
            step="0.05"
            {...speedInput}
            onChange={event => {
              preview.stop();
              speedInput.onChange(event);
            }}
          />
        </label>
      </div>

      <div className="xtts-actions">
        <Button
          onClick={() => { preview.stop(); preparePiperVoice(); }}
          disabled={preview.preparing || piperProvision.state === 'loading' || piperVoices.length === 0}
        >
          {piperProvision.state === 'loading' ? t('settings:piper.download.progress') : t('settings:piper.prepare.action')}
        </Button>
        <Button onClick={() => { clearProvision(); preview.toggle(); }}
          disabled={preview.preparing || piperProvision.state === 'loading' || !visibleVoices.length}>
          {preview.label}
        </Button>
        <span className="opts-row-sub">{t('settings:piper.prepare.description')}</span>
      </div>

      {preview.status && <div className="info-box" role="status">{presentTechnicalMessage(preview.status)}</div>}
      {preview.error && <div className="info-box warn" role="alert"><UserMessage value={preview.error} /></div>}
      {piperProvision.state !== 'idle' && (
        <div className={`info-box ${piperProvision.state === 'error' ? 'warn' : ''}`} role={piperProvision.state === 'error' ? 'alert' : 'status'}>
          {piperProvision.message}<TechnicalDetail value={piperProvision.technicalDetail} />
        </div>
      )}
    </div>
  );
}
