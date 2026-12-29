// Publication d'un montage vers un champ son : l'ordre exigé par le contrat IPC de l'atelier.
//   publish -> affectation du champ (et de sa recette) -> publication en attente de confirmation
// Affectation refusée ou en échec : roll_back, l'ancien champ reste valide. Valider ne force aucune
// sauvegarde : la publication reste en attente (`pendingPublications.js`) et `confirm_assigned` part au
// prochain enregistrement manuel (ou « Enregistrer sous ») du projet ; l'enregistrement automatique ne confirme rien, la reprise à l'ouverture
// (`workshopRecover.js`) tranche ce qui n'a jamais été enregistré.
// Logique sans React ni accès direct au moteur : tout est injecté.

const PUBLISH_COMMAND = 'audio_workshop_publish';
const ROLL_BACK_COMMAND = 'audio_workshop_roll_back';

export const FIELD_ASSIGN_REFUSED = Object.freeze({ status: 'refused' });

/** Code de l'erreur levée quand l'affectation du champ n'a pas été appliquée. */
export const FIELD_ASSIGN_REFUSED_CODE = 'WORKSHOP_FIELD_ASSIGN_REFUSED';

/**
 * Issue du geste d'affectation d'un champ. Les éditeurs de menus rendent `undefined` (levée en cas
 * d'échec) ; le graphe rend `{ status }` sans rien lever : tout statut autre que `applied` est un refus.
 * @returns {void} lève `{ code: FIELD_ASSIGN_REFUSED_CODE, held }` si l'affectation n'est pas appliquée
 */
export function ensureFieldAssigned(outcome) {
  if (outcome === null || typeof outcome !== 'object' || typeof outcome.status !== 'string') return;
  if (outcome.status === 'applied') return;
  throw Object.assign(new Error(`workshop: field assignment ${outcome.status}`), {
    code: FIELD_ASSIGN_REFUSED_CODE,
    held: outcome.status === 'held',
  });
}

/**
 * Affectation de « Mettre à jour les N endroits » : un seul geste de projet remplace le son partout (le champ d'origine
 * en fait partie, une étape annulable), puis la recette suit le fichier produit (hors historique). Un remplacement qui
 * ne change rien lève (`FIELD_ASSIGN_REFUSED_CODE`), ce qui déclenche le roll_back de la publication. Un remplacement
 * partiel (graphe : un geste refusé après d'autres) garde la publication, puisque des endroits emploient déjà le
 * fichier produit, et passe `{ updated, total }` à `onPartial` pour que l'atelier dise ce qui a échoué.
 */
export function assignEverywhere({ from, replaceEverywhere, addRecipe, onMediaCreated, onPartial }) {
  return async ({ output, recipe }) => {
    // Arbre (synchrone) ou graphe (gestes, asynchrone) : le nombre d'endroits mis à jour, 0 = refusé.
    ensureFieldAssigned({ status: (await replaceEverywhere?.(from, output, { onPartial })) > 0 ? 'applied' : 'refused' });
    addRecipe?.(output, recipe);
    onMediaCreated?.(output);
    if (from) onMediaCreated?.(from);
  };
}

/**
 * @param {object} options
 * @param {(command: string, args: object) => Promise<any>} options.invoke
 * @param {(context: object, run: (output: object) => Promise<any>) => Promise<any>} options.runWithOutput
 * @param {object} options.outputContext contexte de sortie média du projet
 * @param {(applied: { output: string, recipe: object }) => Promise<void>|void} options.assign champ et recette ;
 *   lève si l'affectation n'est pas appliquée (voir `ensureFieldAssigned`)
 * @param {() => string} options.newRequestId
 * @param {object} options.recipe
 * @param {Record<string, string>} options.sources
 * @param {string|null} options.previousField
 * @param {boolean} options.sharedField
 * @param {string} options.outputStem
 * @param {string} options.project clé du projet (`workshopProjectKey`)
 * @param {string[]} [options.dependedOn] matière des recettes enregistrées (protège la sortie du roll_back)
 * @returns {Promise<{ status: 'pending', output: string, publicationId: string|null, project: string }>}
 */
export async function publishFieldRecipe({
  invoke, runWithOutput, outputContext, assign, newRequestId,
  recipe, sources, previousField, sharedField, outputStem, project, dependedOn = [],
}) {
  if (!(Number(recipe?.length) > 0)) throw new RangeError('workshop: empty recipe');
  const requestId = newRequestId();
  const result = await runWithOutput(outputContext, async (output) => invoke(PUBLISH_COMMAND, {
    requestId,
    recipe,
    sources,
    kind: { validation: { previousField: previousField ?? null, sharedField: sharedField === true } },
    outputStem,
    project,
    ...await output.arguments(),
  }));
  const { publicationId = null, output } = result;
  try {
    await assign({ output, recipe });
  } catch (error) {
    if (publicationId) {
      try { await invoke(ROLL_BACK_COMMAND, { publicationId, dependedOn }); } catch { /* la reprise reprendra le journal */ }
    }
    throw error;
  }
  return { status: 'pending', output, publicationId, project };
}

/**
 * « Associer à… » : vrai si le champ a été affecté. Un rejet (import, geste qui lève) vaut un refus, rendu avec son
 * erreur, au lieu d'une promesse rejetée que personne n'attend.
 * @returns {Promise<{ ok: boolean, error: unknown }>}
 */
export async function attemptAssociation(assign, target, path) {
  try {
    return { ok: !!(await assign?.(target, path)), error: null };
  } catch (error) {
    return { ok: false, error };
  }
}
