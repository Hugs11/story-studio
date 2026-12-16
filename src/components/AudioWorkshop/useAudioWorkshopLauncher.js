// Ouverture et fermeture de l'atelier depuis la médiathèque : état de la séance (son + demande d'outil
// de l'arbre ou du graphe), sélection des extraits créés à la fermeture.
// Le montage paresseux du composant reste dans `MediaExplorerImpl.jsx`.
import { useCallback, useState } from 'react';
import { mediaRef } from '../../i18n/mediaPresentation.js';
import { getAudioAssemblyLogicalFileName } from '../../store/mediaToolContext.js';
import { sanitizeProjectPrefix } from '../../utils/projectPrefix.js';
import { AUDIO_EXTENSION_SUFFIX } from '../../utils/mediaFormats.js';
import { basename } from '../../utils/fileUtils';
import { cleanPath } from '../MediaExplorer/helpers';

/**
 * @param {object} options
 * @param {(requestId?: string) => void} [options.onInvalidateMediaToolRequest]
 * @param {(notice: object|null) => void} options.setCreationNotice
 * @param {(paths: string[]) => void} options.setPendingSelectPaths sélection (filtres et recherche remis)
 * @param {(popover: null) => void} options.setActivePopover
 * @param {(path: string) => { duration_secs?: number }|null|undefined} options.getMeta
 */
export function useAudioWorkshopLauncher({
  onInvalidateMediaToolRequest, setCreationNotice, setPendingSelectPaths, setActivePopover, getMeta,
}) {
  const [session, setSession] = useState(null);

  const withDuration = useCallback((item) => ({ ...item, durationSecs: getMeta(item.path)?.duration_secs }), [getMeta]);

  /** Geste de la médiathèque (tuile, popover) : seulement un audio existant. */
  const openWorkshop = useCallback((item) => {
    if (!item || item.kind !== 'audio' || !item.exists) return;
    onInvalidateMediaToolRequest?.();
    setCreationNotice(null);
    setActivePopover(null);
    setSession({ item: withDuration(item), request: null });
  }, [onInvalidateMediaToolRequest, setActivePopover, setCreationNotice, withDuration]);

  /** Nouveau montage depuis la barre Médias : ni source ni champ à remplacer. */
  const openNewWorkshop = useCallback(() => {
    onInvalidateMediaToolRequest?.();
    setCreationNotice(null);
    setActivePopover(null);
    setSession({ item: null, request: null });
  }, [onInvalidateMediaToolRequest, setActivePopover, setCreationNotice]);

  /** Selection dans l'ordre visible ; publication commune a Nouveau montage. */
  const openAssemblyWorkshop = useCallback((items, { request = null, projectName = '' } = {}) => {
    if (!request) onInvalidateMediaToolRequest?.();
    setCreationNotice(null);
    setActivePopover(null);
    setSession({
      item: null, request, initialItems: items,
      initialName: getAudioAssemblyLogicalFileName({
        items, storyNames: request?.storyNames, projectPrefix: sanitizeProjectPrefix(projectName),
      }).replace(AUDIO_EXTENSION_SUFFIX, ''),
    });
  }, [onInvalidateMediaToolRequest, setActivePopover, setCreationNotice]);

  /** Demande d'outil de l'arbre ou du graphe, déjà validée : l'histoire reste inchangée. */
  const openWorkshopForRequest = useCallback((request, item) => {
    setSession({ item: withDuration(item), request });
  }, [withDuration]);

  const closeWorkshop = useCallback((createdPaths = [], { savedPath } = {}) => {
    const request = session?.request;
    const paths = createdPaths.filter(Boolean);
    if (request) onInvalidateMediaToolRequest?.(request.requestId);
    setSession(null);
    if (paths.length === 0) return;
    setPendingSelectPaths(paths);
    // Les extraits ont déjà leur carte ; Enregistrer comme nouveau son ferme l'atelier sans en émettre.
    if (savedPath) setCreationNotice(mediaRef('media:toolResult.workshopCreated.single', { name: basename(cleanPath(savedPath)) }));
  }, [onInvalidateMediaToolRequest, session, setPendingSelectPaths, setCreationNotice]);

  return { session, openWorkshop, openNewWorkshop, openAssemblyWorkshop, openWorkshopForRequest, closeWorkshop };
}
