// Toutes les lectures de l'application utilisent le transport natif ; la prise du moteur
// les départage (le dernier geste gagne). WebAudio ne subsiste que dans la sonde de banc.
// Cet arbitre suit les lecteurs actifs pour les arrêter avant une prise micro ou une
// opération sur leurs fichiers. Sur le banc, il attend aussi l'arrêt effectif des
// lecteurs d'un autre transport avant de lancer le suivant.
//
// Un lecteur est actif de sa demande de lecture à sa pause, sa fin, son éviction ou sa
// destruction. Son contrat expose transportKind et pause(), dont la promesse éventuelle
// se résout à l'arrêt effectif.

export const KIND_WEBAUDIO = 'webaudio';

export function createPlaybackArbiter() {
  const active = new Set();

  return {
    noteStarted(player) {
      active.add(player);
    },

    noteStopped(player) {
      active.delete(player);
    },

    /**
     * À appeler avant de démarrer `player`. Rend `undefined` s'il n'y a rien à attendre (aucun
     * lecteur d'un autre transport à arrêter), sinon une promesse résolue
     * quand chaque lecteur d'un autre transport est arrêté.
     */
    beforePlay(player) {
      const kind = player.transportKind ?? 'webaudio';
      const waits = [];
      for (const other of [...active]) {
        if (other === player || (other.transportKind ?? 'webaudio') === kind) continue;
        active.delete(other);
        try {
          const stopped = other.pause();
          if (stopped && typeof stopped.then === 'function') waits.push(stopped.catch(() => {}));
        } catch {
          // Un lecteur en défaut ne doit pas empêcher le suivant de jouer.
        }
      }
      return waits.length ? Promise.all(waits).then(() => undefined) : undefined;
    },

    /**
     * Arrête chaque lecteur actif, de tout transport (prise du micro, atelier audio). Même contrat que
     * `beforePlay` : `undefined` sans attente, sinon une promesse résolue quand tous sont arrêtés.
     */
    stopAll() {
      const waits = [];
      for (const other of [...active]) {
        active.delete(other);
        try {
          const stopped = other.pause();
          if (stopped && typeof stopped.then === 'function') waits.push(stopped.catch(() => {}));
        } catch {
          // Un lecteur en défaut ne doit pas empêcher les autres de s'arrêter.
        }
      }
      return waits.length ? Promise.all(waits).then(() => undefined) : undefined;
    },

    activeCount: () => active.size,
  };
}

export const playbackArbiter = createPlaybackArbiter();
