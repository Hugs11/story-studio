// Petite fenêtre « Créer un extrait » : phrase de la plage prise, champ de nom pré-rempli.
// Entrée crée, Échap annule (et ne ferme pas l'atelier).
import { useEffect, useRef, useState } from 'react';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import { Button } from '../common/Button';

export function ExtractNameDialog({ sentence, defaultName, onCancel, onConfirm }) {
  const [name, setName] = useState(defaultName);
  const inputRef = useRef(null);
  const t = translateMedia;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  function handleKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && event.target === inputRef.current) {
      event.preventDefault();
      event.stopPropagation();
      onConfirm(name);
    }
  }

  return (
    <div className="aw-ask-backdrop">
      <div className="aw-ask" role="dialog" aria-modal="true" aria-labelledby="aw-ask-title" onKeyDown={handleKeyDown}>
        <h3 id="aw-ask-title">{t('workshop:tool.extract')}</h3>
        <p>{sentence}</p>
        <input
          ref={inputRef}
          type="text"
          value={name}
          spellCheck={false}
          aria-label={t('workshop:ask.name.label')}
          onChange={(event) => setName(event.target.value)}
        />
        <div className="aw-ask-actions">
          <Button size="sm" onClick={onCancel}>{t('workshop:ask.cancel')}</Button>
          <Button size="sm" variant="primary" onClick={() => onConfirm(name)}>{t('workshop:ask.confirm')}</Button>
        </div>
      </div>
    </div>
  );
}
