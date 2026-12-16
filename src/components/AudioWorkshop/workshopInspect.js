// Inspection anticipée des sons posés sur le montage : elle part dès le début du glisser ou à l'ouverture
// d'un son dans la source, pour que le dépôt n'attende plus le double décodage de `Source::inspect`.
// Une promesse par chemin exact (le chemin est écrit tel quel dans la recette). Avant de réutiliser un
// résultat, son `quickKey` est revérifié : un fichier modifié entre-temps est réinspecté, jamais posé avec
// une empreinte périmée. Une inspection anticipée qui échoue reste muette ; le dépôt réinspecte et c'est
// cette erreur-là qui s'affiche.

function sameQuickKey(a, b) {
  return !!a && !!b && a.size === b.size && a.modifiedMs === b.modifiedMs
    && a.createdMs === b.createdMs && a.edgesSha256 === b.edgesSha256;
}

/**
 * @param {{ inspect: (id: string, path: string, stream: number) => Promise<object>,
 *   quickKey: (path: string) => Promise<object> }} deps
 */
export function createInspectionCache({ inspect, quickKey }) {
  const pending = new Map();
  let controller = new AbortController();

  // Une inspection en cours est partagée : un dépôt pendant le décodage attend la même promesse.
  function start(id, path) {
    const signal = controller.signal;
    const entry = {};
    const promise = Promise.resolve().then(() => inspect(id, path, 0, { signal })).then((source) => {
      entry.source = source;
      return source;
    });
    entry.promise = promise;
    pending.set(path, entry);
    promise.catch(() => { if (pending.get(path) === entry) pending.delete(path); });
    return promise;
  }

  function prefetch(path) {
    if (path && !pending.has(path)) start('prefetch', path);
  }

  /** Source inspectée pour `path` (flux 0), avec l'identifiant voulu par l'appelant. */
  async function take(id, path) {
    const signal = controller.signal;
    signal.throwIfAborted();
    const entry = pending.get(path);
    if (entry) {
      try {
        const source = await entry.promise;
        if (sameQuickKey(source?.identity?.quickKey, await quickKey(path, { signal }))) return { ...source, id };
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        // Échec de l'anticipation ou du contrôle : on réinspecte ci-dessous.
      }
      if (pending.get(path) === entry) pending.delete(path);
    }
    signal.throwIfAborted();
    return start(id, path);
  }

  return { prefetch, take, peek: (path) => pending.get(path)?.source ?? null, clear: () => { controller.abort(); pending.clear(); controller = new AbortController(); } };
}
