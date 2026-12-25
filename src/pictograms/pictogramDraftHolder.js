// Pictogramme choisi pour le brouillon d'une fenêtre parente (couverture du pack),
// pour les seuls récents : ils ne bougent qu'après le succès de la validation parente, et
// seulement si le champ envoyé est bien ce PNG. Le fichier, lui, reste dans le projet
// quelle que soit l'issue (`preparePictogramDraft`). Un seul choix en attente à la fois.
//
// La validation prend le choix en charge dès son début (`submit()`), pour qu'une fermeture
// pendant son attente ne l'oublie pas : `settle(payload)` après son succès, `abort()` si
// elle est refusée ou tenue (le choix revient au brouillon si la fenêtre est encore
// ouverte). Aucune dépendance.
export function createPictogramDraftHolder({ field, record }) {
  let pending = null;
  let closed = false;
  return {
    // `prepared` : `{ path, key }`. Rend le chemin à poser, ou `null` si la fenêtre est fermée.
    accept(prepared) {
      if (closed) return null;
      pending = { path: prepared.path, key: prepared.key };
      return pending.path;
    },
    submit() {
      const choice = pending;
      pending = null;
      let done = false;
      return {
        settle(payload) {
          if (done) return;
          done = true;
          if (choice && Object.hasOwn(payload ?? {}, field) && payload[field] === choice.path) {
            Promise.resolve().then(() => record(choice.key)).catch(() => {});
          }
        },
        abort() {
          if (done) return;
          done = true;
          if (choice && !closed && !pending) pending = choice;
        },
      };
    },
    discard() { pending = null; },
    close() {
      closed = true;
      pending = null;
    },
    open() { closed = false; },
    get pendingPath() { return pending?.path ?? null; },
  };
}
