// Voie commune « trouver ou créer le PNG d'un pictogramme dans le projet courant ».
//
// Un seul fichier par dessin et par projet, quel que soit l'éditeur qui le demande
// (fiche, lot, import) : le PNG déjà présent dans le projet sert tel quel s'il a les
// octets du catalogue ; sinon le PNG du catalogue est copié dans `images-generees`
// sous `picto-<clé>.png`, sans jamais écraser un fichier (un homonyme aux octets
// étrangers garde les siens, la copie prend `picto-<clé>_2.png`).
//
// Deux demandes simultanées du même dessin dans le même projet partagent la même
// écriture. Chaque demande réussie rend une prise sur le fichier ; `settle` la rend
// en disant si l'affectation a eu lieu. Un fichier n'est retiré que s'il a été créé
// par cette voie, que plus aucune prise n'est en cours et que le projet vivant ne
// le désigne pas : une copie réutilisée ou partagée n'est jamais effacée.
import { beginProjectMediaOutput } from '../store/projectMediaOutput.js';
import { claimProjectPng } from '../store/projectImageFiles.js';
import { basename } from '../utils/fileUtils.js';
import { importPresentationError } from '../i18n/importPresentation.js';
import { isPictogramKey } from './catalog.js';

export function pictogramFileName(key) {
  // eslint-disable-next-line i18next/no-literal-string -- nom de fichier technique, identique au PNG du catalogue
  return `picto-${key}.png`;
}

// `picto-<clé>.png` ou une copie numérotée `picto-<clé>_N.png` (collision).
export function isPictogramFileOf(path, key) {
  const name = basename(path);
  const stem = `picto-${key}`;
  return name === `${stem}.png` || new RegExp(`^${stem}_\\d+\\.png$`).test(name);
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(bytes) {
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

const writeFailure = (cause) => importPresentationError('media:pictograms.error.write', {}, { cause });
const catalogFailure = () => importPresentationError('media:pictograms.error.catalog');

/**
 * `deps` : `loadCatalogBytes(key)` (octets du PNG fini), `expectedHash(key)` (empreinte
 * du manifeste), `fs` = `{ join, mkdir, writeFile, readFile, remove }`, et `begin`
 * (réservation des médias du projet, `beginProjectMediaOutput` par défaut).
 */
export function createProjectPictogramFiles(deps) {
  const begin = deps.begin ?? beginProjectMediaOutput;
  const inflight = new Map();

  async function sameBytes(path, hash) {
    try { return (await sha256Hex(await deps.fs.readFile(path))) === hash; } catch { return false; }
  }

  async function produce(output, key, knownPaths) {
    const hash = await deps.expectedHash(key);
    const bytes = await deps.loadCatalogBytes(key);
    if (!hash || (await sha256Hex(bytes)) !== hash) throw catalogFailure();
    // Déjà dans le projet (y compris après un déplacement du projet) : même fichier.
    for (const path of knownPaths) {
      if (isPictogramFileOf(path, key) && await sameBytes(path, hash)) return { path, created: false };
    }
    const directory = await output.directory('images-generees');
    await deps.fs.mkdir(directory, { recursive: true });
    return claimProjectPng({
      directory,
      filename: pictogramFileName(key),
      bytes,
      join: deps.fs.join,
      writeFile: deps.fs.writeFile,
      reuse: (path) => sameBytes(path, hash),
      tooMany: () => writeFailure(),
    });
  }

  /**
   * Réserve les médias du projet avant toute attente (un verrou de sauvegarde refuse
   * aussitôt), puis rend `{ path, created, settle }`. `settle({ assigned, isReferenced })`
   * doit être appelé une fois, affectation faite ou refusée.
   *
   * Une demande compte sa prise **avant** sa première attente : un retrait ne peut donc
   * pas passer entre la découverte du fichier et son affectation. Tant qu'un fichier
   * créé n'est pas réglé, la même entrée sert les demandes suivantes ; pendant son
   * retrait, elles attendent puis repartent de zéro.
   */
  async function ensure({ key, mediaStorage, knownPaths = [] }) {
    if (!isPictogramKey(key)) throw writeFailure();
    const output = begin(mediaStorage);
    try {
      const scope = mediaStorage?.ephemeral
        ? `session|${mediaStorage?.root ?? ''}`
        : `${mediaStorage?.root ?? ''}|${mediaStorage?.storage?.workId ?? ''}`;
      const slot = `${scope}|${key}`;
      let entry = inflight.get(slot);
      while (entry?.closing) {
        await entry.closing;
        entry = inflight.get(slot);
      }
      if (!entry) {
        entry = { claims: 0, assigned: false, closing: null, promise: null };
        entry.promise = produce(output, key, knownPaths);
        inflight.set(slot, entry);
        const current = entry;
        // Un fichier déjà présent n'est jamais retiré : l'entrée n'a rien à garder.
        entry.promise.then(
          (result) => { if (!result.created && inflight.get(slot) === current) inflight.delete(slot); },
          () => { if (inflight.get(slot) === current) inflight.delete(slot); },
        );
      }
      entry.claims += 1;
      let result;
      try { result = await entry.promise; } catch (error) { entry.claims -= 1; throw error; }
      const { path, created } = result;
      const held = entry;
      let settled = false;
      return {
        path,
        created,
        async settle({ assigned = false, isReferenced = () => true } = {}) {
          if (settled) return;
          settled = true;
          held.claims -= 1;
          if (assigned) held.assigned = true;
          if (!created || held.claims > 0) return;
          const drop = !held.assigned && !isReferenced(path);
          if (!drop) {
            if (inflight.get(slot) === held) inflight.delete(slot);
            return;
          }
          held.closing = deps.fs.remove(path).catch(() => {}).finally(() => {
            if (inflight.get(slot) === held) inflight.delete(slot);
          });
          await held.closing;
        },
      };
    } finally { output.release(); }
  }

  return { ensure };
}
