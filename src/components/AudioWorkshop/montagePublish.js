// Publication d'un montage qui n'écrit AUCUN champ : « Créer un extrait » du montage (la plage, ou tout
// le montage sans plage) et « Enregistrer comme nouveau son » (atelier ouvert depuis la médiathèque). Le moteur écrit
// un fichier de la médiathèque (publication « extract » : rien à confirmer) ; la recette le suit, hors historique.
// Logique sans React ni accès direct au moteur : tout est injecté.
import { extractOutputStem } from './workshopExtract.js';

const PUBLISH_COMMAND = 'audio_workshop_publish';

/**
 * Recette de ce qui sera produit : celle du montage, ou la plage `[start, stop)` recalée à zéro (geste `extract` du
 * moteur, qui reste l'autorité). Sans plage valide (`range` nul), tout le montage.
 * @param {(gesture: object) => Promise<{ recipe: object }>} query
 * @param {object} recipe
 * @param {{ ok: boolean, inFrame?: number, outFrame?: number }|null} range
 */
export async function recipeToPublish(query, recipe, range) {
  if (!range?.ok) return recipe;
  const outcome = await query({ kind: 'extract', start: range.inFrame, stop: range.outFrame });
  return outcome.recipe;
}

/**
 * @param {object} options
 * @param {(command: string, args: object) => Promise<any>} options.invoke
 * @param {(context: object, run: (output: object) => Promise<any>) => Promise<any>} options.runWithOutput
 * @param {object} options.outputContext contexte de sortie média du projet
 * @param {() => string} options.newRequestId
 * @param {object} options.recipe recette à écrire (déjà recalée à zéro pour une plage)
 * @param {Record<string, string>} options.sources
 * @param {string} options.name nom saisi (nettoyé ici)
 * @param {string} options.fallbackName nom si le champ est vide
 * @param {string} options.project clé du projet
 * @param {(applied: { output: string, recipe: object }) => void} [options.register] recette et médiathèque
 * @returns {Promise<{ output: string, recipe: object }>}
 */
export async function publishMontageSound({
  invoke, runWithOutput, outputContext, newRequestId, recipe, sources, name, fallbackName, project, register,
}) {
  if (!(Number(recipe?.length) > 0)) throw new RangeError('workshop: empty recipe');
  const result = await runWithOutput(outputContext, async (output) => invoke(PUBLISH_COMMAND, {
    requestId: newRequestId(),
    recipe,
    sources,
    kind: 'extract',
    outputStem: extractOutputStem(name, fallbackName),
    project,
    ...await output.arguments(),
  }));
  register?.({ output: result.output, recipe });
  return { output: result.output, recipe };
}
