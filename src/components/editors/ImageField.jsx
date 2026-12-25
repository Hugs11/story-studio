import { presentTree } from "../../i18n/treePresentation.js";
import { useTranslation } from 'react-i18next';
import { lazy, Suspense, useMemo, useRef, useEffect, useState } from 'react';
import { revealOrNotify } from '../../utils/openOrNotify.js';
import { imageClipboard } from '../../store/fieldClipboard';
import { useMediaTransfer } from '../../store/MediaTransferContext';
import { pickImage } from '../../hooks/useFileDialog';
import { useLocalFile } from '../../hooks/useLocalFile';
import { useProjectContext } from '../../store/ProjectContext';
import { basename, stripWindowsLongPathPrefix } from '../../utils/fileUtils';
import { readImageEditMetadata, readReopenableImageEdit, writeImageEditMetadata } from '../../store/imageEditMetadata';
import { presentStoredError } from '../../i18n/userMessage.js';
// reason: lazy() pour sortir ImageEditorModal (~3 KB gz) + canvas/PNG export
// du chunk partage. Charge uniquement quand l'utilisateur edite une image.
const ImageEditorModal = lazy(() => import('../ImageEditorModal/ImageEditorModal')
  .then((m) => ({ default: m.ImageEditorModal })));
// reason: la bibliothèque, son catalogue et la voie d'affectation ne se chargent
// qu'à l'ouverture de la fenêtre (rien au démarrage).
const PictogramLibrary = lazy(() => import('../Pictograms/PictogramLibrary')
  .then((m) => ({ default: m.PictogramLibrary })));
const loadPictogramAssignment = () => Promise.all([
  import('../../pictograms/pictogramAssignment.js'),
  import('../../pictograms/appPictograms.js'),
  import('../../pictograms/preferences.js'),
]);
import { Tooltip } from '../common/Tooltip';
import { ContextMenu } from '../TreePanel/ContextMenu';
import {
  Copy, Scissors, FolderOpen, ClipboardPaste, Sparkles, ArrowRightLeft, Pencil, Trash2,
  CaseUpper, Image as ImageIcon, PawPrint,
} from '../icons/LucideLocal';
import './ImageField.css';

// Les trois gestes portés par l'aperçu, en **icônes seules** à toutes les
// tailles : un libellé lisible demanderait une largeur que la miniature n'a
// plus, et deux rendus selon la taille donneraient deux ergonomies à tenir.
//
// **Table unique et volontairement isolée.** Changer une icône se fait ici, sur
// une ligne, sans toucher au rendu ni au CSS, et le changement porte partout —
// Libre et graphe, écran, dossier, histoire et menu racine.
const IMAGE_ACTIONS = Object.freeze({
  replace: { Icon: ArrowRightLeft, labelKey: "tree:image.replace.action" },
  edit: { Icon: Pencil, labelKey: "tree:image.edit.action" },
  // Les actions apportées par un consommateur sont retrouvées **par leur clé**,
  // pour que l'icône vive ici comme les autres plutôt que dans six appels.
  'generate-text': { Icon: CaseUpper, labelKey: "tree:image.title.generate" },
  pictogram: { Icon: PawPrint, labelKey: "tree:image.pictogram.action" },
  ai: { Icon: Sparkles, labelKey: "tree:image.ai.generate" },
  clear: { Icon: Trash2, labelKey: "tree:image.clear.action" },
});

function ToolbarButton({ action, onClick, title = null, disabled = false, tone = null, busy = false }) {
  const { t } = useTranslation('tree');
  const { Icon, labelKey } = IMAGE_ACTIONS[action];
  const label = t(labelKey);
  const text = title || label;
  const button = (
    <button
      type="button"
      className={`image-tool${tone ? ` image-tool--${tone}` : ''}${busy ? ' is-busy' : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      // L'infobulle maison ne s'ouvre pas sur une cible éteinte ; celle du
      // système, si. Elle n'est posée que là, pour ne jamais en afficher deux.
      title={disabled ? text : undefined}
    >
      <Icon aria-hidden="true" />
    </button>
  );
  return disabled ? button : <Tooltip text={text}>{button}</Tooltip>;
}

function SdResultThumb({ path, onPick, onRemove }) {
  const { t } = useTranslation('tree');
  const url = useLocalFile(path);
  return (
    <div className="image-sd-thumb-wrap">
      <Tooltip text={t("tree:image.result.use")}>
        <button className="image-sd-thumb" onClick={() => onPick(path)}>
          {url ? <img src={url} alt="" /> : <div className="image-sd-thumb-placeholder" />}
        </button>
      </Tooltip>
      <Tooltip text={t("common:dialog.delete.label")} className="image-sd-thumb-remove-wrap">
        <button
          className="image-sd-thumb-remove"
          onClick={(e) => { e.stopPropagation(); onRemove(); }}
          aria-label={t("common:dialog.delete.label")}
        >×</button>
      </Tooltip>
    </div>
  );
}

export function ImageField({
  label,
  file,
  onPick,
  onClear,
  extraActions = [],
  compact = false,
  align = 'center',
  fieldId = null,
  mediaTarget = null,
  formatHint,
  badge = null,
  // Cible explicite de la bibliothèque de pictogrammes (`{ nodeType, entryId, field, name }`,
  // plus `scope` et `stepId` pour une étape) : sans elle, pas de patte. Le champ doit être
  // modifiable (`onPick`). `{ draft: true, name }` : champ d'un brouillon (voir `onPictogramDraft`).
  pictogramTarget = null,
  // Contexte des suggestions, lu à l'ouverture sur le projet vivant :
  // `(project) => ({ title, neighbours, packLanguage })`. Sans lui, le nom de la cible sert
  // de titre, sans voisins.
  pictogramSuggestion = null,
  // Brouillon d'une fenêtre parente : reçoit `{ path, key }` (`preparePictogramDraft`) au lieu
  // d'une affectation au projet ; la fenêtre parente valide (et alimente les récents).
  onPictogramDraft = null,
}) {
  const { t } = useTranslation('tree');
  const { notifyCutPaste } = useMediaTransfer();
  const {
    pathAudit,
    sdSettings,
    sdJobs,
    workspaceDir,
    onOpenSDGenerate,
    onRemoveSdResult,
    onImportFile,
    pictograms,
  } = useProjectContext();
  const aiEnabled = sdSettings?.aiImageGen && !!onOpenSDGenerate;
  const previewUrl = useLocalFile(file);
  const filename = file ? basename(file) : null;
  const displayPath = file ? stripWindowsLongPathPrefix(file) : null;
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorSource, setEditorSource] = useState(null);
  const [editorInitialTransform, setEditorInitialTransform] = useState(null);
  const [editorInitialFilters, setEditorInitialFilters] = useState(null);
  const [ctxMenu, setCtxMenu] = useState(null);
  // Capture de la cible prise à l'ouverture de la bibliothèque (null : fermée).
  const [pictogramCapture, setPictogramCapture] = useState(null);
  const autoAppliedSdResultsRef = useRef(new Set());
  const editorRequestIdRef = useRef(0);
  const dropCurrent = useRef(null);
  const fileAvailable = !!file && pathAudit[file] !== false;
  const showFilledState = !!file && fileAvailable;
  const isGeneratingForField = useMemo(
    () => !!fieldId && (sdJobs ?? []).some(j => (
      j.fieldId === fieldId
      && (j.status === 'pending' || j.status === 'submitting' || j.status === 'running')
    )),
    [sdJobs, fieldId],
  );

  const sdResults = useMemo(
    () => (sdJobs ?? [])
      .filter(j => j.status === 'done' && j.resultPaths.length > 0 && (fieldId ? j.fieldId === fieldId : !j.fieldId))
      .flatMap(j => j.resultPaths.map(path => ({ path, jobId: j.id }))),
    [sdJobs, fieldId],
  );

  useEffect(() => {
    if (file || !onPick || sdResults.length === 0) return;
    const next = sdResults.find(({ path }) => !autoAppliedSdResultsRef.current.has(path));
    if (!next?.path) return;
    autoAppliedSdResultsRef.current.add(next.path);
    onPick(next.path);
  }, [file, onPick, sdResults]);

  async function handlePick() {
    const picked = await pickImage();
    if (picked) openPicked(picked);
  }

  function openPicked(picked, isCurrent = null) {
    dropCurrent.current = isCurrent;
    editorRequestIdRef.current += 1;
    setEditorSource(picked);
    setEditorInitialTransform(null);
    setEditorInitialFilters(null);
    setEditorOpen(true);
  }

  async function openEditor(path) {
    const requestId = ++editorRequestIdRef.current;
    const metadata = await readReopenableImageEdit(path);
    if (requestId !== editorRequestIdRef.current) return;
    setEditorSource(metadata?.sourcePath || path);
    setEditorInitialTransform(metadata?.transform ?? null);
    setEditorInitialFilters(metadata?.filters ?? null);
    setEditorOpen(true);
  }

  function handleEdit(e) {
    e.stopPropagation();
    if (!fileAvailable) return;
    openEditor(file);
  }

  async function handleEditorConfirm(editedPath, editMetadata = null) {
    const isCurrent = dropCurrent.current;
    dropCurrent.current = null;
    editorRequestIdRef.current += 1;
    setEditorOpen(false);
    setEditorSource(null);
    setEditorInitialTransform(null);
    setEditorInitialFilters(null);
    if (!onPick || (isCurrent && !isCurrent())) return;
    const finalPath = await onImportFile?.(editedPath) ?? editedPath;
    if (editMetadata?.sourcePath) {
      await writeImageEditMetadata(finalPath, editMetadata);
    }
    if (!isCurrent || isCurrent()) onPick(finalPath);
  }

  function handleEditorCancel() {
    dropCurrent.current = null;
    editorRequestIdRef.current += 1;
    setEditorOpen(false);
    setEditorSource(null);
    setEditorInitialTransform(null);
    setEditorInitialFilters(null);
  }

  function handleContextMenu(e) {
    if (!file && !imageClipboard.get()) return;
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ x: e.clientX, y: e.clientY });
  }

  async function pasteClipboardImage() {
    const clip = imageClipboard.getEntry();
    if (!clip?.path || !onPick) return;
    await onPick(clip.path);
    if (clip.mode === 'cut') {
      notifyCutPaste({ path: clip.path, source: clip.source, target: mediaTarget });
    }
    if (clip.mode === 'cut') imageClipboard.clear();
  }

  const pictogramDraft = !!pictogramTarget?.draft;
  const pictogramEnabled = !!pictogramTarget && !!onPick && !!pictograms && (!pictogramDraft || !!onPictogramDraft);

  function openPictogramLibrary() {
    // Nom et image actuelle sont figés avec la cible : la fenêtre montre ce qui sera remplacé.
    const name = pictogramTarget.name ?? '';
    setPictogramCapture({
      capture: pictograms.capture(pictogramTarget, file),
      name,
      suggestion: Object.freeze(pictogramSuggestion ? pictogramSuggestion(pictograms.host.readProject()) : { title: name }),
      file: file || null,
      missing: !!file && !fileAvailable,
    });
  }

  // La validation écrit (ou retrouve) le PNG puis affecte la cible capturée, jamais la sélection.
  async function confirmPictogram(key) {
    const [
      { assignPictogram, preparePictogramDraft, PICTOGRAM_ASSIGNMENT, PICTOGRAM_DRAFT }, { appProjectPictogramFiles }, { recordPictogramUse },
    ] = await loadPictogramAssignment();
    if (pictogramDraft) {
      // Brouillon : le PNG est prêt dans le projet, la fenêtre parente décide (récents compris).
      const prepared = await preparePictogramDraft({
        capture: pictogramCapture.capture, key, host: pictograms.host, files: appProjectPictogramFiles(),
      });
      if (prepared.status === PICTOGRAM_DRAFT.PREPARED) {
        onPictogramDraft({ path: prepared.path, key: prepared.key });
        return { ok: true };
      }
      if (prepared.status === PICTOGRAM_DRAFT.UNCHANGED) return { ok: true };
      if (prepared.status === PICTOGRAM_DRAFT.STALE) return { ok: false, message: t('media:pictograms.error.stale') };
      return {
        ok: false,
        error: prepared.error,
        message: prepared.error?.presentationRef ? presentStoredError(prepared.error.presentationRef) : t('media:pictograms.error.write'),
      };
    }
    // Récents : seulement une affectation effective du champ.
    const result = await assignPictogram({
      capture: pictogramCapture.capture, key, host: pictograms.host, files: appProjectPictogramFiles(), onAssigned: recordPictogramUse,
    });
    if (result.status === PICTOGRAM_ASSIGNMENT.ASSIGNED || result.status === PICTOGRAM_ASSIGNMENT.UNCHANGED) return { ok: true };
    if (result.status === PICTOGRAM_ASSIGNMENT.CONFLICT) return { ok: false, message: t('media:pictograms.error.conflict') };
    if (result.status === PICTOGRAM_ASSIGNMENT.STALE) return { ok: false, message: t('media:pictograms.error.stale') };
    // L'erreur suit le refus : la fenêtre (chargée à la demande) la journalise.
    return {
      ok: false,
      error: result.error,
      message: result.error?.presentationRef ? presentStoredError(result.error.presentationRef) : t('media:pictograms.error.write'),
    };
  }

  const toolCount = 2
    + (pictogramEnabled ? 1 : 0)
    + extraActions.length
    + (aiEnabled ? 1 : 0)
    + (onClear ? 1 : 0);

  const dropRef = useRef(null);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  useEffect(() => {
    const el = dropRef.current;
    if (!el) return;
    async function onMediaDrop(e) {
      const path = e.detail?.path;
      if (!path) return;
      if (e.detail.isCurrent) return openPicked(path, e.detail.isCurrent);
      const requestId = ++editorRequestIdRef.current;
      const metadata = await readImageEditMetadata(path);
      if (requestId !== editorRequestIdRef.current) return;
      if (metadata) {
        onPickRef.current?.(path);
        return;
      }
      setEditorSource(path);
      setEditorInitialTransform(null);
      setEditorInitialFilters(null);
      setEditorOpen(true);
    }
    el.addEventListener('media-drop', onMediaDrop);
    return () => {
      editorRequestIdRef.current += 1;
      el.removeEventListener('media-drop', onMediaDrop);
    };
  }, []);

  return (
    <div
      className={`image-field ${compact ? 'is-compact' : ''} ${align === 'start' ? 'is-align-start' : 'is-align-center'}`}
      onContextMenu={handleContextMenu}
    >
      {label && <div className="media-label">{presentTree(label)}</div>}

      {/* **Le cadre soude l'aperçu et sa barre d'outils.** Un seul contour, un
          filet d'un pixel entre les deux, et la barre prend la hauteur de
          l'image parce qu'elle est son voisine de rangée — aucune hauteur
          n'est recopiée nulle part. */}
      {/* Le nombre de boutons décide à quelle largeur la barre doit se plier :
          quatre gestes tiennent en hauteur là où cinq débordent déjà. Le CSS ne
          peut pas les compter, on le lui dit. */}
      <div className="image-slot" data-tools={toolCount}>
        <div className="image-slot__frame">
          <Tooltip text={displayPath || t("tree:image.file.choose")} wrap={!!displayPath} className="image-drop-wrap">
            <div
              ref={dropRef}
              data-drop-kind="image"
              aria-disabled={!onPick || undefined}
              data-media-field={mediaTarget?.field}
              data-media-entry={mediaTarget?.entryId || mediaTarget?.stageId || 'root'}
              data-media-step={mediaTarget?.stepId ?? pictogramTarget?.stepId}
              data-media-scope={mediaTarget?.kind}
              className={`image-drop ${showFilledState ? 'filled' : file && !fileAvailable ? 'missing' : 'empty'}`}
              onClick={showFilledState ? undefined : handlePick}
            >
              {previewUrl
                ? <img src={previewUrl} alt={filename} className="image-preview" />
                : (
                  <div className="image-placeholder">
                    <span className="image-placeholder-icon"><ImageIcon aria-hidden="true" /></span>
                    <span className="image-placeholder-text image-placeholder-text--strong">
                      {file && !fileAvailable ? t("tree:image.file.missing") : t("tree:image.file.chooseImage")}
                    </span>
                    <span className="image-placeholder-text">
                      {file && !fileAvailable ? t("tree:image.file.inaccessible") : (formatHint === undefined ? t('tree:image.format.hint') : formatHint)}
                    </span>
                  </div>
                )
              }
              {badge && showFilledState ? <span className="image-badge">{badge}</span> : null}
            </div>
          </Tooltip>

          <div className="image-slot__toolbar">
            {/* eslint-disable-next-line i18next/no-literal-string -- identifiant de la table fermée IMAGE_ACTIONS */}
            <ToolbarButton action="replace" onClick={handlePick} />
            {/* Éditer et Supprimer n'ont pas d'objet sur un emplacement vide ou
                sur un fichier perdu : ils s'éteignent au lieu de refuser après
                coup. Remplacer, lui, est justement ce qui répare les deux. */}
            <ToolbarButton action="edit" onClick={handleEdit} disabled={!showFilledState} />
            {extraActions.map((action) => (
              <ToolbarButton
                key={action.key}
                action={action.key}
                title={action.title || action.label}
                onClick={action.onClick}
              />
            ))}
            {pictogramEnabled && (
              <ToolbarButton
                // eslint-disable-next-line i18next/no-literal-string -- identifiant de la table fermée IMAGE_ACTIONS
                action="pictogram"
                onClick={openPictogramLibrary}
              />
            )}
            {aiEnabled && (
              <ToolbarButton
                // eslint-disable-next-line i18next/no-literal-string -- identifiant de la table fermée IMAGE_ACTIONS
                action="ai"
                tone="ai"
                busy={isGeneratingForField}
                disabled={isGeneratingForField}
                title={isGeneratingForField ? t("tree:image.ai.progress") : null}
                onClick={() => onOpenSDGenerate({
                  currentImagePath: fileAvailable ? file : null,
                  currentImageLabel: label || { key: "tree:image.current.fallback" },
                  fieldId,
                })}
              />
            )}
            {onClear && (
              <ToolbarButton
                // eslint-disable-next-line i18next/no-literal-string -- identifiant de la table fermée IMAGE_ACTIONS
                action="clear"
                tone="danger"
                disabled={!file}
                onClick={onClear}
              />
            )}
          </div>
        </div>
      </div>

      {sdResults.length > 0 && (
        <div className="image-sd-results">
          {sdResults.map(({ path, jobId }) => (
            <SdResultThumb
              key={path}
              path={path}
              onPick={onPick}
              onRemove={() => onRemoveSdResult?.(jobId, path)}
            />
          ))}
        </div>
      )}
      {editorOpen && editorSource && (
        <Suspense fallback={null}>
          <ImageEditorModal
            sourcePath={editorSource}
            initialTransform={editorInitialTransform}
            initialFilters={editorInitialFilters}
            workspaceDir={workspaceDir}
            forceExport
            onConfirm={handleEditorConfirm}
            onCancel={handleEditorCancel}
          />
        </Suspense>
      )}
      {pictogramCapture && (
        <Suspense fallback={null}>
          <PictogramLibrary
            targetName={pictogramCapture.name}
            suggestion={pictogramCapture.suggestion}
            currentFile={pictogramCapture.file}
            currentMissing={pictogramCapture.missing}
            onConfirm={confirmPictogram}
            onClose={() => setPictogramCapture(null)}
          />
        </Suspense>
      )}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          actions={[
            ...(file ? [
              { icon: <Copy />, label: t("tree:media.clipboard.copy"), fn: () => imageClipboard.set(file) },
              // eslint-disable-next-line i18next/no-literal-string -- enum du presse-papiers
              { icon: <Scissors />, label: t("tree:media.clipboard.cut"), fn: () => imageClipboard.set(file, { mode: 'cut', source: mediaTarget ?? { clear: onClear } }) },
              { icon: <FolderOpen />, label: t("tree:media.file.reveal"), fn: () => revealOrNotify(file) },
            ] : []),
            ...(imageClipboard.get() && onPick ? [
              {
                icon: <ClipboardPaste />,
                label: imageClipboard.getEntry()?.mode === 'cut' ? t("tree:media.clipboard.move") : t("tree:media.clipboard.paste"),
                fn: pasteClipboardImage,
              },
            ] : []),
          ]}
        />
      )}
    </div>
  );
}
