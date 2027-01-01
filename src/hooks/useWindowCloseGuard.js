import { translateCommon as t } from '../i18n/commonPresentation.js';
import { commitFocusedNumberPreference } from './useNumberPreference.js';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriRuntime } from '../utils/tauriRuntime.js';
import { releaseTauriListener } from '../utils/tauriListener.js';
import { nativeGenerationLock } from '../store/nativeGenerationLock.js';

export async function confirmBackgroundWorkDialog(showChoiceDialog, { generating, closing = false }) {
  const stayOnly = generating && closing;
  const actions = [
    { value: 'stay', get label() { return t('common:app.backgroundWork.stay'); }, kind: 'primary', autoFocus: true },
  ];
  if (!stayOnly) {
    actions.push({ value: 'quit', get label() { return t('common:app.backgroundWork.quit'); }, kind: 'danger-outline' });
  }
  const choice = await showChoiceDialog({
    get title() { return t('common:app.backgroundWork.title'); },
    get message() {
      if (stayOnly) return t('common:app.backgroundWork.generationClose');
      if (generating) return t('common:app.backgroundWork.generationLeave');
      return t('common:app.backgroundWork.message');
    },
    cancelValue: 'stay',
    actions,
  });
  return !stayOnly && choice === 'quit';
}

const unfinished = new Set();

// Work a window would lose. `settle` resolves to the `work` it dealt with, or to `null` to keep the app open.
function useUnfinishedWork(work, settle) {
  const entry = useRef({});
  useLayoutEffect(() => { Object.assign(entry.current, { work, settle }); });
  useLayoutEffect(() => {
    const mounted = entry.current;
    unfinished.add(mounted);
    return () => { unfinished.delete(mounted); };
  }, []);
}

/** Closing the app asks before losing `work` (`null`: nothing to lose). Returns the answer to the question. */
export function useDiscardCloseGuard(work, setDiscardAsk) {
  const decision = useRef(null);
  useUnfinishedWork(work, () => new Promise(resolve => {
    decision.current = resolve;
    setDiscardAsk(true);
  }));

  useLayoutEffect(() => () => {
    decision.current?.(null);
    decision.current = null;
  }, []);

  return (discard) => {
    const resolve = decision.current;
    decision.current = null;
    setDiscardAsk(false);
    resolve?.(discard ? { work } : null);
    return !!resolve;
  };
}

const WRITE_WAIT_MS = 10_000;

/**
 * Closing the app first writes `work` with `save`, which resolves to whether it was written; `reveal`
 * shows a refused value. A write that does not answer holds one request back, never the next one.
 */
export function useSaveCloseGuard(work, save, reveal) {
  const stalled = useRef(null);
  useUnfinishedWork(work, async () => {
    if (stalled.current === work) return { work };
    const writing = Promise.resolve(save());
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, WRITE_WAIT_MS, null); });
    const saved = await Promise.race([writing, late]);
    clearTimeout(timer);
    if (saved) return { work };
    reveal();
    if (saved === null) {
      stalled.current = work;
      const answered = () => { stalled.current = null; };
      writing.then(answered, answered);
    }
    return null;
  });
}

// La garde porte sur toute fermeture, même sans travail à sauvegarder. La
// réservation native empêche un export de démarrer pendant le nettoyage async.
export function createWindowCloseHandler({ readCurrent, win, lock = nativeGenerationLock }) {
  let pending = false;
  return async (event) => {
    event.preventDefault();
    if (pending) return;
    pending = true;
    let generationBlocked = false;
    const blocked = () => {
      generationBlocked = !!readCurrent().isGenerating?.();
      return generationBlocked || readCurrent().isCloseBlocked?.();
    };
    try {
      if (blocked()) return;
      const settled = new Map();
      const unsettled = () => [...unfinished].find(entry => entry.work && settled.get(entry) !== entry.work);
      const settleWork = async () => {
        for (let entry = unsettled(); entry; entry = unsettled()) {
          const answer = await entry.settle();
          if (!answer || blocked()) return false;
          settled.set(entry, answer.work);
        }
        return true;
      };
      if (unsettled() && !await settleWork()) return;
      const { askSaveBeforeLeave, saveHandlerRef, confirmClose, luniiGuard } = readCurrent();
      if (blocked()) return;
      if (confirmClose) {
        const backgroundWorkAllowsClose = await confirmClose();
        if (backgroundWorkAllowsClose === false || blocked()) return;
      }
      // Après la file de rendu : une opération Lunii n'est jamais coupée, on
      // la signale puis, si l'utilisateur attend, on enregistre tout de suite.
      // eslint-disable-next-line i18next/no-literal-string -- Valeur de contrôle interne, jamais rendue.
      const luniiChoice = luniiGuard ? await luniiGuard.confirm() : 'proceed';
      if (luniiChoice === 'cancel' || blocked()) return;
      if (unsettled() && !await settleWork()) return;
      const canClose = await askSaveBeforeLeave(saveHandlerRef.current);
      if (!canClose || blocked()) return;
      // La demande reste « en cours » pendant l'attente : une seconde demande
      // ne rouvre aucun dialogue et ne double pas la fermeture.
      let waited = false;
      if (luniiChoice === 'wait' || (luniiGuard && await luniiGuard.isBusy())) {
        waited = true;
        const { readWorkSignature } = readCurrent();
        let signature = readWorkSignature?.();
        for (;;) {
          const idle = await luniiGuard.waitIdle();
          if (!idle || blocked()) return;
          // La file de rendu a pu démarrer pendant l'attente.
          if (confirmClose && (await readCurrent().confirmClose?.()) === false) return;
          if (blocked() || (unsettled() && !await settleWork())) return;
          // Projet modifié pendant l'attente : on redemande plutôt que de perdre le travail.
          if (readWorkSignature && readWorkSignature() !== signature) {
            const again = await readCurrent().askSaveBeforeLeave(readCurrent().saveHandlerRef.current);
            if (!again || blocked()) return;
            signature = readWorkSignature();
          }
          // Dernière lecture du moteur juste avant de détruire la fenêtre.
          if (!(await luniiGuard.isBusy())) break;
        }
      }
      if (blocked() || (unsettled() && !await settleWork())) return;
      // eslint-disable-next-line i18next/no-literal-string -- Diagnostic interne du verrou, jamais rendu par la garde.
      const permit = lock.acquire({ owner: 'closing', label: 'fermeture de fenêtre' });
      if (!permit) {
        if (waited) luniiGuard.reportCloseFailed();
        return;
      }
      try {
        commitFocusedNumberPreference();
        await readCurrent().beforeClose?.();
        if (!blocked()) await win.destroy();
      } finally {
        permit.release();
      }
    } finally {
      try {
        if (generationBlocked) {
          await confirmBackgroundWorkDialog(readCurrent().showChoiceDialog, { generating: true, closing: true });
        }
      } finally {
        pending = false;
      }
    }
  };
}

export function useWindowCloseGuard(options) {
  const current = useRef(options);
  current.current = options;
  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    const win = getCurrentWindow();
    const handleClose = createWindowCloseHandler({ readCurrent: () => current.current, win });
    // Au double montage de StrictMode, l'inscription peut répondre après le
    // nettoyage : on la retire alors dès son arrivée. D'ici là, cet écouteur
    // retiré garde la fenêtre (sinon Tauri la détruirait) sans rien décider :
    // la décision appartient au seul écouteur vivant.
    let disposed = false;
    let unlisten;
    win.onCloseRequested((event) => {
      if (disposed) {
        event.preventDefault();
        return undefined;
      }
      return handleClose(event);
    }).then((fn) => {
      if (disposed) releaseTauriListener(fn);
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      releaseTauriListener(unlisten);
    };
  }, []);
}
