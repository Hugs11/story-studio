// « Fusionner les histoires » : les parties l'une après l'autre sur une piste, écrites tout de suite en
// médiathèque avec leur recette (rouvrable par « Éditer »), puis remplacées dans l'arbre par une seule histoire.
// Les règles de remplacement sont celles de l'assembleur historique, reprises telles quelles :
// `getAssemblyReplacementEligibility` (parent, consécutives, références entrantes) et
// `replaceStoriesWithAssembledStory` (identité de la première, navigation terminale de la dernière).
// Logique sans React ni accès direct au moteur : `invoke`, l'analyse des sources, le contexte de sortie et
// le remplacement sont injectés (tests).
//
// Le son est un fichier de la médiathèque dès sa création (publication « extrait » : rien à confirmer) ; un
// remplacement refusé ne le retire pas.
import { createMediaToolSourceSignature, getAssemblyReplacementEligibility } from './mediaToolContext.js';
import { mediaRefusal, translateMedia } from '../i18n/mediaPresentation.js';
import { emptyWorkshopRecipe, WORKSHOP_TRACK_ID } from '../components/AudioWorkshop/workshopRecipe.js';
import { workshopProjectKey } from '../components/AudioWorkshop/workshopProject.js';
import { sanitizeImportedName } from './importedNames.js';
import { LEADING_TRACK_NUMBER } from './titleText.js';

// Suffixe de partie (« , Pt.1 », « Partie 2 », « (3) »), séparé par une virgule, un point, un tiret…
const TRAILING_PART = /[\s,;._–—-]+(?:pt\.?|part(?:ie)?)\s*(?:n[°º]?\s*)?\d+\s*$|\s*[([]\s*\d+\s*[\])]\s*$/iu;

function cleanStoryName(name) {
  return String(name || '')
    .trim()
    .replace(LEADING_TRACK_NUMBER, '')
    .replace(TRAILING_PART, '')
    .replace(/[\s,;._–—-]+$/u, '')
    .trim();
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

// Préfixe commun (sans casse) qui s'arrête à une frontière de mot dans chaque nom : « Le loup » et « La chèvre »
// ne partagent pas « L ».
function commonWordPrefix(names) {
  let length = 0;
  const first = names[0];
  while (length < first.length && names.every((name) => (
    length < name.length && name[length].toLocaleLowerCase() === first[length].toLocaleLowerCase()
  ))) length += 1;
  while (length > 0 && !names.every((name) => name.length === length || !WORD_CHAR.test(name[length]))) length -= 1;
  return first.slice(0, length).replace(/[\s,;._–—-]+$/u, '').trim();
}

/**
 * Nom (sans extension) du son et de l'histoire fusionnés : numéro de piste et suffixe de partie retirés, puis nom
 * commun s'il y en a un (frontière de mot), sinon repli « <première>_assemble » (règle de l'assembleur historique).
 * Un nom vide prend le texte « sans nom » de la langue active.
 */
export function mergedStoryName(storyNames) {
  const names = (storyNames ?? []).map((name) => cleanStoryName(name) || translateMedia('media:story.unnamed'));
  if (names.length === 0) return translateMedia('media:story.unnamed');
  const firstKey = names[0].toLocaleLowerCase();
  if (names.every((name) => name.toLocaleLowerCase() === firstKey)) return names[0];
  return commonWordPrefix(names) || `${names[0]}_assemble`;
}

const failure = (stage, extra = {}) => ({ ok: false, stage, ...extra });

/**
 * @param {object} options
 * @param {object} options.project projet courant
 * @param {string[]} options.entryIds histoires sélectionnées
 * @param {(command: string, args: object) => Promise<any>} options.invoke
 * @param {(id: string, path: string, stream: number) => Promise<object>} options.inspectSource
 * @param {(context: object, run: (output: object) => Promise<any>) => Promise<any>} options.runWithOutput
 * @param {() => object} options.getEnv `mediaStorage`, `workspaceDir`, `savePath`, `projectEpoch`, `onMediaCreated`, `addAudioRecipe`, `isSameProject` (le projet de départ est toujours ouvert)
 * @param {() => string} options.newRequestId
 * @param {() => object} [options.readProject] projet vivant (lu juste avant le remplacement) ; défaut : `project`
 * @param {(options: { entryIds: string[], outputPath: string, logicalName: string }) => object} options.replaceStories
 *   remplacement d'arbre en une étape annulable ; rend le résultat de `replaceStoriesWithAssembledStory`
 * @returns {Promise<{ ok: true, path: string, name: string, outcome: object }
 *   | { ok: false, stage: 'eligibility', refusal: object }
 *   | { ok: false, stage: 'workspace' }
 *   | { ok: false, stage: 'sound', error: unknown }
 *   | { ok: false, stage: 'replace', path: string, name: string, refusal: object }>}
 */
export async function mergeStories({
  project, entryIds, invoke, inspectSource, runWithOutput, getEnv, newRequestId, replaceStories, readProject = () => project,
}) {
  const eligibility = getAssemblyReplacementEligibility(project, entryIds);
  if (!eligibility.valid) return failure('eligibility', { refusal: eligibility });

  const env = getEnv();
  if (!env.workspaceDir) return failure('workspace');
  const projectEpoch = env.projectEpoch;
  const sourceSignature = createMediaToolSourceSignature(project, eligibility.entryIds);
  const name = mergedStoryName(eligibility.stories.map((story) => story.name));
  let path;
  try {
    // Une source par fichier distinct, analysée une fois ; les blocs se posent à la suite, dans l'ordre de l'arbre.
    const sourceIds = new Map();
    const sources = new Map();
    let recipe = emptyWorkshopRecipe();
    for (const [index, story] of eligibility.stories.entries()) {
      let id = sourceIds.get(story.audio);
      if (!id) {
        id = `source-${sourceIds.size + 1}`;
        sourceIds.set(story.audio, id);
        sources.set(id, await inspectSource(id, story.audio, 0));
      }
      const source = sources.get(id);
      ({ recipe } = await invoke('audio_workshop_apply_gesture', {
        recipe,
        gesture: {
          kind: 'place',
          track: WORKSHOP_TRACK_ID,
          id: `part-${index + 1}`,
          source,
          sourceIn: 0,
          sourceOut: source.length,
          placement: { kind: 'append' },
        },
      }));
    }
    const context = env.mediaStorage ?? { root: env.workspaceDir, ephemeral: true };
    const result = await runWithOutput(context, async (output) => invoke('audio_workshop_publish', {
      requestId: newRequestId(),
      recipe,
      sources: Object.fromEntries([...sourceIds].map(([audio, id]) => [id, audio])),
      kind: 'extract',
      outputStem: sanitizeImportedName(name, translateMedia('media:story.unnamed'), { preserveHyphens: true }),
      project: workshopProjectKey({ savePath: env.savePath, workspaceDir: env.workspaceDir }),
      ...await output.arguments(),
    }));
    path = result.output;
    // La recette suit le fichier produit, dans le projet d'où part la fusion seulement ; l'ajout à la
    // médiathèque vient ensuite (garde d'epoch de `onMediaCreated`).
    if (env.isSameProject?.() !== false) env.addAudioRecipe?.(path, recipe);
    env.onMediaCreated?.(path, { projectEpoch });
  } catch (error) {
    return failure('sound', { error });
  }

  // Le rendu est long : projet ouvert à la place, ou histoires modifiées entre-temps = pas de remplacement,
  // le son reste en médiathèque.
  if (env.isSameProject?.() === false) return failure('replace', { path, name, refusal: { ok: false, code: 'project-changed' } });
  if (createMediaToolSourceSignature(readProject(), eligibility.entryIds) !== sourceSignature) {
    return failure('replace', {
      path,
      name,
      refusal: mediaRefusal({ ok: false, code: 'source-changed' }, 'media:tool.refusal.projectChanged'),
    });
  }

  const outcome = replaceStories({ entryIds: eligibility.entryIds, outputPath: path, logicalName: name });
  if (!outcome?.ok) return failure('replace', { path, name, refusal: outcome });
  return { ok: true, path, name, outcome };
}
