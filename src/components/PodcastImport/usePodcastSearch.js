import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getIntlLocale } from '../../i18n/language.js';
import { translateImport as t } from '../../i18n/importPresentation.js';

export function isPodcastAddress(text) {
  return /^[a-z][a-z\d+.-]*:\/\//i.test(text) || (!/\s/.test(text) && /^[^.]*\..*\//.test(text));
}

export function usePodcastSearch({ url, setUrl, loadFeed, loading, setError, resetFollow, loadedUrl }) {
  // Seule l’adresse alimente le suivi, même après un retour aux résultats.
  const [input, setInput] = useState(null);
  const [results, setResults] = useState(null);
  const [searching, setSearching] = useState(false);
  const request = useRef(0);
  const opening = useRef(false);
  useEffect(() => () => { request.current++; }, []);

  const value = input ?? url;
  const term = value.trim();
  const address = isPodcastAddress(term);
  const busy = loading || searching;

  function updateSource(next) {
    if (loadedUrl && next.trim() !== loadedUrl) resetFollow();
    setUrl(next);
  }

  function change(text) {
    request.current++;
    setResults(null);
    setSearching(false);
    setError('');
    setInput(text);
    updateSource(isPodcastAddress(text.trim()) ? text : '');
  }

  async function choose(feedUrl) {
    if (loading || opening.current || !feedUrl) return;
    opening.current = true;
    if (feedUrl !== url.trim()) updateSource(feedUrl);
    try {
      await loadFeed(feedUrl);
    } finally {
      opening.current = false;
    }
  }

  async function submit(event) {
    event?.preventDefault();
    if (!term || busy) return;
    if (address) return choose(term);
    const id = ++request.current;
    setSearching(true);
    setResults(null);
    setError('');
    try {
      const country = getIntlLocale().slice(-2).toLowerCase();
      const rows = await invoke('search_podcasts', { term, country });
      if (id === request.current) setResults(rows);
    } catch (error) {
      if (id === request.current) setError(error);
    } finally {
      if (id === request.current) setSearching(false);
    }
  }

  const label = busy ? t('import:podcast.loading.progress')
    : address ? t('import:podcast.load.action') : t('import:podcast.search.action');
  return { value, change, choose, submit, results, busy, label };
}
