import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useLocalFile } from '../../hooks/useLocalFile';
import { useDiscardCloseGuard } from '../../hooks/useWindowCloseGuard.js';
import { DiscardDialog } from '../AudioWorkshop/DiscardDialog.jsx';
import { AppModalPortal } from '../common/AppModalPortal';
import { Button } from '../common/Button';
import { Tooltip } from '../common/Tooltip';
import { ArrowRight, ChevronLeft, ChevronRight, Folder, House, Pencil, X } from '../icons/LucideLocal';
import { applyAppPictogramBatch, prepareAppPictogramBatch } from '../../pictograms/appPictogramBatch.js';
import {
  addGroupReplacements, applyBatchResults, BATCH_EMPTY_STATE, BATCH_FILTERS, BATCH_RESULT, batchChanges, batchMatches,
  batchReference, batchSummary, batchUnsavedChoices, canChange, chooseRowPictogram, diversifyBatch, filterBatchRows, isChange, isInPlace, pageOfRows,
  PICTOGRAM_CHOICE, removeGroupReplacements, setEmptyRowsChecked, setRowChecked,
} from '../../pictograms/batchDraft.js';
import { pictogramName, pictogramUrl } from '../../pictograms/catalog.js';
import { logger } from '../../utils/logger';
import { PictogramLibrary } from './PictogramLibrary';
import './PictogramBatchDialog.css';

const PAGE_SIZE = 30;
const FOCUSABLE = 'input:not([disabled]), button:not([disabled])';

function CurrentThumb({ file, missing, t }) {
  const url = useLocalFile(missing ? null : file);
  const [failedUrl, setFailedUrl] = useState(null);
  let content = null;
  if (!file) content = <span className="pictogram-batch__screen-note">{t('media:pictograms.batch.row.noImage')}</span>;
  else if (missing || (url && failedUrl === url)) {
    content = <span className="pictogram-batch__screen-note">{t('media:pictograms.batch.row.missing')}</span>;
  } else if (url) content = <img src={url} alt="" onError={() => setFailedUrl(url)} />;
  return <span className={`pictogram-batch__screen${file ? '' : ' is-empty'}`}>{content}</span>;
}

/**
 * Relecture d'un lot : image actuelle → proposition, une case par ligne. Rien n'est écrit avant
 * la validation ; annuler ne crée aucun fichier. La fenêtre reste occupée pendant l'écriture ;
 * si une partie échoue, elle reste ouverte sur les lignes non appliquées et la relance ne
 * refait pas les succès.
 *
 * `request`, figé à l'ouverture : `{ work, targets, ignored }` (`targets` avec leur contexte de
 * suggestion). `host` et `write` : voir `applyPictogramBatch`. `isMissing(path)` : fichier absent.
 * `onClose(applied)` : nombre d'images écrites depuis l'ouverture.
 *
 * `review` : relecture sans projet (import). Rien n'est écrit : `host` et `write` sont inutiles,
 * valider remet le brouillon à `review.confirm(draft)` puis ferme, même sans aucun dessin retenu.
 * `review.restore(draft)` reprend les choix précédents ; `review.texts` nomme l'image d'origine
 * là où un lot parle de l'image du champ : `original(target)`, `column`, `selectAll(total)`,
 * `skipped`, `left(count)`, `confirm` et `facts` (compléments du sous-titre).
 */
export function PictogramBatchDialog({ request, host = null, write = null, isMissing = () => false, review = null, onClose }) {
  const { t, language } = useMediaTranslation();
  const { t: tPictograms } = useTranslation('pictograms');
  const [draft, setDraft] = useState(null);
  const [reference, setReference] = useState(null);
  const [discardAsk, setDiscardAsk] = useState(false);
  const [failed, setFailed] = useState(false);
  const [stale, setStale] = useState(false);
  const [filter, setFilter] = useState(BATCH_FILTERS.ALL);
  const [page, setPage] = useState(0);
  const [editingId, setEditingId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(0);
  const busyRef = useRef(false);
  const panelRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    prepareAppPictogramBatch(request.targets, language)
      .then((value) => {
        if (cancelled) return;
        const opened = review ? review.restore(value) : value;
        setDraft(opened);
        setReference(batchReference(opened));
      })
      .catch((error) => {
        logger.warn('pictograms:batch-prepare-failed', error);
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
    // Cibles et titres sont figés à l'ouverture.
  }, []);

  const close = () => { if (!busyRef.current) onClose(applied); };
  useEscapeKey(true, close);
  // Once the project has changed, no choice can be applied any more.
  const answerDiscard = useDiscardCloseGuard(draft && !stale ? batchUnsavedChoices(draft, reference) : null, setDiscardAsk);

  // Focus d'entrée sur la fenêtre ; à la fermeture, rendu au déclencheur.
  useEffect(() => {
    const previous = document.activeElement;
    panelRef.current?.focus({ preventScroll: true });
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);

  // Une ligne sortie du filtre ou un bouton éteint emporte le focus : il revient à la fenêtre.
  useEffect(() => {
    if (!editingId && !discardAsk && panelRef.current && !panelRef.current.contains(document.activeElement)) {
      panelRef.current.focus({ preventScroll: true });
    }
  });

  const matches = useMemo(() => (draft ? batchMatches(draft) : null), [draft]);
  const summary = useMemo(() => (draft ? batchSummary(draft, filter, matches) : null), [draft, filter, matches]);
  const diversified = useMemo(() => (draft ? diversifyBatch(draft) : null), [draft]);
  const view = useMemo(
    () => (draft ? pageOfRows(filterBatchRows(draft, filter, matches), page, PAGE_SIZE) : null),
    [draft, filter, matches, page],
  );
  const editing = editingId ? draft?.rows.find((row) => row.id === editingId) ?? null : null;
  const locked = busy || stale;
  const nameOf = (row) => row.name
    || (row.target.nodeType === 'root' ? t('media:pictograms.batch.row.root') : t('media:pictograms.batch.row.unnamed'));
  const targetOf = (id) => request.targets.find((item) => item.id === id) ?? null;

  function showPage(next) {
    setPage(next);
    listRef.current?.scrollTo?.({ top: 0 });
  }

  function showFilter(next) {
    setFilter(next);
    showPage(0);
  }

  async function apply() {
    if (review) {
      review.confirm(draft);
      onClose(0);
      return;
    }
    if (busyRef.current || locked || !summary?.changes) return;
    busyRef.current = true;
    setBusy(true);
    setFailed(false);
    let outcome = null;
    try {
      outcome = await applyAppPictogramBatch({ work: request.work, changes: batchChanges(draft), host, write });
    } catch (error) {
      logger.warn('pictograms:batch-apply-failed', error);
    }
    busyRef.current = false;
    setBusy(false);
    if (!outcome) { setFailed(true); return; }
    if (outcome.stale) { setStale(true); return; }
    const total = applied + outcome.applied;
    const unresolved = [...outcome.results.values()].filter((result) => result.status !== BATCH_RESULT.APPLIED);
    if (unresolved.length === 0) { onClose(total); return; }
    for (const result of unresolved) if (result.error) logger.warn('pictograms:assignment-failed', result.error);
    setApplied(total);
    const next = applyBatchResults(draft, outcome.results);
    setDraft(next);
    setReference(batchReference(next));
    showFilter(BATCH_FILTERS.FAILED);
  }

  // Tab et Maj+Tab bouclent dans la fenêtre.
  function onKeyDown(event) {
    if (event.key !== 'Tab') return;
    const focusable = [...(panelRef.current?.querySelectorAll(FOCUSABLE) ?? [])];
    if (focusable.length === 0) { event.preventDefault(); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && (active === first || active === panelRef.current)) { event.preventDefault(); last.focus(); }
  }

  function resultText(row) {
    switch (row.result?.status) {
      case BATCH_RESULT.APPLIED: return t('media:pictograms.batch.result.applied');
      case BATCH_RESULT.CONFLICT: return t('media:pictograms.batch.result.conflict');
      case BATCH_RESULT.MISSING: return t('media:pictograms.batch.result.missing');
      case BATCH_RESULT.FAILED: return row.result.error?.presentationRef
        ? presentStoredError(row.result.error.presentationRef)
        : t('media:pictograms.error.write');
      default: return null;
    }
  }

  function statusText(row) {
    if (isChange(draft, row)) {
      const name = pictogramName(tPictograms, row.proposal);
      return row.source === PICTOGRAM_CHOICE.MANUAL ? t('media:pictograms.batch.status.manual', { name }) : name;
    }
    if (row.observed) {
      if (!row.proposal) return t('media:pictograms.batch.status.keptNoProposal');
      return isInPlace(draft, row) ? t('media:pictograms.batch.status.inPlace') : t('media:pictograms.batch.status.kept');
    }
    if (!row.proposal) return t('media:pictograms.batch.status.noProposal');
    return review ? review.texts.skipped : t('media:pictograms.batch.status.skipped');
  }

  function renderRow(row) {
    const name = nameOf(row);
    const changes = isChange(draft, row);
    const result = resultText(row);
    const isApplied = row.result?.status === BATCH_RESULT.APPLIED;
    const duplicate = matches.duplicateOf.get(row.id);
    const keptMatch = matches.keptMatchOf.get(row.id);
    const inputId = `pictogram-batch-check-${row.id}`;
    const statusId = `pictogram-batch-status-${row.id}`;
    return (
      <li key={row.id} className="pictogram-batch__row" data-pictogram-row={row.id}>
        <input
          id={inputId}
          type="checkbox"
          checked={changes}
          disabled={locked || !canChange(draft, row)}
          aria-describedby={statusId}
          onChange={(event) => setDraft(setRowChecked(draft, row.id, event.target.checked))}
        />
        <div className="pictogram-batch__text">
          <label htmlFor={inputId} className="pictogram-batch__name">
            {row.target.nodeType === 'menu'
              ? <Folder role="img" aria-label={t('media:pictograms.batch.row.folder')} />
              : null}
            {row.target.nodeType === 'root'
              ? <House role="img" aria-label={t('media:pictograms.batch.row.root')} />
              : null}
            <span>{name}</span>
          </label>
          <div id={statusId} className="pictogram-batch__status">
            {result && !isApplied ? <span className="is-error">{result}</span> : null}
            <span>{isApplied && !changes ? result : statusText(row)}</span>
            {changes && row.observed ? <span className="is-replace">{t('media:pictograms.batch.status.replaces')}</span> : null}
            {duplicate ? <span className="is-warning">{t('media:pictograms.batch.status.duplicate', { name: nameOf(duplicate) })}</span> : null}
            {keptMatch ? <span>{t('media:pictograms.batch.status.keptMatch', { name: nameOf(keptMatch) })}</span> : null}
          </div>
        </div>
        {review ? (
          <span className="pictogram-batch__screen is-empty">
            <span className="pictogram-batch__screen-note">{review.texts.original(targetOf(row.id))}</span>
          </span>
        ) : <CurrentThumb file={row.observed} missing={!!row.observed && isMissing(row.observed)} t={t} />}
        <ArrowRight className="pictogram-batch__arrow" aria-hidden="true" />
        <Tooltip text={t('media:pictograms.batch.row.edit')} disabled={!row.proposal}>
          <button
            type="button"
            className={`pictogram-batch__proposal${changes ? ' is-active' : ''}`}
            aria-label={row.proposal
              ? t('media:pictograms.batch.row.editFor', { name })
              : t('media:pictograms.batch.row.chooseFor', { name })}
            disabled={locked || row.result?.status === BATCH_RESULT.MISSING}
            onClick={() => setEditingId(row.id)}
          >
            {row.proposal
              ? <span className="pictogram-batch__screen"><img src={pictogramUrl(row.proposal)} alt="" draggable={false} /></span>
              : <span>{t('media:pictograms.batch.row.choose')}</span>}
            <Pencil aria-hidden="true" />
          </button>
        </Tooltip>
      </li>
    );
  }

  const filters = summary ? [
    { id: BATCH_FILTERS.ALL, label: t('media:pictograms.batch.filter.all', { total: summary.total }) },
    { id: BATCH_FILTERS.DUPLICATES, label: t('media:pictograms.batch.filter.duplicates', { total: summary.duplicates }) },
    { id: BATCH_FILTERS.NO_PROPOSAL, label: t('media:pictograms.batch.filter.noProposal', { total: summary.withoutProposal }) },
    ...(review ? [] : [{ id: BATCH_FILTERS.ILLUSTRATED, label: t('media:pictograms.batch.filter.illustrated', { total: summary.illustrated }) }]),
    ...(summary.failed > 0 || filter === BATCH_FILTERS.FAILED
      ? [{ id: BATCH_FILTERS.FAILED, label: t('media:pictograms.batch.filter.failed', { total: summary.failed }) }] : []),
  ] : [];
  const { ignored } = request;

  return (
    <>
      <AppModalPortal className="dialog-overlay">
        <div
          ref={panelRef}
          className="dialog-panel pictogram-batch"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pictogram-batch-title"
          aria-busy={busy || (!draft && !failed) || undefined}
          tabIndex={-1}
          onKeyDown={onKeyDown}
        >
          <div className="pictogram-batch__header">
            <div className="pictogram-batch__heading">
              <h2 id="pictogram-batch-title">{t('media:pictograms.batch.title')}</h2>
              <p className="pictogram-batch__facts">
                <span>{t('media:pictograms.batch.selected', { count: request.targets.length })}</span>
                {ignored.archives > 0 ? <span>{t('media:pictograms.batch.ignored.archives', { count: ignored.archives })}</span> : null}
                {ignored.transparent > 0 ? <span>{t('media:pictograms.batch.ignored.transparent', { count: ignored.transparent })}</span> : null}
                {ignored.actions > 0 ? <span>{t('media:pictograms.batch.ignored.actions', { count: ignored.actions })}</span> : null}
                {ignored.others > 0 ? <span>{t('media:pictograms.batch.ignored.others', { count: ignored.others })}</span> : null}
                {review?.texts.facts.map((fact) => <span key={fact}>{fact}</span>)}
              </p>
            </div>
            <button
              type="button"
              className="pictogram-batch__close"
              onClick={close}
              disabled={busy}
              aria-label={t('media:pictograms.close.action')}
            >
              <X aria-hidden="true" />
            </button>
          </div>

          {summary ? (
            <>
              <div className="pictogram-batch__tools">
                <div className="pictogram-batch__filters" role="group" aria-label={t('media:pictograms.batch.filter.label')}>
                  {filters.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      className={`pictogram-batch__filter${filter === id ? ' is-active' : ''}`}
                      aria-pressed={filter === id}
                      disabled={busy}
                      onClick={() => showFilter(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="pictogram-batch__tool-row">
                  <div className="pictogram-batch__duplicates" aria-live="polite">
                    <span className={summary.duplicates ? 'is-warning' : ''}>
                      {summary.duplicates
                        ? t('media:pictograms.batch.duplicates.count', { count: summary.duplicates })
                        : t('media:pictograms.batch.duplicates.none')}
                    </span>
                    {summary.duplicates ? <small>{t('media:pictograms.batch.diversify.hint')}</small> : null}
                  </div>
                  <Button size="sm" disabled={locked || diversified === draft} onClick={() => setDraft(diversified)}>
                    {t('media:pictograms.batch.diversify.action')}
                  </Button>
                </div>
                <div className="pictogram-batch__tool-row">
                  <label className="pictogram-batch__all">
                    <input
                      ref={(element) => { if (element) element.indeterminate = summary.emptyState === BATCH_EMPTY_STATE.PARTIAL; }}
                      type="checkbox"
                      checked={summary.emptyState === BATCH_EMPTY_STATE.ALL}
                      disabled={locked || summary.emptySelectable === 0}
                      onChange={() => setDraft(setEmptyRowsChecked(draft, summary.emptyState !== BATCH_EMPTY_STATE.ALL))}
                    />
                    <span>
                      {review
                        ? review.texts.selectAll(summary.emptySelectable)
                        : t('media:pictograms.batch.select.empty', { total: summary.emptySelectable })}
                    </span>
                  </label>
                  {summary.groupReplacements > 0 ? (
                    <Button size="sm" disabled={locked} onClick={() => setDraft(removeGroupReplacements(draft))}>
                      {t('media:pictograms.batch.replace.remove', { count: summary.groupReplacements })}
                    </Button>
                  ) : summary.replacementsLeft > 0 ? (
                    <Button size="sm" disabled={locked} onClick={() => setDraft(addGroupReplacements(draft))}>
                      {t('media:pictograms.batch.replace.add', { count: summary.replacementsLeft })}
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="pictogram-batch__columns" aria-hidden="true">
                <span>{t('media:pictograms.batch.column.name')}</span>
                <span>{review ? review.texts.column : t('media:pictograms.batch.column.current')}</span>
                <span>{t('media:pictograms.batch.column.proposal')}</span>
              </div>
              <div ref={listRef} className="pictogram-batch__list">
                {view.rows.length > 0
                  ? <ul>{view.rows.map(renderRow)}</ul>
                  : <p className="pictogram-batch__empty">{t('media:pictograms.batch.filter.empty')}</p>}
              </div>
              {view.pageCount > 1 ? (
                <div className="pictogram-batch__pager">
                  <Button
                    variant="icon"
                    size="sm"
                    onClick={() => showPage(view.page - 1)}
                    disabled={view.page === 0 || busy}
                    aria-label={t('media:pictograms.page.previous')}
                  >
                    <ChevronLeft aria-hidden="true" />
                  </Button>
                  <span>{t('media:pictograms.page.position', { page: view.page + 1, total: view.pageCount })}</span>
                  <Button
                    variant="icon"
                    size="sm"
                    onClick={() => showPage(view.page + 1)}
                    disabled={view.page >= view.pageCount - 1 || busy}
                    aria-label={t('media:pictograms.page.next')}
                  >
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="pictogram-batch__empty" role="status">
              {failed ? null : t('media:pictograms.batch.loading')}
            </p>
          )}

          {failed || stale || applied > 0 || summary?.failed > 0 ? (
            <p className="pictogram-batch__alert" role="alert">
              {failed ? <span>{draft ? t('media:pictograms.error.write') : t('media:pictograms.batch.failed')}</span> : null}
              {stale ? <span>{t('media:pictograms.error.stale')}</span> : null}
              {applied > 0 ? <span>{t('media:pictograms.batch.alert.applied', { count: applied })}</span> : null}
              {summary?.failed > 0 ? <span>{t('media:pictograms.batch.alert.failed', { count: summary.failed })}</span> : null}
            </p>
          ) : null}
          <div className="dialog-actions pictogram-batch__actions">
            {summary ? (
              <p id="pictogram-batch-summary" className="pictogram-batch__facts" aria-live="polite">
                {summary.replacements > 0 ? <strong>{t('media:pictograms.batch.summary.replacements', { count: summary.replacements })}</strong> : null}
                {summary.hidden > 0 ? <strong>{t('media:pictograms.batch.summary.hidden', { count: summary.hidden })}</strong> : null}
                {review ? <span>{review.texts.left(summary.leftEmpty)}</span> : (
                  <>
                    <span>{t('media:pictograms.batch.summary.kept', { count: summary.kept })}</span>
                    <span>{t('media:pictograms.batch.summary.empty', { count: summary.leftEmpty })}</span>
                  </>
                )}
              </p>
            ) : null}
            <Button onClick={close} disabled={busy}>
              {applied > 0 || stale || failed ? t('media:pictograms.close.action') : t('media:pictograms.cancel.action')}
            </Button>
            {summary && !stale ? (
              <Button
                variant="primary"
                aria-describedby="pictogram-batch-summary"
                disabled={busy || (!review && summary.changes === 0)}
                onClick={apply}
              >
                {review ? review.texts.confirm
                  : busy ? t('media:pictograms.busy') : t('media:pictograms.batch.apply.action', { count: summary.changes })}
              </Button>
            ) : null}
          </div>
        </div>
        {discardAsk ? (
          <DiscardDialog
            title={t('media:pictograms.batch.discard.title')}
            body={t('media:pictograms.batch.discard.body')}
            confirm={t('media:pictograms.batch.discard.confirm')}
            cancel={t('media:pictograms.batch.discard.cancel')}
            onContinue={() => answerDiscard(false)}
            onDiscard={() => answerDiscard(true)}
          />
        ) : null}
      </AppModalPortal>
      {editing ? (
        <PictogramLibrary
          targetName={nameOf(editing)}
          currentFile={editing.observed}
          currentMissing={!!editing.observed && isMissing(editing.observed)}
          suggestion={targetOf(editing.id)?.suggestion ?? null}
          draft={{ initialKey: editing.proposal }}
          onConfirm={(key) => {
            setDraft(chooseRowPictogram(draft, editing.id, key));
            return { ok: true };
          }}
          onClose={() => setEditingId(null)}
        />
      ) : null}
    </>
  );
}
