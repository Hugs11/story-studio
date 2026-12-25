import { translateImport as t } from '../../i18n/importPresentation.js';
import { FunnelSectionHeader } from '../funnels';
import { Check, Youtube } from '../icons/LucideLocal';

export function chapterTitle(chapter) {
  if (chapter.title) return chapter.title;
  return chapter.startSec === 0 ? t('import:youtube.chapters.beginning') : t('import:youtube.chapters.untitled');
}

function duration(chapter) {
  const seconds = Math.round(chapter.endSec - chapter.startSec);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function YoutubeChapterStep({ groups, onToggle, toLibrary }) {
  return (
    <div className="funnel-step-content youtube-funnel-step youtube-funnel-step--videos">
      <FunnelSectionHeader
        icon={<Youtube />}
        title={groups.length === 1 ? t('import:youtube.chapters.title') : t('import:youtube.chapters.plural')}
        description={toLibrary ? t('import:youtube.chapters.media') : t('import:youtube.chapters.hint')}
      />
      <div className="youtube-funnel-list youtube-chapters">
        {groups.map(({ key, title, chapters }) => (
          <section key={key} aria-label={title}>
            <div className="youtube-chapters-heading">
              <strong className="youtube-funnel-row-name" title={title}>{title}</strong>
              <button type="button" className="youtube-funnel-seg" onClick={() => onToggle(key)}>
                {chapters.every(c => c.checked) ? t('import:youtube.chapters.none') : t('import:youtube.chapters.all')}
              </button>
            </div>
            {chapters.map((chapter, i) => (
              <button
                type="button" key={chapter.startSec} aria-pressed={chapter.checked}
                className={`youtube-funnel-row${chapter.checked ? ' is-selected' : ''}`}
                onClick={() => onToggle(key, i)}
              >
                <span className="youtube-funnel-check">{chapter.checked && <Check />}</span>
                <span className="youtube-funnel-row-name" title={chapterTitle(chapter)}>{chapterTitle(chapter)}</span>
                <span className="youtube-funnel-row-meta">{duration(chapter)}</span>
              </button>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
