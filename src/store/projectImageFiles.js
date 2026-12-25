// Écriture d'une image PNG neuve dans un dossier de médias du projet, commune aux
// images-titres et aux pictogrammes : jamais d'écrasement (création exclusive),
// collisions numérotées `nom_2.png`, `nom_3.png`… Le module ne dépend d'aucun
// greffon : l'appelant fournit ses fonctions de fichier, ce qui garde les doubles
// de test de chaque appelant.

const DEFAULT_ATTEMPTS = 1000;

// Erreur « le fichier existe déjà ». Le libellé du système est traduit selon la langue de la
// session (« Le fichier existe (os error 17) » sous un Linux en français) : seul le code est
// fiable — 17 (EEXIST, POSIX), 80 et 183 (Windows) ; les libellés anglais restent reconnus.
export function isAlreadyExistsError(error) {
  return /os error (17|80|183)\b|already exists|file exists/i.test(String(error?.message ?? error));
}

export function numberedPngName(filename, index) {
  return index === 1 ? filename : filename.replace(/\.png$/i, `_${index}.png`);
}

/**
 * Pose `bytes` sous le premier nom libre de `directory`. `reuse(path)` (facultatif)
 * décide si un fichier déjà présent à ce nom peut servir tel quel : il est alors rendu
 * sans être réécrit. Rend `{ path, created }`. Un autre échec d'écriture remonte tel quel,
 * sans rien effacer : rien ne prouve que la création a eu lieu, et un fichier préexistant mal
 * reconnu serait perdu. Un PNG à moitié écrit et orphelin est un moindre mal.
 */
export async function claimProjectPng({
  directory, filename, bytes, join, writeFile, reuse = null, attempts = DEFAULT_ATTEMPTS, tooMany,
}) {
  for (let index = 1; index <= attempts; index += 1) {
    const path = await join(directory, numberedPngName(filename, index));
    try {
      await writeFile(path, bytes, { createNew: true });
      return { path, created: true };
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      if (reuse && await reuse(path)) return { path, created: false };
    }
  }
  throw tooMany();
}
