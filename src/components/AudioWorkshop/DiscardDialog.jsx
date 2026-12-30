// Question posée à la fermeture d'un atelier de champ dont le montage n'est pas validé (sans Ctrl+Z, un Échap
// malheureux perdrait tout). « Continuer » est le choix par défaut ; Échap l'active et ne ferme pas l'atelier.
import { useLayoutEffect, useRef } from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey.js';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { Button } from '../common/Button';

export function DiscardDialog({ onContinue, onDiscard }) {
  const t = translateMedia;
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
      <h3 id="aw-discard-title">{t('workshop:discard.title')}</h3>
      <p>{t('workshop:discard.body')}</p>
      <div className="aw-ask-actions">
        <Button size="sm" onClick={onDiscard}>{t('workshop:discard.confirm')}</Button>
        <Button size="sm" variant="primary" ref={continueRef} onClick={onContinue}>{t('workshop:discard.cancel')}</Button>
      </div>
    </dialog>
  );
}
