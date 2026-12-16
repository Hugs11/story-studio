import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { useMemo, useRef, useState } from 'react';
import { MediaExplorer } from '../MediaExplorer/MediaExplorer';
import { RenderQueuePanel } from '../RenderQueuePanel/RenderQueuePanel';
import { SDQueuePanel } from '../SDQueuePanel/SDQueuePanel';
import { collectMediaLibrary } from '../../store/mediaLibrary';
import { read, write } from '../../store/persistentSettings';
import { jobsHaveErrors, queueBadge } from '../../store/production/queueBadge.js';
import { QueueErrorMark } from './QueueErrorMark.jsx';
import './BottomWorkspacePanel.css';

const DEFAULT_HEIGHT = 270;
const MIN_HEIGHT = 180;
const MAX_HEIGHT = 600;

function loadHeight(storageKey) {
  const raw = Number(read(storageKey));
  return Number.isFinite(raw) && raw >= MIN_HEIGHT && raw <= MAX_HEIGHT ? raw : DEFAULT_HEIGHT;
}

export function BottomWorkspacePanel({
  heightKey,
  activeTab,
  onActiveTabChange,
  onClose,
  project,
  projectEpoch,
  pathAudit,
  sdJobs,
  xttsJobs,
  mediaLibraryPaths,
  advancedMediaUsages = null,
  onImportStories,
  onImportMedia,
  onImportMediaFolder,
  onRegenerateImage,
  onClearAiDone,
  onRemoveImageJob,
  onRemoveAudioJob,
  getAudioUsage,
  getImageUsage,
  onSelectNode,
  onRevealGraphNode,
  renderQueue,
  // Les raccords vers l'éditeur graphe dont la file a besoin pour peindre
  // le compte rendu détaillé d'un travail graphe. `null` sans projet graphe
  // ouvert — la ligne reste consultable, les gestes qui demandent un canvas
  // disparaissent.
  renderQueueAdvanced = null,
  mediaTags,
  onAddMediaTag,
  onRemoveMediaTag,
  onDeleteMedia,
  onRenameMedia,
  onMediaCatalogChanged,
  workspaceDir = '',
  projectName = '',
  onMediaCreated,
  mediaToolRequest,
  onAcknowledgeMediaToolRequest,
  onInvalidateMediaToolRequest,
  onValidateMediaToolRequest,
  pendingMediaReveal = null,
  onMediaRevealConsumed,
}) {
  const { t } = useCommonTranslation();
  const [height, setHeight] = useState(() => loadHeight(heightKey));
  const dragRef = useRef(null);

  const activeCount = renderQueue.jobs.filter((job) => job.status === 'pending' || job.status === 'running').length;
  const aiJobs = useMemo(() => [...sdJobs, ...xttsJobs], [sdJobs, xttsJobs]);
  const aiActiveCount = aiJobs.filter((job) => (
    job.status === 'pending' || job.status === 'submitting' || job.status === 'running'
  )).length;
  const aiDoneCount = aiJobs.filter((job) => job.status === 'done').length;
  const queueMark = queueBadge({ activeCount, hasErrors: jobsHaveErrors(renderQueue.jobs) });
  const aiMark = queueBadge({ activeCount: aiActiveCount, hasErrors: jobsHaveErrors(aiJobs), hasResults: aiDoneCount > 0 });
  const mediaCount = useMemo(
    () => collectMediaLibrary({
      project, statusByPath: pathAudit, sdJobs, xttsJobs,
      extraPaths: mediaLibraryPaths, advancedUsages: advancedMediaUsages,
    }).length,
    [project, pathAudit, sdJobs, xttsJobs, mediaLibraryPaths, advancedMediaUsages],
  );
  const tabClassName = (tab) => [
    'bottom-workspace-tab',
    `bottom-workspace-tab--${tab}`,
    activeTab === tab ? 'is-active' : '',
  ].filter(Boolean).join(' ');

  function handleResizeMouseDown(e) {
    e.preventDefault();
    const startY = e.clientY;
    const startH = height;

    function onMove(ev) {
      const delta = startY - ev.clientY;
      const next = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, startH + delta));
      setHeight(next);
      dragRef.current = next;
    }

    function onUp() {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (dragRef.current != null) {
        write(heightKey, String(dragRef.current));
        dragRef.current = null;
      }
    }

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  return (
    <section className="bottom-workspace-panel" style={{ height }}>
      <div className="bottom-workspace-resize-handle" onMouseDown={handleResizeMouseDown} />
      <div className="bottom-workspace-tabs">
        <button
          type="button"
          className={tabClassName('media')}
          onClick={() => onActiveTabChange('media')}
        >{t('common:workspace.media.tab')}<span>{mediaCount}</span>
        </button>
        <button
          type="button"
          className={tabClassName('queue')}
          onClick={() => onActiveTabChange('queue')}
        >{t('common:workspace.renderQueue.tab')}{queueMark === 'active' && <span>{activeCount}</span>}{queueMark === 'error' && <QueueErrorMark />}
        </button>
        <button
          type="button"
          className={tabClassName('ai')}
          onClick={() => onActiveTabChange('ai')}
        >{t('common:workspace.aiQueue.tab')}{aiMark === 'active' ? <span>{aiActiveCount}</span> : aiMark === 'error' ? <QueueErrorMark /> : aiMark === 'done' ? <span>✓</span> : null}
        </button>
        <div className="bottom-workspace-spacer" />
        <button type="button" className="bottom-workspace-close" onClick={onClose} title={t('common:window.minimize.label')}>×</button>
      </div>
      <div className="bottom-workspace-body">
        {activeTab === 'media' ? (
          <MediaExplorer
            project={project}
            projectEpoch={projectEpoch}
            statusByPath={pathAudit}
            sdJobs={sdJobs}
            xttsJobs={xttsJobs}
            extraPaths={mediaLibraryPaths}
            advancedMediaUsages={advancedMediaUsages}
            onImportStories={onImportStories}
            onImportMedia={onImportMedia}
            onImportMediaFolder={onImportMediaFolder}
            onSelectNode={onSelectNode}
            onRevealGraphNode={onRevealGraphNode}
            mediaTags={mediaTags}
            onAddMediaTag={onAddMediaTag}
            onRemoveMediaTag={onRemoveMediaTag}
            onDeleteMedia={onDeleteMedia}
            onRenameMedia={onRenameMedia}
            onMediaCatalogChanged={onMediaCatalogChanged}
            workspaceDir={workspaceDir}
            projectName={projectName}
            onMediaCreated={onMediaCreated}
            mediaToolRequest={mediaToolRequest}
            onAcknowledgeMediaToolRequest={onAcknowledgeMediaToolRequest}
            onInvalidateMediaToolRequest={onInvalidateMediaToolRequest}
            onValidateMediaToolRequest={onValidateMediaToolRequest}
            pendingMediaReveal={pendingMediaReveal}
            onMediaRevealConsumed={onMediaRevealConsumed}
          />
        ) : activeTab === 'queue' ? (
          <RenderQueuePanel
            embedded
            jobs={renderQueue.jobs}
            onRemove={renderQueue.removeJob}
            onCancel={renderQueue.cancelJob}
            onClearDone={renderQueue.clearDone}
            onClose={onClose}
            advanced={renderQueueAdvanced}
          />
        ) : (
          <SDQueuePanel
            embedded
            imageJobs={sdJobs}
            audioJobs={xttsJobs}
            onRemoveImage={onRemoveImageJob}
            onRemoveAudio={onRemoveAudioJob}
            getAudioUsage={getAudioUsage}
            getImageUsage={getImageUsage}
            onRegenerateImage={onRegenerateImage}
            onClearDone={onClearAiDone}
            onClose={onClose}
          />
        )}
      </div>
    </section>
  );
}
