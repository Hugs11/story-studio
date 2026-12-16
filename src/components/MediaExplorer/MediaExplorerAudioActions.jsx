import { lazy, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { MEDIA_TOOL_ACTIONS } from '../../store/mediaToolSurface';
import { useProjectContext } from '../../store/ProjectContext';
import { isTtsAvailable } from '../../store/xttsSettings';
import { IconActionButton, IconActionGlyph, IconActionGroup } from '../common/IconActionBar';
import { ListMusic, Mic, Speech } from '../icons/LucideLocal';
import { renderDeferred } from '../renderDeferred';

const RecordModal = lazy(() => import('../RecordModal/RecordModal')
  .then((module) => ({ default: module.RecordModal })));
const GenerateVoiceModal = lazy(() => import('../GenerateVoiceModal/GenerateVoiceModal')
  .then((module) => ({ default: module.GenerateVoiceModal })));
const LIBRARY_LABEL = { key: 'media:usage.label.library' };

export function MediaExplorerAudioActions({ projectEpoch, onRecordingSaved, onNewMontage }) {
  const { t } = useMediaTranslation();
  const { workspaceDir, savePath, xttsSettings, onUpdateXttsSettings, onQueueXttsGenerate } = useProjectContext();
  const [audioTool, setAudioTool] = useState(null);
  const canRecord = projectEpoch != null && Boolean(workspaceDir);
  const canGenerateVoice = canRecord && isTtsAvailable(xttsSettings);
  const recordLabel = t('media:explorer.record.tooltip');
  const voiceLabel = t('media:explorer.voice.tooltip');
  const destination = t('media:explorer.createAudio.destination');
  const closeAudioTool = () => setAudioTool(null);

  return (
    <>
      <IconActionGroup className="media-create-audio-actions">
        <IconActionButton
          label={t('media:explorer.newMontage.label')}
          tooltip={t('media:explorer.newMontage.tooltip')}
          disabled={!canRecord}
          onClick={onNewMontage}
        >
          <IconActionGlyph Icon={ListMusic} />
        </IconActionButton>
        <IconActionButton
          data-media-tool={MEDIA_TOOL_ACTIONS.RECORD}
          label={recordLabel}
          tooltip={<>{recordLabel}<br />{destination}</>}
          disabled={!canRecord}
          onClick={() => setAudioTool('record')}
        >
          <IconActionGlyph Icon={Mic} />
        </IconActionButton>
        <IconActionButton
          data-media-tool={MEDIA_TOOL_ACTIONS.GENERATE_TTS}
          label={voiceLabel}
          tooltip={<>{voiceLabel}<br />{destination}</>}
          disabled={!canGenerateVoice}
          onClick={() => setAudioTool('voice')}
        >
          <IconActionGlyph Icon={Speech} />
        </IconActionButton>
      </IconActionGroup>
      {audioTool && createPortal(
        renderDeferred(audioTool === 'record' ? (
          <RecordModal
            workspaceDir={workspaceDir}
            onSaved={(path) => {
              onRecordingSaved(path);
              closeAudioTool();
            }}
            onClose={closeAudioTool}
          />
        ) : (
          <GenerateVoiceModal
            savePath={savePath}
            xttsSettings={xttsSettings}
            labelRef={LIBRARY_LABEL}
            initialText=""
            target={{ kind: 'mediaLibrary', projectEpoch }}
            onUpdateXttsSettings={onUpdateXttsSettings}
            onQueueGenerate={onQueueXttsGenerate}
            onClose={closeAudioTool}
          />
        )),
        document.body,
      )}
    </>
  );
}
