import { useSyncExternalStore } from 'react';
import { useCommonTranslation } from '../../i18n/commonPresentation.js';
import { presentStoredError } from '../../i18n/userMessage.js';
import { openFailures } from '../../store/openFailureNotice.js';
import { basename } from '../../utils/fileUtils.js';
import { NotificationToast } from './NotificationToast.jsx';

/** Texte d'un échec d'ouverture : partagé par la carte commune et les tunnels qui l'affichent sur place. */
export function openFailureText(t, failure) {
  if (!failure) return { title: '', detail: '' };
  const name = basename(failure.path) || failure.path;
  return {
    title: failure.kind === 'reveal' ? t('common:file.reveal.failed', { name }) : t('common:file.open.failed', { name }),
    detail: failure.error ? presentStoredError(failure.error) : '',
  };
}

// `projectKey` : époque de travail du projet (`store.workEpochRef`) ; l'hôte se re-rend à chaque changement de projet.
export function OpenFailureNotice({ channel = openFailures, projectKey }) {
  const { t } = useCommonTranslation();
  const published = useSyncExternalStore(channel.subscribe, channel.snapshot, channel.snapshot);
  const failure = published ? channel.seenIn(projectKey) : null;
  const { title, detail } = openFailureText(t, failure);
  return <NotificationToast visible={Boolean(failure)} severity="warning" title={title} detail={detail}
    resetKey={failure?.sequence} onClose={channel.dismiss} />;
}
