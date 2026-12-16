import { useEffect, useRef, useState } from 'react';
import { basename } from '../../utils/fileUtils.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { Button } from '../common/Button';
import { AppModalPortal } from '../common/AppModalPortal';

export function MediaRenameDialog({ item, onRename, onClose, onRenamed }) {
  const { t } = useMediaTranslation();
  const filename = basename(item.path);
  const dot = filename.lastIndexOf('.');
  const [name, setName] = useState(dot > 0 ? filename.slice(0, dot) : filename);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.select(); }, []);
  useEscapeKey(!busy, onClose);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const path = await onRename(item.path, name);
      if (path) onRenamed(path);
      onClose();
    } catch (error) {
      setError(error);
      setBusy(false);
    }
  }
  return (
    <AppModalPortal className="dialog-overlay">
      <form className="dialog-panel media-rename-dialog" role="dialog" aria-modal="true" aria-labelledby="media-rename-title" onSubmit={submit}>
        <h2 id="media-rename-title">{t('media:rename.action')}</h2>
        <label>
          {t('media:rename.name')}
          <input autoFocus ref={inputRef} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </label>
        <p>{t('media:rename.extension', { extension: dot > 0 ? filename.slice(dot) : '' })}</p>
        {error && <p role="alert">{presentStoredError(error)}</p>}
        <div className="dialog-actions">
          <Button disabled={busy} onClick={onClose}>{t('media:rename.cancel')}</Button>
          <Button type="submit" disabled={busy}>{t('media:rename.confirm')}</Button>
        </div>
      </form>
    </AppModalPortal>
  );
}
