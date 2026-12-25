import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { presentTree } from '../../i18n/treePresentation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';
import { TriangleAlert } from '../icons/LucideLocal';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import './Dialog.css';
import { TechnicalDetail } from './UserMessage';
import { createDialogQueue, DIALOG_CALLBACK, normalizeErrorDialog } from './dialogQueue.js';

const ErrorDialogContext = createContext(null);

function actionVariant(kind) {
  if (kind === 'primary') return 'primary';
  if (kind === 'primary-violet') return kind;
  if (kind === 'danger') return 'danger';
  if (kind === 'danger-outline') return 'danger-outline';
  if (kind === 'ghost') return 'ghost';
  return 'secondary';
}

export function Dialog({ entry, onClose, onConfirm, onAction }) {
  const { t } = useCommonTranslation();
  const [draft, setDraft] = useState(entry?.dialog.form?.initial);
  const closeButtonRef = useRef(null);
  useEscapeKey(Boolean(entry), onClose);

  if (!entry) return null;
  const { id, dialog } = entry;

  const variant = dialog.variant || 'error';
  const Icon = dialog.icon ?? TriangleAlert;
  const form = dialog.form;
  const parsed = form?.parse(draft);
  const title = presentTree(dialog.title) || t('common:dialog.error.title');
  const closeLabel = dialog.okLabel || t('common:dialog.close.label');
  const hasConfirm = typeof dialog.onConfirm === 'function';
  const actions = Array.isArray(dialog.actions) ? dialog.actions : null;

  return createPortal(
    <div className="dialog-overlay" role="presentation">
      <div
        className={`dialog-panel dialog-panel--fit dialog-panel--${variant}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="app-dialog-title"
      >
        <div className="dialog-header">
          <span className="dialog-icon" aria-hidden="true">
            <Icon size={20} />
          </span>
          <h2 id="app-dialog-title">{title}</h2>
        </div>
        <div className="dialog-message">
          {presentStoredError(dialog.message)}<TechnicalDetail value={dialog.technicalDetail} />
          {form?.render(draft, setDraft, parsed)}
        </div>
        <div className="dialog-actions">
          {actions ? actions.map((action) => (
            <Button
              key={String(action.value)}
              variant={actionVariant(action.kind)}
              disabled={!!form && action.value === true && !parsed}
              onClick={() => onAction(form && action.value === true ? parsed : action.value)}
              autoFocus={!!action.autoFocus}
            >
              {action.label}
            </Button>
          )) : hasConfirm && (
            <Button ref={closeButtonRef} onClick={onClose} autoFocus>
              {dialog.cancelLabel || t('common:dialog.cancel.label')}
            </Button>
          )}
          {!actions ? (
            <Button
              ref={hasConfirm ? null : closeButtonRef}
              variant={actionVariant(dialog.okKind || 'primary')}
              onClick={hasConfirm ? onConfirm : onClose}
              autoFocus={!hasConfirm}
            >
              {closeLabel}
            </Button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
    id,
  );
}

export function ErrorDialogProvider({ children }) {
  const { t } = useCommonTranslation();
  const [queue] = useState(createDialogQueue);
  const [entry, setEntry] = useState(null);
  const previousFocusRef = useRef(null);

  const enqueue = useCallback((dialog) => {
    if (!queue.current() && !previousFocusRef.current) {
      previousFocusRef.current = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    }
    queue.enqueue(dialog);
    setEntry(queue.current());
  }, [queue]);

  const settle = useCallback((kind, value) => {
    if (!entry || entry !== queue.current()) return;
    try {
      queue.settle(kind, value);
    } finally {
      setEntry(queue.current());
      if (!queue.current()) {
        // La file peut être réalimentée avant que React ait retiré le dialogue.
        const target = previousFocusRef.current;
        window.setTimeout(() => {
          if (queue.current() || previousFocusRef.current !== target) return;
          previousFocusRef.current = null;
          if (target?.isConnected) target.focus();
        }, 0);
      }
    }
  }, [entry, queue]);

  const showErrorDialog = useCallback((value) => {
    const nextDialog = normalizeErrorDialog(value, t);
    enqueue({
      get title() { return nextDialog?.title || t('common:dialog.error.title'); },
      get message() { return nextDialog?.message ?? ''; },
      technicalDetail: nextDialog?.technicalDetail,
      variant: nextDialog?.variant || 'error',
      get okLabel() { return nextDialog?.okLabel; },
      okKind: nextDialog?.okKind,
      get cancelLabel() { return nextDialog?.cancelLabel; },
      onConfirm: nextDialog?.onConfirm,
      onClose: nextDialog?.onClose,
    });
  }, [enqueue, t]);

  const showConfirmDialog = useCallback((nextDialog) => new Promise((resolve) => {
    enqueue({
      get title() { return nextDialog?.title || t('common:dialog.confirmation.fallbackTitle'); },
      get message() { return nextDialog?.message ?? ''; },
      technicalDetail: nextDialog?.technicalDetail,
      variant: nextDialog?.variant || 'warning',
      get okLabel() { return nextDialog?.okLabel || t('common:dialog.confirm.label'); },
      okKind: nextDialog?.okKind,
      get cancelLabel() { return nextDialog?.cancelLabel || t('common:dialog.cancel.label'); },
      onConfirm: () => resolve(true),
      onClose: () => resolve(false),
    });
  }), [enqueue, t]);

  const showChoiceDialog = useCallback((nextDialog) => new Promise((resolve) => {
    const cancelValue = nextDialog?.cancelValue ?? null;
    enqueue({
      get title() { return nextDialog?.title || t('common:dialog.choice.title'); },
      get message() { return nextDialog?.message ?? ''; },
      technicalDetail: nextDialog?.technicalDetail,
      variant: nextDialog?.variant || 'warning',
      form: nextDialog?.form,
      icon: nextDialog?.icon,
      actions: nextDialog?.actions ?? [],
      onAction: (value) => resolve(value),
      onClose: () => resolve(cancelValue),
    });
  }), [enqueue, t]);

  const value = useMemo(() => ({
    showErrorDialog,
    showConfirmDialog,
    showChoiceDialog,
  }), [showChoiceDialog, showConfirmDialog, showErrorDialog]);

  const closeDialog = () => settle(DIALOG_CALLBACK.close);
  const confirmDialog = () => settle(DIALOG_CALLBACK.confirm);
  const actionDialog = (choice) => settle(DIALOG_CALLBACK.action, choice);

  return (
    <ErrorDialogContext.Provider value={value}>
      {children}
      <Dialog key={entry?.id} entry={entry} onClose={closeDialog} onConfirm={confirmDialog} onAction={actionDialog} />
    </ErrorDialogContext.Provider>
  );
}

// Variante sans erreur hors Provider : une surface montée seule (banc, fixture) n'a pas de boîte d'erreur à montrer.
export function useOptionalErrorDialog() {
  return useContext(ErrorDialogContext);
}

export function useErrorDialog() {
  const context = useContext(ErrorDialogContext);
  if (!context) {
    // eslint-disable-next-line i18next/no-literal-string -- Diagnostic développeur : contrat du Provider, jamais affiché.
    throw new Error('useErrorDialog must be used inside ErrorDialogProvider');
  }
  return context;
}

export { ContentDialog } from './ContentDialog.jsx';
