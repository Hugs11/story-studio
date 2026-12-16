// Notice « Fusion en cours… » : visible du début à la fin du rendu, une seule fois même si l'arbre et le
// graphe sont montés ensemble (voir `store/storyMergeLock.js`).
import { useEffect, useId, useSyncExternalStore } from 'react';
import { NotificationToast } from './NotificationToast.jsx';
import { useMediaTranslation } from '../../i18n/useMediaTranslation.js';
import { translateMedia } from '../../i18n/mediaPresentation.js';
import {
  getStoryMergeSnapshot,
  readStoryMergeNotice,
  registerStoryMergeNoticeHost,
  subscribeStoryMerge,
} from '../../store/storyMergeLock.js';

export function StoryMergeNotice() {
  useMediaTranslation();
  const hostId = useId();
  useEffect(() => registerStoryMergeNoticeHost(hostId), [hostId]);
  const { running, host } = readStoryMergeNotice(useSyncExternalStore(subscribeStoryMerge, getStoryMergeSnapshot, getStoryMergeSnapshot));
  if (!running || host !== hostId) return null;
  return <NotificationToast visible
    title={translateMedia('workshop:merge.running')} severity="info"
    dismissible={false} autoCloseMs={null} />;
}
