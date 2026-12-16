// Le transport média du simulateur de graphe à plat — la moitié qui touche au
// disque et à l'archive, tenue à l'écart de `flatGraph.js` pour que celui-ci
// reste éprouvable sans Tauri.
//
// Une requête média dit d'où viennent les octets, jamais ce qu'ils valent : le
// choix du média appartient au graphe, et il est le même quelle que soit la
// source.

import { MEDIA_FROM_CONSULTATION, MEDIA_FROM_PACK, mediaRequestKey } from './flatGraph.js';
import { createRoutedAudioPlayer, USAGE_SIMULATOR } from '../../audio/transportRouting.js';
import { createUrlCache, getLocalUrl, getZipAssetUrl } from './useUrlCache';

export async function loadFlatMedia(request) {
  // L'ouverture et les erreurs appartiennent au transport natif, au geste Play.
  return request;
}

export function createFlatAudio(loaded, options) {
  if (!loaded) return null;
  if (loaded.kind === MEDIA_FROM_CONSULTATION) {
    return createRoutedAudioPlayer(USAGE_SIMULATOR, {
      entry: { consultation: loaded.consultationId, media: loaded.mediaId },
    }, options);
  }
  if (loaded.kind !== MEDIA_FROM_PACK) {
    return loaded.path ? createRoutedAudioPlayer(USAGE_SIMULATOR, { path: loaded.path }, options) : null;
  }
  return createRoutedAudioPlayer(USAGE_SIMULATOR, {
    entry: { zip: loaded.zipPath, asset: loaded.assetName },
  }, options);
}

// Les object URLs d'image restent détenues par `useUrlCache`, qui les révoque à
// la fermeture du simulateur. Aucun consommateur isolé ne les révoque.
export function loadFlatImageUrl(request) {
  return request.kind === MEDIA_FROM_PACK
    ? getZipAssetUrl(request.zipPath, request.assetName)
    : getLocalUrl(request.path);
}

/**
 * Audio : ouverture native par identifiants opaques. Images : octets lus par
 * `readAsset`, type publié avec la consultation. Le lecteur et les URL d'image
 * appartiennent à ce chargeur et sont libérés par `dispose`.
 *
 * Un refus d'image rend `null` ; un refus audio publie `error`. Les deux
 * préviennent `onFailure`, qui propose de relancer une consultation expirée.
 */
export function createConsultationMediaLoader({ consultationId, mediaTypes = {}, readAsset, onFailure = () => {} }) {
  const cache = createUrlCache();
  let disposed = false;
  let audio = null;
  const typeOf = (request) => (Object.hasOwn(mediaTypes, request.mediaId) ? mediaTypes[request.mediaId] : 'application/octet-stream');
  async function bytes(request) {
    if (disposed) return null;
    try {
      return await readAsset(request);
    } catch (error) {
      if (!disposed) onFailure(error);
      return null;
    }
  }
  return {
    async loadAudio(request) {
      return disposed ? null : { ...request, consultationId: consultationId ?? request.consultationId };
    },
    createAudio(loaded, options) {
      if (disposed) return null;
      audio?.destroy();
      audio = createFlatAudio(loaded, options);
      audio?.addEventListener('error', (event) => { if (!disposed) onFailure(event.error); });
      return audio;
    },
    async loadImageUrl(request) {
      const key = mediaRequestKey(request);
      if (cache.has(key)) return cache.get(key);
      const data = await bytes(request);
      if (!data || disposed) return null;
      const url = URL.createObjectURL(new Blob([data], { type: typeOf(request) }));
      return cache.set(key, url);
    },
    dispose() {
      disposed = true;
      audio?.destroy();
      audio = null;
      cache.revokeAll();
    },
  };
}
