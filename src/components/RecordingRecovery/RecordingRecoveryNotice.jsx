import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { KEYS, read as readSetting } from '../../store/persistentSettings.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { NotificationToast } from '../common/NotificationToast.jsx';

/**
 * Compte rendu, une seule fois, des enregistrements interrompus (plantage, coupure) que le
 * moteur a finalisés au lancement. Il les rend déjà rangés chez leur projet : cet avis ne
 * fait que les nommer.
 */
export function RecordingRecoveryNotice() {
  const { t } = useMediaTranslation();
  const [notice, setNotice] = useState(null);
  const askedRef = useRef(false);

  // Une seule demande par lancement : l'emplacement de travail est lu dans les réglages, et le
  // moteur ne rend le compte rendu qu'une fois.
  useEffect(() => {
    if (askedRef.current) return;
    askedRef.current = true;
    invoke('microphone_recovery_notice', { workspaceDir: readSetting(KEYS.WORKSPACE_DIR, { defaultValue: '' }) || null })
      .then((result) => {
        const empty = !result || (!result.recovered.length && !result.unreadable.length && !result.failed.length);
        if (!empty) setNotice(result);
      })
      .catch(() => {});
  }, []);

  if (!notice) return null;
  const lines = [
    ...notice.recovered.map((take) => {
      if (take.inApp) return t('media:record.recovery.itemInApp', { name: take.name, dir: take.dir });
      return take.folder
        ? t('media:record.recovery.itemInFolder', { name: take.name, folder: take.folder })
        : t('media:record.recovery.item', { name: take.name });
    }),
    ...(notice.unreadable.length ? [t('media:record.recovery.unreadable', { count: notice.unreadable.length })] : []),
    ...notice.failed.map((failed) => t('media:record.recovery.failedItem', {
      name: failed.name,
      reason: presentStoredError({ userMessage: failed.message }),
    })),
  ];
  const title = notice.recovered.length
    ? t('media:record.recovery.title', { count: notice.recovered.length })
    : t('media:record.recovery.problem.title', { count: notice.unreadable.length + notice.failed.length });
  const close = () => setNotice(null);
  return (
    <NotificationToast
      // Reprise partielle (des prises récupérées, d'autres en échec) : résultat partiel, donc avertissement.
      severity={notice.unreadable.length || notice.failed.length ? (notice.recovered.length ? 'warning' : 'error') : 'info'}
      visible
      longDetail
      title={title}
      detail={lines.join('\n')}
      onClose={close}
    />
  );
}
