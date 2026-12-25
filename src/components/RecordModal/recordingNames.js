// Noms proposés par la fenêtre d'enregistrement ; les noms d'entrées sont des données d'auteur.
import { translateMedia as t } from '../../i18n/mediaPresentation.js';
import { sanitizeImportedName } from '../../store/importedNames.js';

const nameKey = (name) => String(name ?? '').trim().toLocaleLowerCase();
const entryNames = (entries) => (entries ?? []).flatMap((entry) => [nameKey(entry?.name), ...entryNames(entry?.children)]);

/** Partie d'un nom de fichier : caractères interdits retirés, tirets gardés. */
export const recordingFilePart = (name, fallback = '') => sanitizeImportedName(name, fallback, { preserveHyphens: true });

/** « Histoire enregistrée N » : le premier numéro libre dans tout l'arbre. */
export function nextRecordedStoryName(project) {
  const used = new Set(entryNames(project?.rootEntries));
  for (let number = 1; ; number += 1) {
    const name = t('media:record.story.defaultName', { number });
    if (!used.has(nameKey(name))) return name;
  }
}

/** « Le loup, titre » : fichier du son de sélection ou de titre ; vide si l'élément n'a pas de nom. */
export function titleRecordingName(name) {
  const base = recordingFilePart(name);
  return base && t('media:record.file.titleName', { name: base });
}

/**
 * Nom proposé pour le son d'un champ : `elementName` s'il est donné, sinon son repère de niveau (`levelLabel`),
 * sinon le nom que reprend déjà la voix de synthèse. Vide si rien n'est nommé.
 */
export function fieldRecordingName({ elementName, levelLabel, labelRef, fallbackName }) {
  const name = elementName ?? levelLabel?.entry ?? levelLabel?.stage ?? fallbackName;
  if (['tree:story.selection.audio', 'tree:root.titleAudio.label'].includes(labelRef?.key)) return titleRecordingName(name);
  const base = recordingFilePart(name);
  // Sons de fin d'une histoire : `step` présent, vide pour le message unique.
  if (!base || !levelLabel || !('step' in levelLabel)) return base;
  const step = recordingFilePart(levelLabel.step);
  return step ? [base, step].join(', ') : t('media:record.file.endName', { name: base });
}
