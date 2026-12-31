import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '../common/Button';
import { CircleCheck, FilePen, Package, TriangleAlert, X } from '../icons/LucideLocal';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { generateConventionName, parseConventionName, splitLeadingAge } from '../../utils/packConvention';
import { preferredPackTitle, stripPackVersion } from '../../store/importedPackMetadata.js';
import { generateUuid } from '../../utils/uuid';
import { Tooltip } from '../common/Tooltip';
import { checkPackIdentity, presentIdentityRefusal } from '../../store/packIdentityCheck';
import { checkerText, useCheckerTranslation } from '../../i18n/useCheckerTranslation.js';
import { checkerRef } from '../../i18n/checkerPresentation.js';
import { useErrorDialog } from '../common/Dialog';
import './CommunityPackMetadataModal.css';

const AGE_CHIPS = ['2', '3', '6', '9', '12'];

function normalizeVersion(value) {
  const parsed = Number.parseInt(String(value || '').replace(/\D/g, ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function withoutArchiveExtension(value) {
  return String(value || '').trim().replace(/\.(zip|7z)$/i, '');
}

function normalizeDraft(draft) {
  const title = withoutArchiveExtension(draft.title);
  const parsedTitle = parseConventionName(title);
  const leading = splitLeadingAge(title);
  return {
    title: parsedTitle?.title || leading?.title || title,
    author: parsedTitle?.author || String(draft.author || '').trim(),
    producer: parsedTitle?.producer || String(draft.producer || '').trim(),
    bonus: parsedTitle?.bonus || String(draft.bonus || '').trim(),
    description: String(draft.description || '').trim(),
    uuid: String(draft.uuid || '').trim(),
    minAge: parsedTitle?.minAge || leading?.minAge || String(draft.minAge || '').replace(/\D/g, ''),
    maxAge: parsedTitle?.maxAge || draft.maxAge || '',
    version: Math.max(normalizeVersion(parsedTitle?.version), normalizeVersion(draft.version)),
    namingMode: 'convention',
  };
}

function defaultDraft(report) {
  const packTitle = withoutArchiveExtension(report?.packTitle);
  const titleConvention = parseConventionName(packTitle);
  const fileConvention = parseConventionName(report?.packName);
  const parsed = titleConvention || fileConvention || {};
  const currentVersion = Math.max(
    normalizeVersion(parsed.version),
    normalizeVersion(report?.packVersion),
  );
  const title = preferredPackTitle(
    stripPackVersion(titleConvention?.title || packTitle, report?.packVersion), report?.catalogueTitle,
    fileConvention?.title || stripPackVersion(withoutArchiveExtension(report?.packName), report?.packVersion),
  );
  const leading = splitLeadingAge(title);
  return {
    title: leading?.title || title,
    author: parsed.author || '',
    producer: parsed.producer || '',
    bonus: parsed.bonus || '',
    description: report?.packDescription || parsed.description || '',
    // Un pack sans identité lisible en reçoit une neuve, sans avertissement.
    uuid: report?.packUuid || generateUuid(),
    minAge: parsed.minAge || leading?.minAge || '',
    maxAge: parsed.maxAge || '',
    version: currentVersion + 1,
    namingMode: 'convention',
  };
}

function exportNameForDraft(normalized, report) {
  // Conserver un nom conforme seulement s'il est stable par filename_token (Rust).
  // Le séparateur du producteur et la casse de [By_ appartiennent au nom source.
  const source = [report?.packName, report?.packTitle].find((name) => parseConventionName(name));
  const parsed = parseConventionName(source);
  const stem = withoutArchiveExtension(source);
  // eslint-disable-next-line i18next/no-literal-string -- Noms des champs du modèle, jamais affichés.
  const fields = ['title', 'minAge', 'maxAge', 'author', 'producer', 'bonus'];
  if (parsed?.title && !/[\s\p{Cc}<>:"/\\|?*]|^_|_$/u.test(stem)
    && fields.every((field) => String(parsed[field] || '') === String(normalized[field] || ''))) {
    const version = stem.match(/[_-][Vv]\d+$/);
    const suffix = normalized.version > 1 ? `${version?.[0].slice(0, 2) || '_V'}${normalized.version}` : '';
    return (version ? stem.slice(0, -version[0].length) : stem) + suffix;
  }
  // Le générateur encode les espaces ; filename_token réécrit aussi ces caractères.
  return generateConventionName(normalized).replace(/[\p{Cc}<>:"/\\|?*]/gu, '_');
}

// Le jeton vide n'a pas de texte : son libellé est résolu au rendu.
function filenameTokens(exportName) {
  if (!exportName) return [{ kind: 'empty', text: '' }];
  const tokens = [];
  const ageMatch = exportName.match(/^((?:\d+(?:-\d+)?|-\d+)\+\])/);
  let rest = exportName;
  if (ageMatch) {
    tokens.push({ kind: 'age', text: ageMatch[1] });
    rest = rest.slice(ageMatch[1].length);
  }
  const authorIndex = rest.search(/\[by_/i);
  const body = authorIndex === -1 ? rest : rest.slice(0, authorIndex);
  const author = authorIndex === -1 ? '' : rest.slice(authorIndex);
  if (body) tokens.push({ kind: 'title', text: body });
  if (author) tokens.push({ kind: 'author', text: author });
  return tokens;
}

function titleIssues(report) {
  return (report?.issues || []).filter((issue) => (
    issue.category === 'title' && (issue.severity === 'warning' || issue.severity === 'error')
  ));
}

export function CommunityPackMetadataModal({
  report,
  busy = false,
  onCancel,
  onSubmit,
}) {
  const { t } = useCheckerTranslation();
  const [draft, setDraft] = useState(() => defaultDraft(report));
  const [uuidPromptOpen, setUuidPromptOpen] = useState(false);
  const [identityRefusal, setIdentityRefusal] = useState(null);
  const uuidPromptRequestRef = useRef(null);
  const currentReportRef = useRef(report);
  currentReportRef.current = report;
  const { showConfirmDialog } = useErrorDialog();
  const normalized = useMemo(() => normalizeDraft(draft), [draft]);
  const exportName = useMemo(() => exportNameForDraft(normalized, report), [normalized, report]);
  const tokens = useMemo(() => filenameTokens(exportName), [exportName]);
  const issues = useMemo(() => titleIssues(report), [report]);
  const currentAge = normalized.minAge;
  const customAge = AGE_CHIPS.includes(currentAge) ? '' : currentAge;
  const canSubmit = normalized.title.length > 0 && normalized.minAge.length > 0 && !busy && !uuidPromptOpen;
  useEscapeKey(!busy && !uuidPromptOpen, onCancel);

  useEffect(() => {
    const currentUuid = String(report?.packUuid || '').trim();
    if (!currentUuid || report?.identityLocked) {
      uuidPromptRequestRef.current = null;
      setUuidPromptOpen(false);
      return undefined;
    }

    let request = uuidPromptRequestRef.current;
    // StrictMode rejoue l'effet : la même promesse est réutilisée pour ne pas
    // rouvrir le dialogue tout en laissant la seconde exécution traiter le choix.
    if (!request || request.uuid !== currentUuid) {
      request = {
        uuid: currentUuid,
        report,
        // Libellés vivants : le dialogue reste ouvert pendant un changement de langue.
        promise: showConfirmDialog({
          title: checkerText('checker:metadata.uuidPrompt.title'),
          message: checkerRef('checker:metadata.uuidPrompt.message'),
          variant: 'warning',
          okLabel: checkerText('checker:metadata.uuidPrompt.confirm'),
          cancelLabel: checkerText('checker:metadata.uuidPrompt.keep'),
        }),
      };
      uuidPromptRequestRef.current = request;
    }

    let cancelled = false;
    setUuidPromptOpen(true);
    request.promise.then((wantsNewUuid) => {
      if (cancelled || uuidPromptRequestRef.current !== request) return;
      setUuidPromptOpen(false);
      if (!wantsNewUuid || currentReportRef.current !== request.report) return;
      setDraft((current) => ({ ...current, uuid: generateUuid() }));
    });

    return () => {
      cancelled = true;
    };
  }, [report?.packUuid, report?.identityLocked, showConfirmDialog]);

  function updateField(field, value) {
    if (field === 'uuid' && report?.identityLocked) return;
    if (field === 'title') {
      // Garder les espaces pendant la frappe (« Le » puis « Le prince »).
      const title = String(value || '').replace(/\.(zip|7z)\s*$/i, '');
      const leading = splitLeadingAge(title);
      setDraft((current) => ({
        ...current,
        title: leading?.title || title,
        ...(leading ? { minAge: leading.minAge } : {}),
      }));
      return;
    }
    setDraft((current) => ({
      ...current,
      [field]: value,
    }));
  }

  function updateAge(value) {
    updateField('minAge', String(value || '').replace(/\D/g, ''));
  }

  function regenerateUuid() {
    updateField('uuid', generateUuid());
  }

  async function submit() {
    if (!canSubmit) return;
    // Même contrôle que la fiche du pack : une graphie que les passerelles ne
    // liraient pas est refusée ici, avec sa raison.
    // Le refus garde l'erreur d'origine ; sa phrase est présentée au rendu.
    const refusal = await checkPackIdentity(normalized.uuid, invoke, report?.packUuid, report?.officialProvenance);
    setIdentityRefusal(refusal);
    if (refusal) return;
    onSubmit?.({ ...normalized, exportName, fallbackName: t('checker:fix.fallbackName') });
  }

  return (
    <div
      className="checker-meta-overlay"
      data-modal-surface=""
      role="dialog"
      aria-modal="true"
      aria-label={t('checker:metadata.dialog.title')}
      onMouseDown={onCancel}
    >
      <div className="checker-meta-modal" onMouseDown={(event) => event.stopPropagation()}>
        <header className="checker-meta-header">
          <span className="checker-meta-header-icon"><FilePen className="checker-icon" aria-hidden="true" /></span>
          <div className="checker-meta-heading">
            <span>{t('checker:metadata.dialog.title')}</span>
            <h2 title={exportName || undefined}>{exportName || t('checker:summary.packName.title')}</h2>
            <p>{t('checker:metadata.dialog.revision')}</p>
          </div>
          <button type="button" className="checker-meta-close" onClick={onCancel} aria-label={t('common:dialog.close.label')}>
            <X className="checker-icon" aria-hidden="true" />
          </button>
        </header>

        <div className="checker-meta-body">
          <aside className="checker-meta-side">
            <div className="checker-meta-pack-icon">
              <Package className="checker-icon" aria-hidden="true" />
            </div>
            <div>
              <strong>{report?.packName || t('checker:metadata.pack.fallback')}</strong>
              <span title={report?.zipPath}>{report?.zipPath}</span>
            </div>
            {issues.length > 0 ? (
              <div className="checker-meta-issues">
                {issues.map((issue, index) => (
                  <div key={`${issue.message}-${index}`}>
                    <TriangleAlert className="checker-icon" aria-hidden="true" />
                    <span>{issue.message}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="checker-meta-ok">
                <CircleCheck className="checker-icon" aria-hidden="true" />
                <span>{t('checker:metadata.name.valid')}</span>
              </div>
            )}
          </aside>

          <section className="checker-meta-form">
            <label>
              <span>{t('home:packName.title.label')}</span>
              <input
                autoFocus
                value={draft.title || ''}
                onChange={(event) => updateField('title', event.target.value)}
                placeholder={t('home:packName.title.label')}
              />
            </label>

            <label>
              <span>{t('home:packName.age.label')}</span>
              <div className="checker-meta-age">
                {AGE_CHIPS.map((age) => (
                  <button
                    key={age}
                    type="button"
                    className={currentAge === age ? 'is-active' : ''}
                    onClick={() => updateAge(age)}
                  >
                    {age}+
                  </button>
                ))}
                <input
                  value={customAge}
                  onChange={(event) => updateAge(event.target.value)}
                  inputMode="numeric"
                  placeholder={t('checker:metadata.age.other')}
                />
              </div>
              {!currentAge ? <span className="checker-meta-age-hint">{t('checker:metadata.age.requiredForCorrection')}</span> : null}
            </label>

            <div className="checker-meta-grid">
              <label>
                <span>{t('home:packName.author.label')}</span>
                <input value={draft.author || ''} onChange={(event) => updateField('author', event.target.value)} placeholder={t('checker:metadata.author.placeholder')} />
              </label>
              <label>
                <span>{t('home:packName.version.label')}</span>
                <input type="number" min="1"
                  value={draft.version ?? 1}
                  onChange={(event) => updateField('version', event.target.value)}
                  onBlur={() => setDraft(current => ({ ...current, version: normalizeVersion(current.version) }))}
                  onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
                />
              </label>
            </div>

            <div className="checker-meta-grid">
              <label>
                <span>{t('home:packName.producer.label')}</span>
                <input value={draft.producer || ''} onChange={(event) => updateField('producer', event.target.value)} placeholder={t('checker:metadata.producer.placeholder')} />
              </label>
              <label>
                <span>{t('home:packName.bonus.label')}</span>
                <input value={draft.bonus || ''} onChange={(event) => updateField('bonus', event.target.value)} placeholder={t('checker:metadata.bonus.placeholder')} />
              </label>
            </div>

            <label>
              <span>{t('home:packName.description.label')}</span>
              <textarea value={draft.description || ''} onChange={(event) => updateField('description', event.target.value)} rows={3} placeholder={t('checker:metadata.description.placeholder')} />
            </label>

            <label>
              <span>{t('checker:metadata.uuid.label')}</span>
              <Tooltip text={t('home:packName.uuid.officialLocked')} disabled={!report?.identityLocked} asChild wrap>
              <div className="checker-meta-uuid">
                <input style={report?.identityLocked ? { pointerEvents: 'none' } : undefined} disabled={!!report?.identityLocked} value={draft.uuid || ''} onChange={(event) => updateField('uuid', event.target.value)} placeholder={t('checker:metadata.uuid.placeholder')} />
                {!report?.identityLocked ? <button type="button" onClick={regenerateUuid}>{t('checker:metadata.uuid.generate')}</button> : null}
              </div>
              </Tooltip>
              {identityRefusal ? <p className="funnel-error" role="alert">{presentIdentityRefusal(identityRefusal.error)}</p> : null}
            </label>
          </section>
        </div>

        <div className="checker-meta-preview">
          <span>{t('checker:metadata.preview.title')}</span>
          <div title={exportName ? `${exportName}.zip` : undefined}>
            {tokens.map((token, index) => (
              <em key={`${token.kind}-${index}-${token.text}`} className={`is-${token.kind}`}>{token.kind === 'empty' ? t('checker:metadata.preview.titleRequired') : token.text}</em>
            ))}
            <em className="is-ext">.zip</em>
          </div>
        </div>

        <footer className="checker-meta-footer">
          <Button onClick={onCancel} disabled={busy}>{t('common:dialog.cancel.label')}</Button>
          <button type="button" className="chrome-toolbar-cta checker-correction-cta" onClick={submit} disabled={!canSubmit}>
            {busy ? t('checker:fix.busy.label') : t('checker:fix.start.action')}
          </button>
        </footer>
      </div>
    </div>
  );
}
