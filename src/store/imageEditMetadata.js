import { exists, mkdir, readFile, writeFile } from '@tauri-apps/plugin-fs';
import { importPresentationError } from '../i18n/importPresentation.js';
import { basename, dirname, joinPath, pathKey } from '../utils/fileUtils.js';

const IMAGE_EDIT_METADATA_DIR = '.story-studio-image-edits';
const METADATA_SUFFIX = '.edit.json';
const METADATA_VERSION = 1;
// Extension facultative de transform en v1. Les anciens lecteurs ignorent ces degrés.
export function imageRotation(transform) {
  const angle = transform?.rotation;
  return angle === 90 || angle === 180 || angle === 270 ? angle : 0;
}

const IMAGE_EDIT_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']);

export function supportsImageEditMetadata(path) {
  const name = String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  const extension = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return IMAGE_EDIT_EXTENSIONS.has(extension);
}

export function imageEditMetadataPath(imagePath) {
  if (!imagePath || !supportsImageEditMetadata(imagePath)) return null;
  const normalized = String(imagePath);
  const splitIndex = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  if (splitIndex < 0) return `${IMAGE_EDIT_METADATA_DIR}/${normalized}${METADATA_SUFFIX}`;
  const dir = normalized.slice(0, splitIndex);
  const name = normalized.slice(splitIndex + 1);
  return `${dir}/${IMAGE_EDIT_METADATA_DIR}/${name}${METADATA_SUFFIX}`;
}

export function withImageEditSourcePath(metadata, sourcePath) {
  if (!metadata || !sourcePath) return metadata;
  return {
    version: METADATA_VERSION,
    sourcePath,
    transform: metadata.transform ?? null,
    filters: metadata.filters ?? null,
  };
}

export async function readImageEditMetadata(imagePath, { strict = false } = {}) {
  const metadataPath = imageEditMetadataPath(imagePath);
  if (!metadataPath) return null;

  try {
    const bytes = await readFile(metadataPath);
    const text = new TextDecoder().decode(bytes);
    const data = JSON.parse(text);
    if (data?.version !== METADATA_VERSION || typeof data.sourcePath !== 'string' || !data.sourcePath.trim()) {
      if (strict) throw importPresentationError('media:imageEditor.sidecar.invalid', { path: metadataPath }, { code: 'IMAGE_EDIT_SIDECAR_INVALID' });
      return null;
    }
    // Projet consolidé : la photo d'origine est rangée à côté de l'image. Elle s'y
    // retrouve même si le dossier a changé de disque, d'utilisateur ou de système.
    if (data.sourceBeside === true) {
      const beside = joinPath(dirname(imagePath), basename(data.sourcePath));
      if (pathKey(beside) !== pathKey(data.sourcePath) && await exists(beside).catch(() => false)) {
        data.sourcePath = beside;
        data.sourceMoved = true;
      }
    }
    return data;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

// Réglages à rouvrir dans l'éditeur. Sans la photo d'origine (supprimée, clé débranchée),
// l'éditeur repart de l'image terminée : ses réglages y sont déjà appliqués.
export async function readReopenableImageEdit(imagePath) {
  const metadata = await readImageEditMetadata(imagePath);
  return metadata && await exists(metadata.sourcePath).catch(() => false) ? metadata : null;
}

export async function writeImageEditMetadata(imagePath, metadata, { strict = false, portable = false } = {}) {
  const metadataPath = imageEditMetadataPath(imagePath);
  if (!metadataPath || !metadata?.sourcePath) return;

  try {
    const dir = metadataPath.slice(0, Math.max(metadataPath.lastIndexOf('/'), metadataPath.lastIndexOf('\\')));
    if (dir) await mkdir(dir, { recursive: true });
    const payload = withImageEditSourcePath(metadata, metadata.sourcePath);
    // `sourcePath` reste absolu pour les anciennes versions et les commandes natives.
    if (portable && pathKey(dirname(imagePath)) === pathKey(dirname(payload.sourcePath))) {
      payload.sourceBeside = true;
    }
    await writeFile(metadataPath, new TextEncoder().encode(JSON.stringify(payload, null, 2)));
  } catch (error) {
    import('../utils/logger.js')
      .then(({ logger }) => logger.warn('image-editor:metadata-write-failed', error))
      .catch(() => {});
    if (strict) throw error;
  }
}

// Remet à jour le `sourcePath` d'une image dont le dossier consolidé a été déplacé.
// Un dossier en lecture seule garde ses réglages tels quels.
export async function refreshImageEditSource(imagePath) {
  const metadata = await readImageEditMetadata(imagePath);
  if (metadata?.sourceMoved) await writeImageEditMetadata(imagePath, metadata, { portable: true });
}
