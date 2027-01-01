import { normalizeSearchText } from '../../utils/frenchText.js';
import { TechnicalDetail } from '../common/UserMessage';
import { Trans } from 'react-i18next';
import { translateImport as t, importFollowStatusText as followStatusText } from '../../i18n/importPresentation.js';
import { useMessageLanguage } from '../../i18n/useMessageLanguage.js';
import {presentUserMessage, presentStoredError } from '../../i18n/userMessage.js';
import { episodeMeta } from './episodeMeta.js';
import { usePodcastSearch } from './usePodcastSearch.js';
import { PodcastResults } from './PodcastResults.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AppModalPortal } from '../common/AppModalPortal';
import { SEARCH_INPUT_PROPS } from '../common/searchInputProps.js';
import { Check, Loader2, Rss, Search, X } from '../icons/LucideLocal';
import { FollowedSourceNotice, FollowedSourceChoices } from '../MediaSubscriptions/FollowedImportSource.jsx';
import { useImportDestination } from '../MediaSubscriptions/useImportDestination.jsx';
import { useFollowedImportSource, useSubscriptionFollow } from '../MediaSubscriptions/useSubscriptionFollow';
import { ImportImagePreview, ImportImagesField } from '../Pictograms/ImportPictograms';
import { useImportPictograms } from '../../pictograms/useImportPictograms.js';
import './PodcastImportModal.css';

const NO_PAGES = [];

// `storyImages` : l'import crée des histoires illustrables (ni Médias, ni projet simple).
export function PodcastImportModal({
  onImport, onClose, toLibrary = false, storyImages = !toLibrary, packLanguage = '', initialSource = null, onManageSubscriptions = null,
  projectIndex, defaultMenuId,
}) {
  useMessageLanguage();
  const [phase, setPhase] = useState('url');
  const { url, setUrl, sources: followedSources, followed } = useFollowedImportSource('podcast');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [feed, setFeed] = useState(null);
  const [loadedUrl, setLoadedUrl] = useState('');
  const [selected, setSelected] = useState(() => new Set());
  const [query, setQuery] = useState('');
  const destination = useImportDestination(
    'podcast', loadedUrl, storyImages && !toLibrary ? projectIndex : null, defaultMenuId,
  );
  const subscriptionFollow = useSubscriptionFollow('podcast', initialSource);
  const { follow, sourceLoaded: followSourceLoaded, reset: resetFollow, toggle: toggleFollow } = subscriptionFollow;
  const followEnabled = follow.enabled;
  const feedLoadRequestRef = useRef(0);
  const loadedUrlRef = useRef('');
  loadedUrlRef.current = loadedUrl;

  const initialSourceUrl = initialSource?.url?.trim() ?? '';

  useEffect(() => () => {
    feedLoadRequestRef.current += 1;
  }, []);

  const loadFeed = useCallback(async (sourceUrl) => {
    const trimmed = sourceUrl.trim();
    if (!trimmed) return;
    const requestId = ++feedLoadRequestRef.current;
    setLoading(true);
    setError('');
    try {
      const result = await invoke('fetch_podcast_feed', { url: trimmed, proposedEpisodeName: t('import:names.episode.numbered', { number: '{{number}}' }) });
      if (requestId !== feedLoadRequestRef.current) return;
      setFeed(result);
      setLoadedUrl(trimmed);
      setSelected(new Set());
      setQuery('');
      setPhase('episodes');
      followSourceLoaded(trimmed, loadedUrlRef.current);
    } catch (err) {
      if (requestId === feedLoadRequestRef.current) setError(err);
    } finally {
      if (requestId === feedLoadRequestRef.current) setLoading(false);
    }
  }, [followSourceLoaded]);

  useEffect(() => {
    if (!initialSourceUrl) return;
    setUrl(initialSourceUrl);
    void loadFeed(initialSourceUrl);
  }, [initialSourceUrl, loadFeed]);

  const episodes = feed?.episodes ?? [];
  const pendingIds = useMemo(() => (
    loadedUrl && loadedUrl === initialSourceUrl
      ? new Set(initialSource?.pendingIds ?? [])
      : new Set()
  ), [initialSource?.pendingIds, initialSourceUrl, loadedUrl]);
  const normalizedQuery = normalizeSearchText(query.trim());
  const visibleEpisodes = useMemo(
    () => [...(normalizedQuery
      ? episodes.filter((ep) => normalizeSearchText(ep.title).includes(normalizedQuery))
      : episodes)].sort((left, right) => Number(pendingIds.has(right.id)) - Number(pendingIds.has(left.id))),
    [episodes, normalizedQuery, pendingIds],
  );

  const pages = useMemo(() => (feed?.episodes ? [feed.episodes] : NO_PAGES), [feed]);
  const images = useImportPictograms({
    source: 'podcast', url: loadedUrl, pages, sourceImageUrl: feed?.imageUrl ?? null, offered: storyImages, packLanguage,
  });
  const chosenEpisodes = useMemo(() => episodes.filter((ep) => selected.has(ep.id)), [episodes, selected]);

  const search = usePodcastSearch({
    url, setUrl, loadFeed, loading, setError, resetFollow, loadedUrl,
  });

  function toggleEpisode(id) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAllVisible() {
    setSelected((current) => {
      const next = new Set(current);
      for (const ep of visibleEpisodes) next.add(ep.id);
      return next;
    });
  }

  function clearSelection() {
    setSelected(new Set());
  }

  function handleImport() {
    if (selected.size === 0 ? !subscriptionFollow.canSubmitAlone : images.pending) return;
    const chosen = chosenEpisodes;
    const subscriptionRequest = {
      ...subscriptionFollow.requestFields(),
      source: 'podcast',
      url: loadedUrl,
      title: feed?.title || t('import:podcast.default.title'),
      baselineIds: [...new Set(episodes.map((episode) => episode.id).filter(Boolean))],
      baselineComplete: true,
    };
    // Sans `onProgress` : la fenêtre se ferme, la progression s'affiche dans la bannière commune.
    onImport(chosen, feed, { ...destination.options, subscriptionRequest, images: images.importRequest(chosen) });
    onClose();
  }

  return (
    <AppModalPortal>
      <div
        className="podcast-modal"
        role="dialog"
        aria-label={t('import:podcast.modal.title')}
        onClick={(event) => event.stopPropagation()}
      >
        {phase === 'url' ? (
          <>
            <header className="podcast-head">
              <span className="podcast-head-icon"><Rss /></span>
              <span className="podcast-head-title">{t('import:podcast.modal.title')}</span>
              <span className="podcast-spacer" />
              <button type="button" className="podcast-icon-btn" aria-label={t('common:dialog.close.label')} onClick={onClose} disabled={loading}>
                <X />
              </button>
            </header>

            <div className="podcast-body">
              <form onSubmit={search.submit}>
                <label className="podcast-field-label" htmlFor="podcast-url-input">{t('import:podcast.feedAddress.label')}</label>
                <label className="podcast-search">
                  <Rss />
                  <input
                    {...SEARCH_INPUT_PROPS}
                    id="podcast-url-input"
                    type="text"
                    placeholder={t('import:podcast.url.placeholder')}
                    value={search.value}
                    onChange={(event) => search.change(event.target.value)}
                    disabled={loading}
                    autoFocus
                  />
                </label>
              </form>
              <PodcastResults search={search} />
              {error && <div className="podcast-error" role="alert">{presentStoredError(error)}<TechnicalDetail value={presentUserMessage(error).technicalDetail} /></div>}
              <FollowedSourceChoices id="podcast-followed-sources" sources={followedSources} onChoose={(value) => { resetFollow(); search.change(value); }} disabled={loading} />
              <p className="podcast-hint">
                {toLibrary ? t('import:podcast.modal.libraryHint') : t('import:podcast.modal.storyHint')}
              </p>
              {followed ? <FollowedSourceNotice followed={followed} onManage={onManageSubscriptions} /> : (
                <label className="podcast-follow-toggle">
                <input
                  type="checkbox"
                  checked={followEnabled}
                  disabled={loading}
                  onChange={(event) => toggleFollow(event.target.checked)}
                />
              <span>
                <strong>{t('import:podcast.follow.label')}</strong>
                <small>{t('import:podcast.follow.hint')}</small>
                <small>{followStatusText(follow)}</small>
              </span>
              </label>
              )}
            </div>

            <footer className="podcast-foot">
              <button type="button" className="podcast-btn podcast-btn-ghost" onClick={onClose} disabled={loading}>{t('common:dialog.cancel.label')}</button>
              <span className="podcast-spacer" />
              <button
                type="button"
                className="podcast-btn podcast-btn-primary"
                onClick={search.submit}
                disabled={search.busy || !search.value.trim()}
              >
                {search.busy && <Loader2 className="podcast-spin" />}
                {search.label}
              </button>
            </footer>
          </>
        ) : (
          <>
            <header className="podcast-head">
              <span className="podcast-head-icon"><Rss /></span>
              <span className="podcast-head-title" title={feed?.title}>{feed?.title || t('import:podcast.default.title')}</span>
              <span className="podcast-head-count">
                {t('import:podcast.episodes.count', { count: episodes.length })}
              </span>
              <span className="podcast-spacer" />
              <button type="button" className="podcast-icon-btn" aria-label={t('common:dialog.close.label')} onClick={onClose}>
                <X />
              </button>
            </header>

            <div className="podcast-subhead">
              {followed ? <FollowedSourceNotice followed={followed} onManage={null} /> : (
                <label className="podcast-follow-toggle">
                <input
                  type="checkbox"
                  checked={followEnabled}
                  disabled={loading}
                  onChange={(event) => toggleFollow(event.target.checked)}
                />
              <span>
                <strong>{t('import:podcast.follow.label')}</strong>
                <small>{t('import:podcast.follow.hint')}</small>
                <small>{followStatusText(follow)}</small>
              </span>
              </label>
              )}
              <div className="podcast-toolbar">
                <label className="podcast-search">
                  <Search />
                  <input
                    {...SEARCH_INPUT_PROPS}
                    type="text"
                    placeholder={t('import:podcast.filter.placeholder')}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
                <div className="podcast-bulk">
                  <button type="button" className="podcast-seg" onClick={selectAllVisible}>{t('import:media.selectAll.action')}</button>
                  <button type="button" className="podcast-seg" onClick={clearSelection} disabled={selected.size === 0}>{t('import:media.clearSelection.action')}</button>
                </div>
              </div>
            </div>

            <div className="podcast-scroll">
              {visibleEpisodes.length === 0 ? (
                <div className="podcast-empty">
                  <Search />
                  <span>{t('import:podcast.filter.empty')}</span>
                </div>
              ) : (
                visibleEpisodes.map((ep) => {
                  const checked = selected.has(ep.id);
                  const isNew = pendingIds.has(ep.id);
                  const meta = episodeMeta(ep);
                  return (
                    <button
                      type="button"
                      key={ep.id}
                      className={`podcast-row${checked ? ' is-selected' : ''}${isNew ? ' is-new' : ''}`}
                      aria-pressed={checked}
                      onClick={() => toggleEpisode(ep.id)}
                    >
                      <span className="podcast-row-check">{checked ? <Check /> : null}</span>
                      <div className="podcast-row-main">
                        <div className="podcast-row-title-line">
                          <div className="podcast-row-name" title={ep.title}>{ep.title}</div>
                          {isNew && <span className="podcast-new-badge">{t('import:media.new.badge')}</span>}
                        </div>
                        {meta && <div className="podcast-row-meta">{meta}</div>}
                      </div>
                      <ImportImagePreview images={images} item={ep} />
                    </button>
                  );
                })
              )}
            </div>
            {images.offered ? (
              <div className="podcast-images"><ImportImagesField images={images} selected={chosenEpisodes} /></div>
            ) : null}

            <footer className="podcast-foot">
              <button type="button" className="podcast-btn podcast-btn-ghost" onClick={() => setPhase('url')}>{t('import:media.back.action')}</button>
              {destination.field ?? <span className="podcast-spacer" />}
              <span className="podcast-foot-status"><Trans i18nKey="import:media.selected.count" count={selected.size} components={{ strong: <b /> }} /></span>
              <button
                type="button"
                className="podcast-btn podcast-btn-primary"
                onClick={handleImport}
                disabled={selected.size === 0 ? !subscriptionFollow.canSubmitAlone : images.pending}
              >
                {selected.size > 0
                  ? t('import:podcast.import.action', { count: selected.size })
                  : (subscriptionFollow.canSubmitAlone ? (follow.subscriptionId ? t('import:media.follow.save') : t('import:media.follow.enable')) : t('import:media.import.action'))}
              </button>
            </footer>
          </>
        )}
      </div>
    </AppModalPortal>
  );
}
