// Échec d'« Afficher dans l'explorateur » ou d'« Ouvrir » depuis un menu déjà refermé : une seule carte
// d'avertissement, remplacée par l'échec suivant (règle 4 : le refus et son motif, jusqu'à sa fermeture).
export function createOpenFailureChannel() {
  let current = null;
  let sequence = 0;
  const listeners = new Set();
  const emit = () => { for (const listener of listeners) listener(); };
  return {
    publish(failure) { current = { ...failure, sequence: ++sequence }; emit(); },
    dismiss() { if (current) { current = null; emit(); } },
    // L'échec appartient à la session du projet où la carte l'a montré la première fois : il n'est plus rendu après
    // un changement de projet, même si la carte a été démontée entre-temps (écran Catalogue). Rend l'échec ou null.
    seenIn(projectKey) {
      if (!current) return null;
      if (current.projectKey === undefined) current.projectKey = projectKey;
      return current.projectKey === projectKey ? current : null;
    },
    snapshot: () => current,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

export const openFailures = createOpenFailureChannel();

/**
 * Lance l'ouverture et publie son échec au lieu de l'avaler. `kind` : 'reveal' (dossier parent, fichier
 * sélectionné) ou 'open' (application par défaut). `onFailure` remplace la carte commune quand la surface de départ
 * affiche elle-même le motif (tunnel modal, sous lequel la pile reste cachée).
 */
export async function runOpenOrNotify(action, path, { kind = 'open', onFailure = null, channel = openFailures, warn = null } = {}) {
  try {
    await action(path);
    return true;
  } catch (error) {
    warn?.(error);
    if (onFailure) onFailure({ kind, path, error });
    else channel.publish({ kind, path, error });
    return false;
  }
}
