import { sanitizeImportedName } from '../store/importedNames.js';
import { importedStoryPlayback } from '../store/projectModel/index.js';
import { makeId } from '../store/projectModel/schema.js';

// Une seule publication par vidéo, une fois tous les médias préparés.
export function youtubeChapterPlan({ chapters, audio, images, title, cover, atRoot, toLibrary }) {
  if (toLibrary) return { paths: [...audio, cover].filter(Boolean) };
  const stories = chapters.map(({ title: name }, index) => ({
    type: 'story', name: sanitizeImportedName(name, name, { preserveHyphens: true }), audio: audio[index], itemImage: images[index] ?? null,
    ...importedStoryPlayback(atRoot),
  }));
  return {
    entries: atRoot ? stories : [{ id: makeId(), type: 'menu', name: sanitizeImportedName(title, title), image: cover, children: stories }],
  };
}
