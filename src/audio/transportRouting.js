// Les ecoutes applicatives utilisent exclusivement le transport natif.
import { createNativeAudioPlayer } from './nativeAudioPlayer.js';

export const TRANSPORT_NATIVE = 'native';

/** Usage routable : le lecteur d'un champ audio (arbre, graphe). */
export const USAGE_FIELD = 'field';

/** Usage routable : le lecteur du panneau source de l'atelier audio (natif d'emblée, sans branche WebAudio). */
export const USAGE_WORKSHOP = 'workshop';

/** Usage routable : l'écoute rapide de la médiathèque (Espace sur un son), natif sans URL blob. */
export const USAGE_LIBRARY = 'library';

/** Usage routable : l'aperçu d'une prise micro, natif sans URL blob. */
export const USAGE_RECORDING = 'recording';

/** Écoute des résultats IA et du son d'accueil de l'agrégateur, sans URL blob. */
export const USAGE_QUEUE = 'queue';
export const USAGE_AGGREGATE = 'aggregate';
export const USAGE_SIMULATOR = 'simulator';

/** Usages qualifiés en natif ; tous utilisent le transport natif. */
export const TRANSPORT_BY_USAGE = Object.freeze({
  [USAGE_FIELD]: TRANSPORT_NATIVE, [USAGE_WORKSHOP]: TRANSPORT_NATIVE, [USAGE_LIBRARY]: TRANSPORT_NATIVE,
  [USAGE_RECORDING]: TRANSPORT_NATIVE,
  [USAGE_QUEUE]: TRANSPORT_NATIVE, [USAGE_AGGREGATE]: TRANSPORT_NATIVE,
  [USAGE_SIMULATOR]: TRANSPORT_NATIVE,
});

export function transportFor(usage) {
  return TRANSPORT_BY_USAGE[usage] ?? TRANSPORT_NATIVE;
}

/**
 * Lecteur du transport choisi pour `usage`. Le natif lit un chemin de fichier (`source.path`) ou une
 * entrée (`source.entry`) ou recette (`source.recipe` + `source.sources`).
 */
export function createRoutedAudioPlayer(_usage, source, options) {
  return createNativeAudioPlayer(source.recipe || source.entry ? source : source.path, options);
}
