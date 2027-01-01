// Question posée à la fermeture d'un atelier de champ dont le montage n'est pas validé (sans Ctrl+Z, un Échap
// malheureux perdrait tout). « Continuer » est le choix par défaut ; Échap l'active et ne ferme pas l'atelier.
import { useLayoutEffect, useRef } from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey.js';
import { translateMedia as t } from '../../i18n/mediaPresentation.js';
import { Button } from '../common/Button';
import './DiscardDialog.css';

// Other windows give their own texts; those of the workshop are the default.
export function DiscardDialog({
  onContinue, onDiscard,
  title = t('workshop:discard.title'), body = t('workshop:discard.body'),
  confirm = t('workshop:discard.confirm'), cancel = t('workshop:discard.cancel'),
}) {
  const continueRef = useRef(null);
  const dialogRef = useRef(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement;
    dialog.showModal();
    continueRef.current?.focus();
    return () => {
      dialog.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  useEscapeKey(true, onContinue);

  return (
    <dialog ref={dialogRef} className="aw-ask" role="alertdialog" aria-modal="true" aria-labelledby="aw-discard-title"
      onCancel={event => { event.preventDefault(); onContinue(); }}>
      <h3 id="aw-discard-title">{title}</h3>
      <p>{body}</p>
      <div className="aw-ask-actions">
        <Button size="sm" onClick={onDiscard}>{confirm}</Button>
        <Button size="sm" variant="primary" ref={continueRef} onClick={onContinue}>{cancel}</Button>
      </div>
    </dialog>
  );
}
