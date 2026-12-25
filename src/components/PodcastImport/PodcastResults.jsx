import { translateImport as t } from '../../i18n/importPresentation.js';
import './PodcastResults.css';

export function PodcastResults({ search }) {
  const { results, busy, choose } = search;
  return (
    <div className="podcast-results">
      <small role="status">
        {busy ? t('import:podcast.loading.progress')
          : results === null ? t('import:podcast.search.directory')
            : results.length ? t('import:podcast.search.found', { total: results.length })
              : t('import:podcast.search.empty')}
      </small>
      {!!results?.length && (
        <ul aria-label={t('import:podcast.search.results')}>
          {results.map(({ collectionId, collectionName, artistName, trackCount, feedUrl }) => (
            <li key={collectionId}>
              <button type="button" disabled={busy || !feedUrl} onClick={() => choose(feedUrl)}>
                <strong>{collectionName}</strong>
                <span>{[artistName, trackCount != null && t('import:podcast.episodes.count', { count: trackCount })].filter(Boolean).join(' · ')}</span>
                {!feedUrl && <span>{t('import:podcast.search.unavailable')}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
