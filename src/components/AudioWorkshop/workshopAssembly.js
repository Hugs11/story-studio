// Chaque son est pose comme avec E, avec sa duree exacte inspectee par le moteur.
import { invoke } from '@tauri-apps/api/core';
import { inspectAudioRecipeSource } from '../../store/audioRecipes.js';
import { fieldPlaceGesture } from './fieldMontage.js';
import { emptyWorkshopRecipe } from './workshopRecipe.js';
import { recipeSourceFor } from './workshopTimeline.js';

export async function assembleWorkshopSelection(items, {
  inspect = inspectAudioRecipeSource,
  signal,
  apply = (recipe, gesture) => invoke('audio_workshop_apply_gesture', { recipe, gesture }),
} = {}) {
  let recipe = emptyWorkshopRecipe();
  for (const [index, item] of items.entries()) {
    signal?.throwIfAborted();
    const { existing, id } = recipeSourceFor(recipe, item.path);
    const source = existing ?? await inspect(id, item.path, 0, { signal });
    ({ recipe } = await apply(recipe, { ...fieldPlaceGesture(source), id: 'block-' + (index + 1) }));
  }
  return recipe;
}
