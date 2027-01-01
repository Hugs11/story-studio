import { AGE_LIMIT } from '../../../store/catalogue/entryModel.js';
import { AGE_PRESETS } from '../../../store/catalogue/ageFilter.js';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { useSaveCloseGuard } from '../../../hooks/useWindowCloseGuard.js';
import { textCell } from '../../../store/catalogue/detailsRow.js';
import { FieldEditor } from '../fiche/FieldEditor.jsx';
import { inlineEditShell } from '../fiche/inlineEditShell.jsx';
import { ficheFields } from '../fiche/FicheSections.jsx';
import { useCatalogueTranslation } from '../../../i18n/useCatalogueTranslation.js';
import { presentCatalogueError } from '../../../store/catalogue/catalogueApi.js';
import { validLanguage } from '../../../store/catalogue/languageOptions.js';
import { SELECTION_INFO_FIELDS, selectionFieldValue, selectionMetadataMutation } from '../../../store/catalogue/selectionPresentation.js';
import { Button } from '../../common/Button.jsx';

const EDITOR_FIELDS = {
  language: { id: 'selection-language', labelKey: 'catalogue:details.column.language' },
  author: { id: 'selection-author', labelKey: 'catalogue:fiche.edit.field.author' },
  producer: { id: 'selection-producer', labelKey: 'catalogue:fiche.edit.field.producer' },
  bonus: { id: 'selection-bonus', labelKey: 'catalogue:fiche.edit.field.bonus' },
};

export const SelectionControlsContext = createContext({});
export function useSelectionControls() { return useContext(SelectionControlsContext); }

/** Immediate metadata edits use the same revision-aware mutation as bulk editing. */
export function SelectionMetadataControls({ cards, busy, error, mutate, abandonGuard }) {
  const { t, cell } = useCatalogueTranslation();
  const id = useId();
  const [editing, setEditing] = useState(null);
  const [draft, setDraft] = useState('');
  const [report, setReport] = useState(null);
  const [ageDraft, setAgeDraft] = useState(null);
  // Typed value still being written after its editor has closed.
  const [writing, setWriting] = useState(null);
  const shell = useRef(null);
  async function apply(changes) {
    if (busy || !mutate || !cards.length) return;
    const result = await mutate(selectionMetadataMutation(cards, changes));
    setReport(result?.report ?? null);
    return Boolean(result) && !result.report?.rejected?.length;
  }
  // Counts the editors opened by the user: a refused value never replaces a newer one.
  const openings = useRef(0);
  // `focused`: a reopened editor takes the focus only when nothing else has it.
  const [reopened, setReopened] = useState(null);
  const selection = cards.map(card => card.id).sort().join();
  // A typed value belongs to the selection it was typed for: an editor still open closes with it.
  const [editedSelection, setEditedSelection] = useState(selection);
  if (editedSelection !== selection) {
    setEditedSelection(selection);
    setEditing(null);
    setAgeDraft(null);
    setReopened(null);
  }
  async function write(changes, triggerId, reopen) {
    const before = openings.current;
    const current = { done: apply(changes) };
    setWriting(current);
    let written = false;
    try { written = await current.done; } finally { setWriting(null); }
    if (written || openings.current !== before || latest.current.selection !== selection) return;
    const active = document.activeElement;
    setReopened({ focused: !active || active === document.body || active.id === triggerId });
    reopen();
  }
  useEffect(() => { if (reopened) shell.current?.scrollIntoView({ block: 'nearest' }); }, [reopened]);
  const labels = { language: t('catalogue:details.column.language'), author: t('catalogue:fiche.edit.field.author'), producer: t('catalogue:fiche.edit.field.producer'), bonus: t('catalogue:fiche.edit.field.bonus') };
  const entries = SELECTION_INFO_FIELDS.map(field => {
    const info = selectionFieldValue(cards, field);
    return [field, labels[field], info.kind === 'common' ? textCell(info.value) : info.kind === 'mixed' ? { kind: 'mixed' } : textCell('')];
  });
  const initial = field => { const info = selectionFieldValue(cards, field); return info.kind === 'common' ? info.value : ''; };
  const trimmed = draft.trim();
  const invalid = editing && trimmed !== '' && (editing === 'language' ? !validLanguage(trimmed) : [...trimmed].length > 2000);
  const textChange = editing && trimmed !== initial(editing).trim() ? { [editing]: trimmed === '' ? { state: 'cleared' } : { state: 'defined', value: trimmed } } : null;
  const close = () => { const trigger = `catalogue-selection-pencil-${editing}`; setEditing(null); requestAnimationFrame(() => document.getElementById(trigger)?.focus()); };
  // An unchanged value, or an empty one over a mixed field, changes nothing: no call, no accidental overwrite.
  const save = async () => {
    const field = editing;
    if (!field || busy) return;
    if (!textChange) { close(); return; }
    close();
    await write(textChange, `catalogue-selection-pencil-${field}`, () => { setDraft(draft); setEditing(field); });
  };
  // One age for the whole selection: the common one when it is not already a button, otherwise empty.
  const commonAge = (() => { const ages = new Set(cards.map(card => card.age?.min)); const [only] = ages; return ages.size === 1 && Number.isInteger(only) && !AGE_PRESETS.includes(only) ? String(only) : ''; })();
  const ageText = ageDraft?.trim() ?? '';
  const ageInvalid = ageDraft !== null && ageText !== '' && !(/^\d+$/.test(ageText) && Number(ageText) <= AGE_LIMIT);
  const ageChange = { ageMin: { state: 'defined', value: Number(ageText) }, ageMax: { state: 'cleared' } };
  const closeAge = () => { setAgeDraft(null); requestAnimationFrame(() => document.getElementById(`${id}-age-other`)?.focus()); };
  const saveAge = async () => {
    if (ageDraft === null || busy) return;
    closeAge();
    if (ageText !== '') await write(ageChange, `${id}-age-other`, () => setAgeDraft(ageDraft));
  };
  // Closing the app writes both open editors at once and keeps them on screen until it is done.
  const typed = { ...textChange, ...(ageText !== commonAge && ageText !== '' ? ageChange : null) };
  const latest = useRef(null);
  latest.current = { busy, apply, selection };
  const idle = useRef([]);
  useEffect(() => { if (!busy) idle.current.splice(0).forEach(resolve => resolve()); }, [busy]);
  const saveBeforeClose = async () => {
    if (writing) return writing.done;
    if (invalid || ageInvalid) return false;
    while (latest.current.busy) await new Promise(resolve => { idle.current.push(resolve); });
    if (latest.current.selection !== selection) return false;
    const written = await latest.current.apply(typed);
    if (written && editing) close();
    if (written && ageDraft !== null) closeAge();
    return written;
  };
  const pendingSave = useRef(null);
  const commit = () => {
    pendingSave.current ??= saveBeforeClose().finally(() => { pendingSave.current = null; });
    return pendingSave.current;
  };
  const unsaved = writing ?? (Object.keys(typed).length ? JSON.stringify(typed) : null);
  useEffect(() => {
    if (!abandonGuard || !unsaved) return undefined;
    abandonGuard.current = commit;
    return () => { abandonGuard.current = null; };
  });
  useSaveCloseGuard(unsaved, commit,
    () => shell.current?.scrollIntoView({ block: 'center' }));
  const ageEditor = ageDraft !== null && inlineEditShell({ t, shellRef: shell, invalid: ageInvalid, saving: busy, saveDisabled: false, onSave: () => { void saveAge(); }, onCancel: closeAge,
    children: <FieldEditor field={{ id: 'selection-age', labelKey: 'catalogue:fiche.inline.age' }} entry={{ field: 'ageMin', state: ageDraft === '' ? 'cleared' : 'defined', value: ageDraft }} busy={busy}
      error={ageInvalid ? 'catalogue:fiche.edit.invalid' : undefined} autoFocus={reopened?.focused ?? true} onChange={patch => setAgeDraft(patch.value ?? '')} /> });
  const entry = { field: editing, state: draft === '' ? 'cleared' : 'defined', value: draft };
  const editor = editing && inlineEditShell({ t, shellRef: shell, invalid, saving: busy, saveDisabled: false, onSave: () => { void save(); }, onCancel: close,
    children: <FieldEditor key={editing} field={EDITOR_FIELDS[editing]} entry={entry} busy={busy}
      error={invalid ? 'catalogue:fiche.edit.invalid' : undefined} autoFocus={reopened?.focused ?? true} onChange={patch => setDraft(patch.value ?? '')} /> });
  const onEditField = field => { if (busy) return; openings.current++; setReopened(null); setDraft(initial(field)); setEditing(field); };
  return <div className="catalogue-selection-metadata">
    <div className="catalogue-selection-metadata-row"><span id={`${id}-age`} className="catalogue-selection-metadata-label">{t('catalogue:fiche.inline.age')}</span>
      {ageEditor || <div className="catalogue-selection-ages" role="group" aria-labelledby={`${id}-age`}>{AGE_PRESETS.map(age => {
        const count = cards.filter(card => card.age?.min === age).length;
        return <Button key={age} size="sm" disabled={busy} aria-label={t('catalogue:details.age.from', { count: age })} aria-pressed={count === cards.length ? true : count ? 'mixed' : false}
          className={count ? 'is-present' : ''} onClick={() => { void apply({ ageMin: { state: 'defined', value: age }, ageMax: { state: 'cleared' } }); }}>{age}</Button>;
      })}<Button id={`${id}-age-other`} size="sm" disabled={busy} aria-label={t('catalogue:selection.inline.otherAge')} aria-haspopup="dialog" onClick={() => { openings.current++; setReopened(null); setAgeDraft(commonAge); }}>…</Button></div>}
    </div>
    <section><h3 className="catalogue-fiche-section-title catalogue-section-title">{t('catalogue:fiche.modal.information')}</h3>
      {ficheFields({ t, cell, entries, editing, editor, onEditField, idPrefix: 'catalogue-selection' })}
    </section>
    {error && <p role="alert">{presentCatalogueError(error).message}</p>}
    {report?.rejected?.length > 0 && <div role="alert"><p>{t('catalogue:data.bulk.rejected')}</p><ul>{report.rejected.map(item => <li key={item.ficheId}>{item.ficheId}</li>)}</ul></div>}
  </div>;
}
