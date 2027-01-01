import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useLocalFile } from '../../hooks/useLocalFile';
import { AppModalPortal } from '../common/AppModalPortal';
import { Button } from '../common/Button';
import { Select } from '../common/Select';
import { Tooltip } from '../common/Tooltip';
import { SEARCH_INPUT_PROPS } from '../common/searchInputProps.js';
import { Check, ChevronLeft, ChevronRight, History, Star, X } from '../icons/LucideLocal';
import { appPictogramCatalog, appPictogramSuggestions, appRecognizePictogram } from '../../pictograms/appPictograms.js';
import { pictogramDataLanguage, pictogramName, pictogramUrl } from '../../pictograms/catalog.js';
import {
  buildPictogramEntries, LIBRARY_TABS, libraryView, PICTOGRAM_THEMES, presentPictogramCount,
} from '../../pictograms/library.js';
import {
  readPictogramFavorites, readPictogramRecents, subscribePictogramPreferences, togglePictogramFavorite,
} from '../../pictograms/preferences.js';
import { logger } from '../../utils/logger';
import './PictogramLibrary.css';

const PAGE_SIZE = 15;
const FOCUSABLE = 'input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])';
const NO_SUGGESTIONS = Object.freeze({ candidates: [], reliableKey: null });

const ALL_THEMES = '';
// Catalogue de la langue courante : noms (espace i18n `pictograms`), mots-clés, manifeste,
// ordre « jeune public ».
function useCatalogEntries(language, t) {
  const [state, setState] = useState({ language: null, entries: null, failed: false });
  useEffect(() => {
    let cancelled = false;
    const catalog = appPictogramCatalog();
    Promise.all([
      catalog.ensureNames(language), catalog.ensureKeywords(language), catalog.ensureManifest(), catalog.ensureYoungOrder(),
      catalog.ensureRules().catch(() => null),
    ])
      .then(([, keywords, manifest, youngOrder, rules]) => {
        if (cancelled) return;
        const entries = buildPictogramEntries({
          manifest, keywords, nameOf: (key) => pictogramName(t, key), leading: youngOrder?.keys ?? [],
        });
        const languageRules = rules?.languages[pictogramDataLanguage(language)];
        setState({ language, entries, languageRules, failed: false });
      })
      .catch((error) => {
        logger.warn('pictograms:catalog-load-failed', error);
        if (!cancelled) setState({ language, entries: null, failed: true });
      });
    return () => { cancelled = true; };
  }, [language, t]);
  return state.language === language ? state : { language, entries: null, failed: false };
}

// Suggestions du titre, calculées une fois pour la cible capturée à l'ouverture.
function useSuggestions(suggestion, language) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    let cancelled = false;
    if (!suggestion) { setResult(NO_SUGGESTIONS); return undefined; }
    appPictogramSuggestions(suggestion, language)
      .then((value) => { if (!cancelled) setResult(value); })
      .catch((error) => {
        logger.warn('pictograms:suggestions-failed', error);
        if (!cancelled) setResult(NO_SUGGESTIONS);
      });
    return () => { cancelled = true; };
  // La source est figée à l'ouverture ; un changement de langue de l'interface la recalcule.
  }, [language]);
  return result;
}

// Dessins reconnus dans l'image actuelle (mêmes octets qu'un PNG du catalogue).
function useRecognizedCurrent(file, missing) {
  const [keys, setKeys] = useState([]);
  useEffect(() => {
    let cancelled = false;
    if (!file || missing) return undefined;
    appRecognizePictogram(file).then((found) => { if (!cancelled) setKeys(found); });
    return () => { cancelled = true; };
  }, [file, missing]);
  return keys;
}

function usePictogramPreferences() {
  const [state, setState] = useState(() => ({ favorites: readPictogramFavorites(), recents: readPictogramRecents() }));
  useEffect(() => subscribePictogramPreferences(() => {
    setState({ favorites: readPictogramFavorites(), recents: readPictogramRecents() });
  }), []);
  return state;
}

// Image actuelle du champ ; illisible ou indécodable, elle est annoncée introuvable plutôt
// que laissée en cadre noir.
function CurrentImage({ file, missingText }) {
  const url = useLocalFile(file);
  const [failedUrl, setFailedUrl] = useState(null);
  if (!url) return null;
  if (failedUrl === url) return <span className="pictogram-library__screen-note">{missingText}</span>;
  return <img src={url} alt="" onError={() => setFailedUrl(url)} />;
}

/**
 * Fenêtre « Choisir un pictogramme ». Rien ne change tant que le choix n'est pas validé ;
 * pendant la validation, la fenêtre reste occupée et refuse une seconde validation.
 * `suggestion` (`{ title, neighbours, packLanguage }`, figé à l'ouverture) place les
 * suggestions du titre en tête de « Tous ». Sur un champ vide seulement, une suggestion
 * fiable est présélectionnée ; une recherche, une page ou le focus ne choisissent rien.
 * `onConfirm(key)` rend `{ ok: true }` pour fermer, ou `{ ok: false, message }` : le refus
 * est affiché, la fenêtre reste ouverte et n'a plus que « Fermer ». Les récents sont
 * l'affaire de l'appelant, après l'affectation réussie.
 */
export function PictogramLibrary({
  targetName = '', currentFile = null, currentMissing = false, suggestion = null, onConfirm, onClose,
  // Image actuelle qui n'est pas un fichier local (jaquette du catalogue) : rendue telle quelle.
  currentPreview = null,
  // Choix pour un brouillon (relecture d'un lot) : `{ initialKey }`, dessin déjà proposé pour la
  // cible, sélectionné à l'ouverture. Valider ne remplace encore aucune image.
  draft = null,
}) {
  const { t, language } = useMediaTranslation();
  const { t: tPictograms } = useTranslation('pictograms');
  const { entries, languageRules, failed } = useCatalogEntries(language, tPictograms);
  const suggestions = useSuggestions(suggestion, language);
  const recognized = useRecognizedCurrent(currentFile, currentMissing);
  const { favorites, recents } = usePictogramPreferences();
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState(LIBRARY_TABS.ALL);
  const [theme, setTheme] = useState(ALL_THEMES);
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState(draft?.initialKey ?? null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState(null);
  const busyRef = useRef(false);
  const touchedRef = useRef(!!draft?.initialKey);
  const panelRef = useRef(null);
  const searchRef = useRef(null);
  const dismissRef = useRef(null);
  const hasCurrent = !!currentFile || !!currentPreview;

  useEscapeKey(true, () => { if (!busyRef.current) onClose(); });

  // Focus d'entrée sur la recherche ; à la fermeture, rendu au déclencheur.
  useEffect(() => {
    const previous = document.activeElement;
    searchRef.current?.focus({ preventScroll: true });
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);

  // Sur un champ vide, la suggestion fiable est présélectionnée, sauf choix déjà fait.
  useEffect(() => {
    if (hasCurrent || touchedRef.current || !suggestions?.reliableKey || !entries) return;
    if (entries.some((entry) => entry.key === suggestions.reliableKey)) setSelected(suggestions.reliableKey);
  }, [hasCurrent, suggestions, entries]);

  const suggestionByKey = useMemo(
    () => new Map((suggestions?.candidates ?? []).map((candidate) => [candidate.key, candidate])),
    [suggestions],
  );
  const suggestionKeys = useMemo(() => (suggestions?.candidates ?? []).map((candidate) => candidate.key), [suggestions]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  // Compteur des favoris : seulement les dessins présents dans le catalogue chargé.
  const favoriteCount = useMemo(() => presentPictogramCount(entries, favorites), [entries, favorites]);
  const recognizedSet = useMemo(() => new Set(recognized), [recognized]);
  const results = useMemo(() => (entries
    ? libraryView(entries, { tab, theme: theme || null, query, languageRules, suggestions: suggestionKeys, favorites, recents })
    : []), [entries, tab, theme, query, languageRules, suggestionKeys, favorites, recents]);
  const pageCount = Math.max(1, Math.ceil(results.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const visible = results.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const selectedEntry = selected ? entries?.find((entry) => entry.key === selected) ?? null : null;
  const total = entries?.length ?? 0;
  const totalLabel = new Intl.NumberFormat(language).format(total || 1595);
  const showSuggestionsHint = tab === LIBRARY_TABS.ALL && !theme && !query.trim() && currentPage === 0 && suggestionKeys.length > 0;
  // Le dessin déjà en place n'est pas remplacé par lui-même.
  const selectedIsCurrent = !!selected && recognizedSet.has(selected);
  const locked = busy || !!refusal;

  function choose(key) {
    touchedRef.current = true;
    setSelected(key);
  }

  function changeView(update) {
    update();
    setPage(0);
  }

  async function confirm() {
    if (!selected || selectedIsCurrent || busyRef.current || refusal) return;
    busyRef.current = true;
    setBusy(true);
    let outcome;
    try {
      outcome = await onConfirm(selected);
    } catch (error) {
      logger.warn('pictograms:assignment-failed', error);
      outcome = { ok: false, message: presentStoredError(error) };
    }
    busyRef.current = false;
    setBusy(false);
    if (outcome?.ok) { onClose(); return; }
    if (outcome?.error) logger.warn('pictograms:assignment-failed', outcome.error);
    setRefusal(outcome?.message ?? t('media:pictograms.error.write'));
  }

  // Après un refus, le seul bouton restant reçoit le focus : la saisie et la grille sont désactivées.
  useEffect(() => {
    if (refusal) dismissRef.current?.focus();
  }, [refusal]);

  // Tab et Maj+Tab bouclent dans la fenêtre.
  function onKeyDown(event) {
    if (event.key !== 'Tab') return;
    const focusable = [...(panelRef.current?.querySelectorAll(FOCUSABLE) ?? [])];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  }

  // Marque d'une vignette : suggestion fiable, piste, ou image actuelle reconnue.
  function markOf(key) {
    if (recognizedSet.has(key)) return { kind: 'current', label: t('media:pictograms.mark.current') };
    const candidate = suggestionByKey.get(key);
    if (!candidate) return null;
    return candidate.reliable
      ? { kind: 'reliable', label: t('media:pictograms.mark.reliable') }
      : { kind: 'weak', label: t('media:pictograms.mark.weak') };
  }

  const closeLabel = t('media:pictograms.close.action');
  // Une clé fixe par famille du manifeste, et par sorte de marque.
  const themeLabels = {
    'animals-nature': t('media:pictograms.theme.animals-nature'),
    'people-body': t('media:pictograms.theme.people-body'),
    'smileys-emotion': t('media:pictograms.theme.smileys-emotion'),
    'food-drink': t('media:pictograms.theme.food-drink'),
    'travel-places': t('media:pictograms.theme.travel-places'),
    activities: t('media:pictograms.theme.activities'),
    objects: t('media:pictograms.theme.objects'),
    symbols: t('media:pictograms.theme.symbols'),
    flags: t('media:pictograms.theme.flags'),
  };
  const markDetails = {
    reliable: t('media:pictograms.markDetail.reliable'),
    weak: t('media:pictograms.markDetail.weak'),
    current: t('media:pictograms.markDetail.current'),
  };
  const themeOptions = [
    { value: ALL_THEMES, label: t('media:pictograms.theme.all') },
    ...PICTOGRAM_THEMES.map((group) => ({ value: group, label: themeLabels[group] })),
  ];
  const tabs = [
    { id: LIBRARY_TABS.ALL, label: t('media:pictograms.tab.all') },
    { id: LIBRARY_TABS.FAVORITES, label: t('media:pictograms.tab.favorites', { total: favoriteCount }), Icon: Star },
    { id: LIBRARY_TABS.RECENTS, label: t('media:pictograms.tab.recents'), Icon: History },
  ];

  let emptyText = t('media:pictograms.results.empty');
  if (!query.trim() && !theme && tab === LIBRARY_TABS.FAVORITES) emptyText = t('media:pictograms.favorites.empty');
  if (!query.trim() && !theme && tab === LIBRARY_TABS.RECENTS) emptyText = t('media:pictograms.recents.empty');

  let preview;
  if (selectedEntry) {
    const mark = markOf(selectedEntry.key);
    const isFavorite = favoriteSet.has(selectedEntry.key);
    preview = (
      <>
        <div className="pictogram-library__screen"><img src={pictogramUrl(selectedEntry.key)} alt="" /></div>
        <div className="pictogram-library__preview-name">{selectedEntry.name}</div>
        <div className="pictogram-library__preview-theme">{themeLabels[selectedEntry.group] ?? null}</div>
        {mark ? <div className={`pictogram-library__preview-mark is-${mark.kind}`}>{markDetails[mark.kind]}</div> : null}
        <button
          type="button"
          className="pictogram-library__favorite"
          aria-pressed={isFavorite}
          disabled={locked}
          onClick={() => togglePictogramFavorite(selectedEntry.key)}
        >
          <Star aria-hidden="true" fill={isFavorite ? 'currentColor' : 'none'} />
          <span>{isFavorite ? t('media:pictograms.favorite.remove') : t('media:pictograms.favorite.add')}</span>
        </button>
      </>
    );
  } else if (hasCurrent) {
    preview = (
      <>
        <div className="pictogram-library__screen">
          {currentPreview ?? (currentMissing
            ? <span className="pictogram-library__screen-note">{t('media:pictograms.preview.missing')}</span>
            : <CurrentImage file={currentFile} missingText={t('media:pictograms.preview.missing')} />)}
        </div>
        <div className="pictogram-library__preview-name">{t('media:pictograms.preview.current')}</div>
      </>
    );
  } else {
    preview = (
      <>
        <div className="pictogram-library__screen" />
        <div className="pictogram-library__preview-hint">{t('media:pictograms.preview.empty')}</div>
      </>
    );
  }

  return (
    <AppModalPortal className="dialog-overlay">
      <div
        ref={panelRef}
        className="dialog-panel pictogram-library"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pictogram-library-title"
        aria-busy={busy || undefined}
        onKeyDown={onKeyDown}
      >
        <div className="pictogram-library__header">
          <div className="pictogram-library__heading">
            <h2 id="pictogram-library-title">{t('media:pictograms.dialog.title')}</h2>
            {targetName ? <p className="pictogram-library__target">{targetName}</p> : null}
          </div>
          <button
            type="button"
            className="pictogram-library__close"
            onClick={onClose}
            disabled={busy}
            aria-label={closeLabel}
          >
            <X aria-hidden="true" />
          </button>
        </div>

        <div className="pictogram-library__search">
          <input
            {...SEARCH_INPUT_PROPS}
            ref={searchRef}
            type="search"
            className="field-input"
            value={query}
            disabled={locked}
            onChange={(event) => { const { value } = event.target; changeView(() => setQuery(value)); }}
            placeholder={t('media:pictograms.search.placeholder', { total: totalLabel })}
            aria-label={t('media:pictograms.search.label')}
          />
          <Select
            className="pictogram-library__theme"
            value={theme}
            options={themeOptions}
            disabled={locked}
            onChange={(value) => changeView(() => setTheme(value))}
            aria-label={t('media:pictograms.theme.label')}
          />
        </div>

        <div className="pictogram-library__body">
          <section className="pictogram-library__results" aria-live="polite">
            <div className="pictogram-library__tabs" role="group" aria-label={t('media:pictograms.tab.label')}>
              {tabs.map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`pictogram-library__tab${tab === id ? ' is-active' : ''}`}
                  aria-pressed={tab === id}
                  disabled={locked}
                  onClick={() => changeView(() => setTab(id))}
                >
                  {Icon ? <Icon aria-hidden="true" /> : null}
                  <span>{label}</span>
                </button>
              ))}
            </div>
            {entries ? (
              <>
                <div className="pictogram-library__count">
                  <span>{t('media:pictograms.results.count', { count: results.length })}</span>
                  {showSuggestionsHint ? <span className="pictogram-library__hint">{t('media:pictograms.suggestions.first')}</span> : null}
                </div>
                {results.length === 0
                  ? <div className="pictogram-library__empty">{emptyText}</div>
                  : (
                    <div className="pictogram-library__grid">
                      {visible.map((entry) => {
                        const isSelected = entry.key === selected;
                        const isFavorite = favoriteSet.has(entry.key);
                        const mark = markOf(entry.key);
                        const markId = mark ? `pictogram-mark-${entry.key}` : undefined;
                        return (
                          <Tooltip key={entry.key} text={entry.name} className="pictogram-library__tile-wrap">
                            <button
                              type="button"
                              className={`pictogram-library__tile${isSelected ? ' is-selected' : ''}${mark ? ` is-${mark.kind}` : ''}`}
                              aria-pressed={isSelected}
                              aria-label={entry.name}
                              aria-describedby={markId}
                              data-pictogram={entry.key}
                              data-suggestion={mark?.kind}
                              disabled={locked}
                              onClick={() => choose(entry.key)}
                            >
                              <span className="pictogram-library__tile-screen">
                                <img src={pictogramUrl(entry.key)} alt="" loading="lazy" draggable={false} />
                              </span>
                              <span className="pictogram-library__tile-name">
                                {isFavorite ? <Star aria-hidden="true" className="pictogram-library__tile-star" fill="currentColor" /> : null}
                                {entry.name}
                              </span>
                              {mark ? <span id={markId} className={`pictogram-library__tile-mark is-${mark.kind}`}>{mark.label}</span> : null}
                              {isSelected ? <span className="pictogram-library__tile-check"><Check aria-hidden="true" /></span> : null}
                            </button>
                          </Tooltip>
                        );
                      })}
                    </div>
                  )}
                {pageCount > 1 ? (
                  <div className="pictogram-library__pager">
                    <Button
                      variant="icon"
                      size="sm"
                      onClick={() => setPage(currentPage - 1)}
                      disabled={currentPage === 0 || locked}
                      aria-label={t('media:pictograms.page.previous')}
                    >
                      <ChevronLeft aria-hidden="true" />
                    </Button>
                    <span>{t('media:pictograms.page.position', { page: currentPage + 1, total: pageCount })}</span>
                    <Button
                      variant="icon"
                      size="sm"
                      onClick={() => setPage(currentPage + 1)}
                      disabled={currentPage >= pageCount - 1 || locked}
                      aria-label={t('media:pictograms.page.next')}
                    >
                      <ChevronRight aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </>
            ) : (
              <div className="pictogram-library__empty">
                {failed ? t('media:pictograms.error.catalog') : t('media:pictograms.results.loading')}
              </div>
            )}
          </section>
          <aside className="pictogram-library__preview">
            <div className="pictogram-library__caption">{t('media:pictograms.preview.caption')}</div>
            {preview}
          </aside>
        </div>

        <div className="dialog-actions pictogram-library__actions">
          {refusal ? <p className="pictogram-library__refusal" role="alert">{refusal}</p> : null}
          {refusal ? (
            <Button ref={dismissRef} onClick={onClose}>{closeLabel}</Button>
          ) : (
            <>
              <Button onClick={onClose} disabled={busy}>{t('media:pictograms.cancel.action')}</Button>
              <Button variant="primary" onClick={confirm} disabled={!selected || selectedIsCurrent || busy}>
                {busy
                  ? t('media:pictograms.busy')
                  : hasCurrent && !draft ? t('media:pictograms.replace.action') : t('media:pictograms.choose.action')}
              </Button>
            </>
          )}
        </div>
      </div>
    </AppModalPortal>
  );
}
