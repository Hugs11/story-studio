// Question posée à la fermeture d'un atelier de champ dont le montage n'est pas validé (sans Ctrl+Z, un Échap
// malheureux perdrait tout). « Continuer » est le choix par défaut ; Échap l'active et ne ferme pas l'atelier.
import { useEffect, useRef } from 'react';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { Button } from '../common/Button';

export function DiscardDialog({ onContinue, onDiscard }) {
  const t = translateMedia;
  const continueRef = useRef(null);
  useEffect(() => { continueRef.current?.focus(); }, []);

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onContinue();
    }
  }

  return (
    <div className="aw-ask-backdrop">
      <div className="aw-ask" role="alertdialog" aria-modal="true" aria-labelledby="aw-discard-title" onKeyDown={handleKeyDown}>
        <h3 id="aw-discard-title">{t('workshop:discard.title')}</h3>
        <p>{t('workshop:discard.body')}</p>
        <div className="aw-ask-actions">
          <Button size="sm" onClick={onDiscard}>{t('workshop:discard.confirm')}</Button>
          <Button size="sm" variant="primary" ref={continueRef} onClick={onContinue}>{t('workshop:discard.cancel')}</Button>
        </div>
      </div>
    </div>
  );
}
