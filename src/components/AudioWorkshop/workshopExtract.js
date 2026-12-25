// Geste « Créer un extrait » : un fichier écrit tout de suite en médiathèque (recette -> publication
// `extract`). Logique sans React ni accès direct au moteur : `invoke`, l'analyse de la source et la
// destination de sortie sont injectés, ce qui permet de la tester seule.
//
// Parité 0.9.13 : sortie FLAC dans `fichiers-importes` (suffixe de collision fait par Rust, jamais
// d'écrasement), étiquettes de la source + « découpe », un échec n'efface pas les réussites.
//
// Un extrait demandé n'est jamais perdu : une publication commencée va au bout, elle n'est jamais
// annulée à la fermeture. La fermeture attend sa fin (`requestClose`) ; la suite donnée au fichier
// (recette, médiathèque, étiquettes) ne s'exécute que pendant que l'atelier est ouvert.
import { stripAudioExtension } from '../../utils/mediaFormats.js';
import { basename } from '../../utils/fileUtils.js';
import {
  emptyWorkshopRecipe, framesToSeconds, resolveSourceRange,
  WORKSHOP_EXTRACT_BLOCK_ID, WORKSHOP_TRACK_ID,
} from './workshopRecipe.js';
import { workshopProjectKey } from './workshopProject.js';

export const WORKSHOP_SOURCE_ID = 'source-1';

/** Nom d'un son sans son extension : base du nom d'extrait proposé. */
export function sourceStem(name) {
  const clean = String(name || '').trim();
  return stripAudioExtension(clean) || clean;
}

/** Nom d'un extrait créé tel qu'on l'annonce : celui que l'utilisateur a saisi, sans l'extension du fichier. */
export const extractDisplayName = (fileName) => sourceStem(fileName);

/** Nom du fichier d'extrait : extension tapée retirée, repli traduit si vide. */
export function extractOutputStem(typed, fallbackName) {
  return stripAudioExtension(String(typed ?? '').trim()).trim() || fallbackName;
}

export async function publishExtract({ source, sourcePath, range, requested, env, requestId, invoke, runWithOutput, signal }) {
  // Une seule recette de départ : la source posée au début de l'unique piste.
  const { recipe } = await invoke('audio_workshop_apply_gesture', {
    recipe: emptyWorkshopRecipe(),
    gesture: {
      kind: 'place',
      track: WORKSHOP_TRACK_ID,
      id: WORKSHOP_EXTRACT_BLOCK_ID,
      source,
      sourceIn: range.inFrame,
      sourceOut: range.outFrame,
      placement: { kind: 'append' },
    },
  });
  signal?.throwIfAborted();
  const context = env.mediaStorage ?? { root: env.workspaceDir, ephemeral: true };
  const result = await runWithOutput(context, async (output) => invoke('audio_workshop_publish', {
    requestId,
    recipe,
    sources: { [source.id]: sourcePath },
    kind: 'extract',
    outputStem: requested,
    project: workshopProjectKey({ savePath: env.savePath, workspaceDir: env.workspaceDir }),
    ...await output.arguments(),
  }));
  const path = result.output;
  return { path, recipe };
}

const refusal = (key, extra = {}) => ({ ok: false, error: { key }, ...extra });

/**
 * @param {object} options
 * @param {string} options.sourcePath
 * @param {(command: string, args: object) => Promise<any>} options.invoke
 * @param {(id: string, path: string, stream: number) => Promise<object>} options.inspectSource
 * @param {(context: object, run: (output: object) => Promise<any>) => Promise<any>} options.runWithOutput
 * @param {() => object} options.getEnv valeurs vivantes : `mediaStorage`, `workspaceDir`, `savePath`, `sourceTags` (étiquettes de la source),
 *   `projectEpoch`, `onMediaCreated`, `onAddMediaTag`, `addAudioRecipe`, `tagLabel()`, `fallbackName()`
 * @param {() => string} options.newRequestId
 * @param {(state: object) => void} [options.onChange]
 */
export function createExtractor({
  sourcePath, invoke, inspectSource, runWithOutput, getEnv, newRequestId, onChange = () => {},
}) {
  let source = null;
  let sourceStatus = 'idle';
  let sourceError = null;
  let preparing = null;
  let busy = false;
  let pendingName = null;
  let closed = false;
  let current = null;
  let listening = null;
  const created = [];

  const snapshot = () => ({ sourceStatus, sourceError, busy, pendingName, createdCount: created.length });
  const notify = () => onChange(snapshot());

  /** Analyse la source une seule fois (elle décode le fichier entier) ; sans effet ensuite. */
  function prepare() {
    if (!preparing) {
      sourceStatus = 'pending';
      notify();
      preparing = Promise.resolve()
        .then(() => inspectSource(WORKSHOP_SOURCE_ID, sourcePath, 0))
        .then((result) => { source = result; sourceStatus = 'ready'; })
        .catch((error) => { sourceError = error; sourceStatus = 'failed'; })
        .finally(() => { if (!closed) notify(); });
    }
    return preparing;
  }

  /**
   * Recette à un bloc du son entier (`place` en fin de la recette vide) et dictionnaire des sources, pour
   * écouter la source exacte (copie de travail) : une seule demande au moteur, `null` sans source analysée
   * ou si le moteur refuse (l'écoute reste alors directe).
   */
  function listenSource() {
    if (sourceStatus !== 'ready' || !source) return Promise.resolve(null);
    listening ??= invoke('audio_workshop_apply_gesture', {
      recipe: emptyWorkshopRecipe(),
      gesture: {
        kind: 'place',
        track: WORKSHOP_TRACK_ID,
        id: WORKSHOP_EXTRACT_BLOCK_ID,
        source,
        sourceIn: 0,
        sourceOut: source.length,
        placement: { kind: 'append' },
      },
    }).then(({ recipe }) => ({ recipe, sources: { [source.id]: sourcePath } }), () => null);
    return listening;
  }

  async function run({ markIn, markOut, name }) {
    const env = getEnv();
    // Projet du geste : l'extrait n'entre que dans la médiathèque de ce projet.
    const projectEpoch = env.projectEpoch;
    const requested = extractOutputStem(name, env.fallbackName());
    if (!env.workspaceDir) return refusal('workshop:error.workspace.missing', { name: requested });
    if (sourceStatus === 'failed') return { ok: false, error: sourceError, name: requested };
    if (sourceStatus !== 'ready') return refusal('workshop:error.preparing', { name: requested });
    const range = resolveSourceRange({ markIn, markOut, length: source.length });
    if (!range.ok) return refusal('workshop:range.invalid', { name: requested });

    const requestId = newRequestId();
    try {
      const { path, recipe } = await publishExtract({
        source, sourcePath, range, requested, env, requestId, invoke, runWithOutput,
      });
      // La recette suit le fichier produit ; l'ajout à la médiathèque vient ensuite.
      env.addAudioRecipe?.(path, recipe);
      env.onMediaCreated?.(path, { projectEpoch });
      for (const tag of new Set([...(env.sourceTags ?? []), env.tagLabel()])) env.onAddMediaTag?.(path, tag);
      const fileName = basename(path);
      created.push({ path, name: fileName });
      return { ok: true, path, name: fileName, duration: framesToSeconds(recipe.length ?? range.frames) };
    } catch (error) {
      return { ok: false, error, name: requested };
    }
  }

  /** Une publication à la fois : un second appel pendant la première est refusé sans effet. */
  async function create(args) {
    if (busy) return { ok: false, busy: true };
    busy = true;
    pendingName = extractOutputStem(args?.name, getEnv().fallbackName());
    notify();
    const done = run(args);
    current = { done };
    try { return await done; } finally {
      busy = false;
      pendingName = null;
      current = null;
      if (!closed) notify();
    }
  }

  /**
   * Demande de fermeture de l'atelier. Sans publication en cours : fermeture immédiate. Sinon attend
   * la fin de l'écriture, sans l'annuler : réussite -> `{ closed: true, created }` (l'extrait compte) ;
   * échec -> `{ closed: false, failure }` (l'atelier reste ouvert, l'erreur nommée est à afficher).
   */
  async function requestClose() {
    const pending = current;
    let result = null;
    if (pending?.done) { try { result = await pending.done; } catch { /* le résultat est déjà rendu à l'appelant */ } }
    if (result && result.ok === false && !result.busy) return { closed: false, failure: result };
    return { closed: true, created: created.map((entry) => entry.path) };
  }

  /** Démontage : plus aucune notification ; attend la fin d'une écriture en cours (jamais d'annulation). */
  async function finish() {
    closed = true;
    const pending = current;
    if (pending?.done) { try { await pending.done; } catch { /* le résultat est déjà rendu à l'appelant */ } }
    return created.map((entry) => entry.path);
  }

  return { prepare, listenSource, create, requestClose, finish, getState: snapshot, getCreated: () => [...created] };
}
