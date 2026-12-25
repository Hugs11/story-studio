import { translateImport as t } from '../i18n/importPresentation.js';
import { presentUserMessage } from '../i18n/userMessage.js';
import { isAudioExtension } from '../utils/mediaFormats.js';

function extension(path) {
  return (String(path).split('.').pop() || '').toLowerCase();
}

function isAudioPath(path) {
  return isAudioExtension(extension(path));
}

function basename(path) {
  const normalized = String(path || '').replace(/\\/g, '/');
  return normalized.slice(normalized.lastIndexOf('/') + 1);
}

// Échec en cours de lot : l'erreur d'origine (`cause`) et les médias déjà copiés (`importedPaths`), que l'appelant
// ajoute à la médiathèque avant de signaler l'échec.
export class MediaLibraryImportError extends Error {
  constructor(cause, importedPaths) {
    super(undefined, { cause });
    this.importedPaths = importedPaths;
  }
}

export async function importFilesToMediaLibrary({
  files,
  maybeCopyToProject,
  copyGeneratedMediaToProject,
  extractAudioEmbeddedImage,
  setImporting,
  getImportDisplayName = (path) => basename(path) || path,
}) {
  const nextPaths = [];
  const total = files.length;
  try {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const displayName = getImportDisplayName(file);
      setImporting({ name: displayName, index: i + 1, total, get phase() { return t('import:media.copy.progress'); } });
      const copiedPath = await maybeCopyToProject(file);
      nextPaths.push(copiedPath);

      if (!extractAudioEmbeddedImage || !isAudioPath(copiedPath)) continue;
      setImporting({ name: displayName, index: i + 1, total, get phase() { return t('import:media.cover.progress'); } });
      const embeddedImage = await extractAudioEmbeddedImage(copiedPath);
      if (embeddedImage) {
        const persistExtractedImage = copyGeneratedMediaToProject ?? maybeCopyToProject;
        nextPaths.push(await persistExtractedImage(embeddedImage));
      }
    }
  } catch (error) {
    throw new MediaLibraryImportError(error, [...nextPaths]);
  }
  return nextPaths;
}

// Échec d'un import vers la médiathèque (« Importer des fichiers », dossier, dépôt) : les médias déjà copiés sont
// ajoutés, puis l'échec est nommé avec sa cause. Rien n'est publié si le projet de départ n'est plus ouvert.
export function reportMediaLibraryImportFailure({ error, request = null, addPathsToMediaLibrary, setImportNotice, title }) {
  if (request && !request.isCurrent()) return;
  if (error?.importedPaths?.length) addPathsToMediaLibrary(error.importedPaths);
  const presented = presentUserMessage(error?.importedPaths ? error.cause : error);
  setImportNotice?.({ kind: 'operation', severity: 'error',
    get title() { return title(); },
    message: presented.message,
    technicalDetail: presented.technicalDetail,
  });
}

// Dépôt de fichiers du système dans la médiathèque, une fois les chemins classés. Un dossier est refusé avec son
// motif ; un dépôt sans aucun média pris en charge est refusé (règle 4) ; un échec en cours de lot suit le même canal
// que « Importer des fichiers ». Rend les chemins ajoutés.
export async function importDropIntoMediaLibrary({
  audio = [], images = [], archives = [], folders = [],
  unsupportedMessage = null,
  captureImport = null,
  maybeCopyToProject,
  copyGeneratedMediaToProject = null,
  extractAudioEmbeddedImage,
  addPathsToMediaLibrary,
  setImporting,
  getImportDisplayName,
  setImportNotice = null,
  onFailure = null,
}) {
  if (folders.length > 0) {
    setImportNotice?.({ kind: 'operation', severity: 'warning',
      get title() { return t('import:folder.import.title'); },
      get message() { return t('import:folder.drop.mediaLibrary'); },
      variant: 'info',
    });
  }
  const relevant = [...audio, ...images, ...archives];
  if (relevant.length === 0) {
    if (folders.length === 0) {
      setImportNotice?.({ kind: 'operation', severity: 'warning',
        get title() { return t('import:media.drop.unsupported.title'); },
        message: unsupportedMessage,
      });
    }
    return [];
  }
  const request = captureImport?.() ?? null;
  const total = relevant.length;
  setImporting({ name: getImportDisplayName(relevant[0]), index: 0, total, get phase() { return t('import:media.preparation.progress'); } });
  try {
    const nextPaths = await importFilesToMediaLibrary({
      files: relevant,
      maybeCopyToProject: (path) => maybeCopyToProject(path, request?.copies),
      copyGeneratedMediaToProject: copyGeneratedMediaToProject ? (path) => copyGeneratedMediaToProject(path, request?.copies) : null,
      extractAudioEmbeddedImage: (path) => extractAudioEmbeddedImage(path, request?.copies),
      setImporting,
      getImportDisplayName,
    });
    if (!request || request.isCurrent()) addPathsToMediaLibrary(nextPaths);
    return nextPaths;
  } catch (error) {
    onFailure?.(error);
    reportMediaLibraryImportFailure({
      error, request, addPathsToMediaLibrary, setImportNotice, title: () => t('import:media.files.failed.title'),
    });
    return error?.importedPaths ?? [];
  } finally {
    request?.release();
    setImporting(null);
  }
}
