// « Images des histoires » d'un import podcast ou YouTube : mode, propositions et choix relus.
//
// Rien n'est écrit ici : ni fichier, ni projet. Le mode de départ est celui retenu par le suivi de
// la source dans le projet ouvert, sinon les miniatures d'origine. Mode et choix sont rangés
// par source : ils survivent au filtre, à la pagination, au changement de piste audio et au retour.
import { useEffect, useMemo, useRef, useState } from 'react';
import { translateImport as t } from '../i18n/importPresentation.js';
import { useMediaTranslation } from '../i18n/useMediaTranslation.js';
import { findProjectSubscription, normalizeSubscriptionUrl } from '../store/mediaSubscriptionSource.js';
import { IMPORT_IMAGE_MODE } from '../store/mediaSubscriptions.js';
import {
  identifiedEpisodes, importEpisodeId, importImageOrigin, importPictogramKey, importPictogramKeys, saveImportChoices,
} from './importChoices.js';

const NO_CHOICES = new Map();
const NOTHING_COMPUTED = Object.freeze({ list: null, language: null, pages: 0, suggestions: new Map(), failed: false });

// Un titre fourni par l'application (« Épisode 3 », « Vidéo ») ne dit rien de l'histoire.
function authorTitle(item) {
  const title = String(item?.title ?? '');
  const number = title.match(/\d+/)?.[0];
  const proposed = title === t('import:names.video.fallback')
    || (number !== undefined && title === t('import:names.episode.numbered', { number }));
  return proposed ? '' : title;
}

/**
 * `pages` : listes d'épisodes chargées, dans l'ordre de la source (une seule pour un podcast). Les
 * voisins d'un titre sont figés : sa page et les précédentes, quels que soient cases et filtre.
 * `offered` : l'import crée bien des histoires. `packLanguage` : langue du pack ouvert, si connue.
 */
export function useImportPictograms({ source, url, pages, sourceImageUrl = null, offered = true, packLanguage = '' }) {
  const { language } = useMediaTranslation();
  const sourceKey = normalizeSubscriptionUrl(url);
  const [bySource, setBySource] = useState({});
  const [computed, setComputed] = useState(NOTHING_COMPUTED);
  const computedRef = useRef(computed);
  computedRef.current = computed;
  const remembered = useMemo(
    () => (offered && url ? findProjectSubscription(source, url)?.imageMode : null) ?? IMPORT_IMAGE_MODE.ORIGINAL,
    [offered, source, url],
  );
  const saved = bySource[sourceKey];
  const mode = saved?.mode ?? remembered;
  const choices = saved?.choices ?? NO_CHOICES;
  const active = offered && mode === IMPORT_IMAGE_MODE.PICTOGRAMS;
  const list = pages[0] ?? null;
  const pageCount = pages.length;

  const identified = useMemo(() => identifiedEpisodes(pages.flat()), [pages]);
  const pageOf = useMemo(() => new Map(pages.flatMap((items, page) => items.map((item) => [importEpisodeId(item), page]))), [pages]);
  const contexts = useMemo(() => {
    if (!active) return [];
    const titles = pages.map((items) => items.map(authorTitle));
    return titles.map((_, page) => titles.slice(0, page + 1).flat().filter(Boolean));
  }, [active, pages]);

  const current = computed.list === list && computed.language === language ? computed : NOTHING_COMPUTED;

  useEffect(() => {
    if (!active || !list) return undefined;
    let cancelled = false;
    async function compute() {
      const known = computedRef.current;
      const reusable = known.list === list && known.language === language && !known.failed;
      const suggestions = new Map(reusable ? known.suggestions : []);
      let page = reusable ? known.pages : 0;
      try {
        if (page >= pageCount) return;
        const { appPictogramCatalog, appPictogramListSuggestions } = await import('./appPictograms.js');
        await appPictogramCatalog().ensureNames(language);
        for (; page < pageCount; page += 1) {
          const results = await appPictogramListSuggestions({
            titles: pages[page].map(authorTitle), context: contexts[page], packLanguage,
          }, language);
          if (cancelled) return;
          pages[page].forEach((item, position) => suggestions.set(importEpisodeId(item), results[position]));
          setComputed({ list, language, pages: page + 1, suggestions: new Map(suggestions), failed: false });
        }
      } catch (error) {
        void import('../utils/logger.js').then(({ logger }) => logger.warn('pictograms:import-suggestions-failed', error));
        // Sans moteur, chaque épisode garde son image d'origine et l'import reste possible.
        if (!cancelled) setComputed({ list, language, pages: pageCount, suggestions, failed: true });
      }
    }
    void compute();
    return () => { cancelled = true; };
    // Les pages déjà chargées ne changent pas : seul leur nombre compte, pour une même liste.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, list, language, packLanguage, pageCount]);

  const state = { choices, suggestions: current.suggestions };
  const pending = active && pageCount > 0 && current.pages < pageCount;
  const update = (change) => setBySource((all) => ({
    ...all, [sourceKey]: { mode, choices, ...change(all[sourceKey]?.choices ?? NO_CHOICES) },
  }));

  return {
    offered,
    active,
    mode,
    pending,
    failed: active && current.failed,
    sourceImageUrl,
    setMode: (next) => update(() => ({ mode: next })),
    saveDraft: (draft) => update((known) => ({ choices: saveImportChoices(known, draft) })),
    choices,
    /** Image prévue d'une ligne : `{ key }`, `{ origin }`, ou `null` tant que sa page se calcule. */
    imageOf(item) {
      const id = importEpisodeId(item);
      const known = identified.has(id);
      if (known && !choices.has(id) && !current.suggestions.has(id) && pending) return null;
      const key = known ? importPictogramKey(id, state) : null;
      return key ? { key } : { origin: importImageOrigin(item, sourceImageUrl) };
    },
    /** Lignes d'une relecture, dans l'ordre donné ; les autres sont comptées. */
    reviewTargets(items) {
      const targets = [];
      for (const item of items) {
        const id = importEpisodeId(item);
        if (!identified.has(id)) continue;
        targets.push({
          id,
          target: Object.freeze({ nodeType: 'story', entryId: id }),
          name: String(item.title ?? '').trim(),
          observed: null,
          origin: importImageOrigin(item, sourceImageUrl),
          suggestion: { title: authorTitle(item), neighbours: contexts[pageOf.get(id)] ?? [], packLanguage },
          suggestions: current.suggestions.get(id),
        });
      }
      return { targets, ignored: { unidentified: items.length - targets.length } };
    },
    /** Ce que l'import reçoit : mode confirmé et dessins à poser ; `null` si le choix n'est pas offert. */
    importRequest(items) {
      if (!offered) return null;
      return { mode, keys: active ? importPictogramKeys(items, identified, state) : new Map() };
    },
  };
}
