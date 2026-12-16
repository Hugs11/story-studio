import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, CircleX, Info, TriangleAlert, X } from '../icons/LucideLocal.jsx';
import { subscribeModalPresence } from './modalPresence.js';
import { observeNoticePlacement } from './noticePlacement.js';
import { createNoticeTimer, NOTICE_DEFAULT_MS } from './noticeTimer.js';
import './NotificationToast.css';

export { NOTICE_DEFAULT_MS } from './noticeTimer.js';

const severityIcons = { success: Check, info: Info, warning: TriangleAlert, error: CircleX };

// Chaque emplacement garde ses deux régions live montées, dans l'ordre d'apparition des cartes.
function useToastSlot(visible) {
  const [slot, setSlot] = useState(null);
  const [presented, setPresented] = useState(false);
  useLayoutEffect(() => {
    let stack = document.getElementById('notification-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.setAttribute('id', 'notification-toast-stack');
      stack.setAttribute('class', 'notification-toast-stack');
      document.body.appendChild(stack);
    }
    const node = document.createElement('div');
    node.setAttribute('class', 'notification-toast-slot');
    stack.appendChild(node);
    // Un observateur par pile, partagé par toutes les cartes, même persistantes.
    if (stack.childNodes.length === 1) stack.stopPlacement = observeNoticePlacement(stack);
    setSlot(node);
    return () => {
      stack.removeChild(node);
      if (!stack.childNodes.length) { stack.stopPlacement(); delete stack.stopPlacement; }
    };
  }, []);

  useLayoutEffect(() => {
    if (visible && slot && slot !== slot.parentNode.lastChild) {
      slot.parentNode.appendChild(slot);
    }
    setPresented(Boolean(visible && slot));
  }, [slot, visible]);

  useLayoutEffect(() => {
    if (!presented || !slot) return;
    const stack = slot.parentNode;
    if (!stack.contains(document.activeElement)) stack.scrollTop = stack.scrollHeight;
  }, [presented, slot]);

  return { slot, shown: visible && presented };
}

export function NotificationToast({
  title, detail, actionLabel, onAction, actionDisabled = false, onClose, visible, closeLabel, longDetail = false,
  severity = 'info', autoCloseMs = severity === 'warning' || severity === 'error' ? null : NOTICE_DEFAULT_MS,
  resetKey, dismissible = true,
}) {
  const { t } = useTranslation('common');
  const titleId = useId();
  const { slot, shown } = useToastSlot(visible);
  const cardRef = useRef(null);
  const timerRef = useRef(null);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => { closeRef.current = onClose; }, [onClose]);

  // Le compte repart sur `resetKey` (nouvelle annonce) ou sur un texte qui change. Un titre ou un détail JSX,
  // nouvel objet à chaque rendu du parent, ne le relance pas : la carte se fermerait sinon jamais.
  const titleText = typeof title === 'string' ? title : null;
  const detailText = typeof detail === 'string' ? detail : null;
  // Durée prévue, lue par l'oracle E2E ; -1 : fermeture manuelle ou par l'appelant. Posée sur le nœud monté,
  // hors du balisage rendu. La gravité choisit la région live : la changer recrée le nœud, à rebaliser.
  useLayoutEffect(() => {
    if (shown) cardRef.current?.setAttribute('data-auto-close-ms', String(autoCloseMs ?? -1));
  }, [shown, autoCloseMs, severity]);
  useLayoutEffect(() => {
    if (!shown || autoCloseMs === null) return;
    const card = cardRef.current;
    const timer = createNoticeTimer({ durationMs: autoCloseMs, onExpire: () => closeRef.current?.() });
    timerRef.current = timer;
    // Chaque compte entier est numéroté : l'oracle E2E de durée repart avec lui, même à texte égal.
    card.setAttribute('data-notice-run', String(Number(card.getAttribute('data-notice-run') ?? 0) + 1));
    function updatePause(reason, paused) {
      if (paused) timer.pause(reason);
      else timer.resume(reason);
    }
    const onWindowChange = () => updatePause('window', document.hidden || !document.hasFocus());
    const onWindowBlur = () => timer.pause('window');
    updatePause('hover', card.matches(':hover'));
    updatePause('focus', card.contains(document.activeElement));
    onWindowChange();
    const unsubscribe = subscribeModalPresence(covered => updatePause('modal', covered));
    // L’observation tient compte du défilement de la pile et recalcule après un redimensionnement.
    timer.pause('clipped');
    const visibility = new IntersectionObserver(entries => {
      updatePause('clipped', entries.at(-1).intersectionRatio === 0);
    }, { threshold: Number.EPSILON });
    visibility.observe(card);
    window.addEventListener('focus', onWindowChange);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onWindowChange);
    timer.start();
    return () => {
      timer.dispose();
      timerRef.current = null;
      unsubscribe();
      visibility.disconnect();
      window.removeEventListener('focus', onWindowChange);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onWindowChange);
    };
  }, [shown, autoCloseMs, titleText, detailText, resetKey]);

  if (!slot) return null;

  const Icon = severityIcons[severity];
  const card = shown && (
    <div className={`notification-toast notification-toast--${severity}${longDetail ? ' notification-toast--long-detail' : ''}`}
      ref={cardRef}
      onPointerEnter={() => timerRef.current?.pause('hover')}
      onPointerLeave={() => timerRef.current?.resume('hover')}
      onFocus={() => timerRef.current?.pause('focus')}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) timerRef.current?.resume('focus');
      }}>
      <Icon className="notification-toast__icon" size={18} aria-hidden="true" />
      <div className="notification-toast__text">
        <strong className="notification-toast__title" id={longDetail ? titleId : undefined}>{title}</strong>
        {detail && <span className="notification-toast__detail"
          tabIndex={longDetail ? 0 : undefined} role={longDetail ? 'region' : undefined}
          aria-labelledby={longDetail ? titleId : undefined}>{detail}</span>}
      </div>
      {onAction && <button className="notification-toast__action" type="button" disabled={actionDisabled} onClick={onAction}>{actionLabel}</button>}
      {dismissible && <button className="notification-toast__close" type="button" onClick={onClose}
        aria-label={closeLabel || t('common:notification.close.label')}><X size={16} aria-hidden="true" /></button>}
    </div>
  );

  return createPortal(<>
    <div className="notification-toast-region" role="status" aria-live="polite">{severity !== 'error' && card}</div>
    <div className="notification-toast-region" role="alert">{severity === 'error' && card}</div>
  </>, slot);
}
