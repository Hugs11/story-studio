import { translateHelp } from '../i18n/helpPresentation.js';
import { KEYS, read, write, remove } from './persistentSettings.js';
import { commandKeyIsMeta, commandKeyLabel } from '../utils/platformKeys.js';

// Les portées, rangées par **commande** et non par surface.
//
// Une commande qui existe dans les deux éditeurs — enregistrer, annuler,
// copier la sélection — n'a qu'une définition : reconfigurée une fois, elle
// change partout. Les copies par surface (`treeCopy`, `diagramCopy`) se
// laissaient reconfigurer chacune de leur côté, et le même geste finissait par
// porter deux touches selon l'endroit où l'on cliquait.
//
// `contexts` dit **où** une portée est active. Deux raccourcis ne se
// contredisent que s'ils peuvent être actifs en même temps : Ctrl+X coupe de
// l'audio dans l'éditeur audio et des nœuds dans le graphe sans conflit, mais
// `M` ne peut pas servir à la fois une commande générale et la vue d'ensemble.
//
// L'ordre détermine la priorité de dispatch et l'ordre d'affichage dans la
// modale.
const SHORTCUT_CONTEXTS = Object.freeze({
  LIBRE: 'libre',
  GRAPH: 'graph',
  AUDIO_WORKSHOP: 'audioWorkshop',
  IMAGE_EDITOR: 'imageEditor',
  CATALOGUE: 'catalogue',
});

const BOTH_EDITORS = Object.freeze([SHORTCUT_CONTEXTS.LIBRE, SHORTCUT_CONTEXTS.GRAPH]);

export const SHORTCUT_SCOPES = [
  { id: 'general',     labelKey: "help:scope.general.label",                  contexts: BOTH_EDITORS, descriptionKey: "help:scope.general.description" },
  { id: 'selection',   labelKey: "help:scope.selection.label",                contexts: BOTH_EDITORS, descriptionKey: "help:scope.selection.description" },
  { id: 'libre',       labelKey: "help:scope.libre.label",        contexts: [SHORTCUT_CONTEXTS.LIBRE], descriptionKey: "help:scope.libre.description" },
  { id: 'graph',       labelKey: "help:scope.graph.label",           contexts: [SHORTCUT_CONTEXTS.GRAPH], descriptionKey: "help:scope.graph.description" },
  { id: 'mediaPanel',  labelKey: "help:scope.mediaPanel.label",           contexts: BOTH_EDITORS, descriptionKey: "help:scope.mediaPanel.description" },
  { id: 'audioWorkshop', labelKey: "help:scope.audioWorkshop.label",            contexts: [SHORTCUT_CONTEXTS.AUDIO_WORKSHOP], descriptionKey: "help:scope.audioWorkshop.description" },
  { id: 'imageEditor', labelKey: "help:scope.imageEditor.label",         contexts: [SHORTCUT_CONTEXTS.IMAGE_EDITOR], descriptionKey: "help:scope.imageEditor.description" },
  { id: 'catalogue',   labelKey: "help:scope.catalogue.label", contexts: [SHORTCUT_CONTEXTS.CATALOGUE], descriptionKey: "help:scope.catalogue.description" },
  { id: 'a11y',        labelKey: "help:scope.a11y.label",      contexts: [], descriptionKey: "help:scope.a11y.description" },
];

// Définition d'un raccourci.
// - id : identifiant interne, sert de clé de stockage
// - label : nom affiché dans la modale
// - scope : un des SHORTCUT_SCOPES
// - readOnly : si true, listé dans la modale mais non capturable (a11y, etc.)
// - defaultShortcut : combinaison par défaut
// - aliases : combinaisons équivalentes acceptées en plus du raccourci principal,
//   tant que le raccourci principal est celui par défaut
// - description : sous-titre court (optionnel)
export const SHORTCUT_DEFINITIONS = [
  // ── Général ────────────────────────────────────────────────────────────────
  { id: 'returnToCatalogue', scope: 'general', labelKey: 'catalogue:open.return.label', defaultShortcut: { ctrl: true, alt: true, key: 'c', code: 'KeyC' } },
  { id: 'newProject',       scope: 'general', labelKey: "help:shortcut.newProject.label",                  defaultShortcut: { ctrl: true, key: 'n', code: 'KeyN' } },
  { id: 'openProject',      scope: 'general', labelKey: "help:shortcut.openProject.label",                   defaultShortcut: { ctrl: true, key: 'o', code: 'KeyO' } },
  { id: 'openPack',         scope: 'general', labelKey: "help:shortcut.openPack.label",                     defaultShortcut: { ctrl: true, shift: true, key: 'p', code: 'KeyP' } },
  { id: 'saveProject',      scope: 'general', labelKey: "help:shortcut.saveProject.label",              defaultShortcut: { ctrl: true, key: 's', code: 'KeyS' } },
  { id: 'saveAs',           scope: 'general', labelKey: "help:shortcut.saveAs.label",                    defaultShortcut: { ctrl: true, shift: true, key: 's', code: 'KeyS' } },
  { id: 'tabOptions', scope: 'general', labelKey: "help:shortcut.tabOptions.label", defaultShortcut: { ctrl: true, key: ',', code: 'Comma' }, aliases: [{ ctrl: true, shift: true, key: 'o', code: 'KeyO' }] },
  { id: 'generate',         scope: 'general', labelKey: "help:shortcut.generate.label",                    defaultShortcut: { ctrl: true, key: 'g', code: 'KeyG' } },
  { id: 'treeSearch',       scope: 'general', labelKey: "help:shortcut.treeSearch.label",        defaultShortcut: { ctrl: true, key: 'f', code: 'KeyF' } },
  { id: 'toggleValidation', scope: 'general', labelKey: "help:shortcut.toggleValidation.label",      defaultShortcut: { ctrl: true, shift: true, key: 'e', code: 'KeyE' } },
  { id: 'undo',             scope: 'general', labelKey: "help:shortcut.undo.label",                             defaultShortcut: { ctrl: true, key: 'z', code: 'KeyZ' } },
  { id: 'redo',             scope: 'general', labelKey: "help:shortcut.redo.label",                            defaultShortcut: { ctrl: true, shift: true, key: 'z', code: 'KeyZ' }, aliases: [{ ctrl: true, key: 'y', code: 'KeyY' }] },

  // ── Sélection (arbre, diagramme, graphe) ─────────────────────────────────
  { id: 'selectionCopy',      scope: 'selection', labelKey: "help:shortcut.selectionCopy.label",     defaultShortcut: { ctrl: true, key: 'c', code: 'KeyC' } },
  { id: 'selectionCut',       scope: 'selection', labelKey: "help:shortcut.selectionCut.label",     defaultShortcut: { ctrl: true, key: 'x', code: 'KeyX' } },
  { id: 'selectionPaste',     scope: 'selection', labelKey: "help:shortcut.selectionPaste.label",                  defaultShortcut: { ctrl: true, key: 'v', code: 'KeyV' } },
  { id: 'selectionDuplicate', scope: 'selection', labelKey: "help:shortcut.selectionDuplicate.label",  defaultShortcut: { ctrl: true, key: 'd', code: 'KeyD' } },
  { id: 'selectionDelete',    scope: 'selection', labelKey: "help:shortcut.selectionDelete.label",  defaultShortcut: { key: 'Delete', code: 'Delete' }, aliases: [{ key: 'Backspace', code: 'Backspace' }] },
  { id: 'selectionRename',    scope: 'selection', labelKey: "help:shortcut.selectionRename.label",                defaultShortcut: { key: 'F2', code: 'F2' } },

  // ── Éditeur par menus ─────────────────────────────────────────────────────
  { id: 'importStories',    scope: 'libre', labelKey: "help:shortcut.importStories.label",              defaultShortcut: { ctrl: true, key: 'i', code: 'KeyI' } },
  { id: 'addFolder',        scope: 'libre', labelKey: "help:shortcut.addFolder.label",                  defaultShortcut: { ctrl: true, shift: true, key: 'n', code: 'KeyN' } },
  { id: 'toggleTree',       scope: 'libre', labelKey: "help:shortcut.toggleTree.label",           defaultShortcut: { ctrl: true, key: '1', code: 'Digit1' }, aliases: [{ ctrl: true, key: '1', code: 'Numpad1' }] },
  { id: 'toggleSettings',   scope: 'libre', labelKey: "help:shortcut.toggleSettings.label",       defaultShortcut: { ctrl: true, key: '2', code: 'Digit2' }, aliases: [{ ctrl: true, key: '2', code: 'Numpad2' }] },
  { id: 'toggleDiagram',    scope: 'libre', labelKey: "help:shortcut.toggleDiagram.label",       defaultShortcut: { ctrl: true, key: '3', code: 'Digit3' }, aliases: [{ ctrl: true, key: '3', code: 'Numpad3' }] },

  // ── Éditeur graphe ────────────────────────────────────────────────────────
  // `+` demande Maj sur un clavier AZERTY, pas sur un QWERTY où la touche porte
  // `=` : les variantes couvrent les deux, et le pavé numérique.
  {
    id: 'graphZoomIn', scope: 'graph', labelKey: "help:shortcut.graphZoomIn.label",
    defaultShortcut: { key: '+', code: 'NumpadAdd' },
    aliases: [{ shift: true, key: '+', code: 'Equal' }, { key: '=', code: 'Equal' }],
  },
  {
    id: 'graphZoomOut', scope: 'graph', labelKey: "help:shortcut.graphZoomOut.label",
    defaultShortcut: { key: '-', code: 'NumpadSubtract' },
    aliases: [{ key: '-', code: 'Minus' }],
  },
  { id: 'graphFit',            scope: 'graph', labelKey: "help:shortcut.graphFit.label",     defaultShortcut: { key: '0', code: 'Digit0' }, aliases: [{ key: '0', code: 'Numpad0' }] },
  { id: 'graphVisitBack',      scope: 'graph', labelKey: "help:shortcut.graphVisitBack.label",     defaultShortcut: { alt: true, key: 'ArrowLeft', code: 'ArrowLeft' } },
  { id: 'graphVisitForward',   scope: 'graph', labelKey: "help:shortcut.graphVisitForward.label",       defaultShortcut: { alt: true, key: 'ArrowRight', code: 'ArrowRight' } },
  { id: 'graphCreateStage',    scope: 'graph', labelKey: "help:shortcut.graphCreateStage.label",   defaultShortcut: { key: 'e', code: 'KeyE' } },
  { id: 'graphCreateAction',   scope: 'graph', labelKey: "help:shortcut.graphCreateAction.label", defaultShortcut: { key: 'a', code: 'KeyA' } },
  { id: 'graphToggleOverview', scope: 'graph', labelKey: "help:shortcut.graphToggleOverview.label", defaultShortcut: { key: 'm', code: 'KeyM' } },
  { id: 'graphArrange',        scope: 'graph', labelKey: "help:shortcut.graphArrange.label",          defaultShortcut: { ctrl: true, shift: true, key: 'r', code: 'KeyR' } },
  // Geste de la surface, tenu par le moteur du graphe : listé pour être connu,
  // jamais capturé ni comparé aux autres commandes.
  {
    id: 'graphBoxSelect', scope: 'graph', labelKey: "help:shortcut.graphBoxSelect.label",
    defaultShortcut: { shift: true, key: 'Drag', code: 'Drag' },
    readOnly: true,
    readOnlyReasonKey: "help:shortcut.graphBoxSelect.readOnlyReason",
  },

  // ── Panneau Médias ────────────────────────────────────────────────────────
  { id: 'mediaSearch', scope: 'mediaPanel', labelKey: "help:shortcut.mediaSearch.label", defaultShortcut: { ctrl: true, shift: true, key: 'f', code: 'KeyF' } },

  // ── Éditeur audio ─────────────────────────────────────────────────────────
  { id: 'audioPlayPause',     scope: 'audioWorkshop', labelKey: "help:shortcut.audioPlayPause.label",                 defaultShortcut: { key: ' ', code: 'Space' } },
  { id: 'audioShuttleBack',   scope: 'audioWorkshop', labelKey: "help:shortcut.audioShuttleBack.label",   defaultShortcut: { key: 'j', code: 'KeyJ' } },
  { id: 'audioShuttleStop',   scope: 'audioWorkshop', labelKey: "help:shortcut.audioShuttleStop.label",             defaultShortcut: { key: 'k', code: 'KeyK' } },
  { id: 'audioShuttleFwd',    scope: 'audioWorkshop', labelKey: "help:shortcut.audioShuttleFwd.label",     defaultShortcut: { key: 'l', code: 'KeyL' } },
  { id: 'audioNudgeBack',     scope: 'audioWorkshop', labelKey: "help:shortcut.audioNudgeBack.label", defaultShortcut: { key: 'ArrowLeft', code: 'ArrowLeft' } },
  { id: 'audioNudgeFwd',      scope: 'audioWorkshop', labelKey: "help:shortcut.audioNudgeFwd.label", defaultShortcut: { key: 'ArrowRight', code: 'ArrowRight' } },
  { id: 'audioGoStart',       scope: 'audioWorkshop', labelKey: "help:shortcut.audioGoStart.label",                  defaultShortcut: { key: 'Home', code: 'Home' } },
  { id: 'audioGoEnd',         scope: 'audioWorkshop', labelKey: "help:shortcut.audioGoEnd.label",                  defaultShortcut: { key: 'End', code: 'End' } },
  { id: 'audioMarkIn',        scope: 'audioWorkshop', labelKey: "help:shortcut.audioMarkIn.label",      defaultShortcut: { key: 'i', code: 'KeyI' } },
  { id: 'audioMarkOut',       scope: 'audioWorkshop', labelKey: "help:shortcut.audioMarkOut.label",      defaultShortcut: { key: 'o', code: 'KeyO' } },
  { id: 'audioClearIn',       scope: 'audioWorkshop', labelKey: "help:shortcut.audioClearIn.label",      defaultShortcut: { ctrl: true, key: 'i', code: 'KeyI' } },
  { id: 'audioClearOut',      scope: 'audioWorkshop', labelKey: "help:shortcut.audioClearOut.label",      defaultShortcut: { ctrl: true, key: 'o', code: 'KeyO' } },
  { id: 'audioPreviewIn',     scope: 'audioWorkshop', labelKey: "help:shortcut.audioPreviewIn.label",        defaultShortcut: { shift: true, key: 'i', code: 'KeyI' } },
  { id: 'audioPreviewOut',    scope: 'audioWorkshop', labelKey: "help:shortcut.audioPreviewOut.label",        defaultShortcut: { shift: true, key: 'o', code: 'KeyO' } },
  { id: 'audioUndo',          scope: 'audioWorkshop', labelKey: "help:shortcut.audioUndo.label",          defaultShortcut: { ctrl: true, key: 'z', code: 'KeyZ' } },
  { id: 'audioRedo', scope: 'audioWorkshop', labelKey: "help:shortcut.audioRedo.label", defaultShortcut: { ctrl: true, key: 'y', code: 'KeyY' }, aliases: [{ ctrl: true, shift: true, key: 'z', code: 'KeyZ' }] },
  { id: 'audioPlaceEnd', scope: 'audioWorkshop', labelKey: "help:shortcut.audioPlaceEnd.label", defaultShortcut: { key: 'e', code: 'KeyE' } },
  { id: 'audioPlaceInsert', scope: 'audioWorkshop', labelKey: "help:shortcut.audioPlaceInsert.label", defaultShortcut: { key: 'w', code: 'KeyW' } },
  { id: 'audioPlaceOverwrite', scope: 'audioWorkshop', labelKey: "help:shortcut.audioPlaceOverwrite.label", defaultShortcut: { key: 'd', code: 'KeyD' } },
  { id: 'audioSplit', scope: 'audioWorkshop', labelKey: "help:shortcut.audioSplit.label", defaultShortcut: { key: 's', code: 'KeyS' } },
  { id: 'audioDeleteBlock', scope: 'audioWorkshop', labelKey: "help:shortcut.audioDeleteBlock.label", defaultShortcut: { key: 'Delete', code: 'Delete' }, aliases: [{ key: 'Backspace', code: 'Backspace' }] },
  { id: 'audioCopyBlock', scope: 'audioWorkshop', labelKey: "help:shortcut.audioCopyBlock.label", defaultShortcut: { ctrl: true, key: 'c', code: 'KeyC' } },
  { id: 'audioCutSelection', scope: 'audioWorkshop', labelKey: "help:shortcut.audioCutSelection.label", defaultShortcut: { ctrl: true, key: 'x', code: 'KeyX' } },
  { id: 'audioPasteBlock', scope: 'audioWorkshop', labelKey: "help:shortcut.audioPasteBlock.label", defaultShortcut: { ctrl: true, key: 'v', code: 'KeyV' } },
  { id: 'audioMarker', scope: 'audioWorkshop', labelKey: "help:shortcut.audioMarker.label", defaultShortcut: { key: 'm', code: 'KeyM' } },
  { id: 'audioMarkerPrev', scope: 'audioWorkshop', labelKey: "help:shortcut.audioMarkerPrev.label", defaultShortcut: { alt: true, key: 'ArrowLeft', code: 'ArrowLeft' } },
  { id: 'audioMarkerNext', scope: 'audioWorkshop', labelKey: "help:shortcut.audioMarkerNext.label", defaultShortcut: { alt: true, key: 'ArrowRight', code: 'ArrowRight' } },
  { id: 'audioZoomRange', scope: 'audioWorkshop', labelKey: "help:shortcut.audioZoomRange.label", defaultShortcut: { key: 'z', code: 'KeyZ' } },
  { id: 'audioNudgeBackFar', scope: 'audioWorkshop', labelKey: "help:shortcut.audioNudgeBackFar.label", defaultShortcut: { shift: true, key: 'ArrowLeft', code: 'ArrowLeft' } },
  { id: 'audioNudgeFwdFar', scope: 'audioWorkshop', labelKey: "help:shortcut.audioNudgeFwdFar.label", defaultShortcut: { shift: true, key: 'ArrowRight', code: 'ArrowRight' } },
  { id: 'audioZoomIn',        scope: 'audioWorkshop', labelKey: "help:shortcut.audioZoomIn.label",         defaultShortcut: { ctrl: true, key: '+', code: 'Equal' }, aliases: [{ ctrl: true, key: '=', code: 'Equal' }, { ctrl: true, key: '+', code: 'NumpadAdd' }] },
  { id: 'audioZoomOut',       scope: 'audioWorkshop', labelKey: "help:shortcut.audioZoomOut.label",       defaultShortcut: { ctrl: true, key: '-', code: 'Minus' }, aliases: [{ ctrl: true, key: '-', code: 'NumpadSubtract' }] },
  { id: 'audioClose',         scope: 'audioWorkshop', labelKey: "help:shortcut.audioClose.label",          defaultShortcut: { key: 'Escape', code: 'Escape' }, readOnly: true, readOnlyReasonKey: "help:shortcut.audioClose.readOnlyReason" },

  // ── Éditeur d'image ───────────────────────────────────────────────────────
  { id: 'imageClose', scope: 'imageEditor', labelKey: "help:shortcut.imageClose.label", defaultShortcut: { key: 'Escape', code: 'Escape' }, readOnly: true, readOnlyReasonKey: "help:shortcut.imageClose.readOnlyReason" },

  // ── Catalogue des packs ───────────────────────────────────────────────────
  { id: 'catalogueUndo', scope: 'catalogue', labelKey: 'catalogue:data.undo.title', defaultShortcut: { ctrl: true, key: 'z', code: 'KeyZ' } },
  { id: 'catalogueSearch',         scope: 'catalogue', labelKey: "help:shortcut.catalogueSearch.label",         defaultShortcut: { ctrl: true, key: 'f', code: 'KeyF' }, aliases: [{ ctrl: true, key: 'k', code: 'KeyK' }] },
  { id: 'catalogueSelectAll',      scope: 'catalogue', labelKey: "help:shortcut.catalogueSelectAll.label",      defaultShortcut: { ctrl: true, key: 'a', code: 'KeyA' } },
  { id: 'catalogueClearSelection', scope: 'catalogue', labelKey: "help:shortcut.catalogueClearSelection.label", defaultShortcut: { key: 'Escape', code: 'Escape' } },

  // ── Navigation standard (a11y, lecture seule) ─────────────────────────────
  { id: 'a11yNextItem',     scope: 'a11y', labelKey: "help:shortcut.a11yNextItem.label",    defaultShortcut: { key: 'ArrowDown', code: 'ArrowDown' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yNextItem.readOnlyReason" },
  { id: 'a11yPrevItem',     scope: 'a11y', labelKey: "help:shortcut.a11yPrevItem.label",  defaultShortcut: { key: 'ArrowUp', code: 'ArrowUp' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yPrevItem.readOnlyReason" },
  { id: 'a11yFirstItem',    scope: 'a11y', labelKey: "help:shortcut.a11yFirstItem.label",                  defaultShortcut: { key: 'Home', code: 'Home' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yFirstItem.readOnlyReason" },
  { id: 'a11yLastItem',     scope: 'a11y', labelKey: "help:shortcut.a11yLastItem.label",                  defaultShortcut: { key: 'End', code: 'End' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yLastItem.readOnlyReason" },
  { id: 'a11yActivate',     scope: 'a11y', labelKey: "help:shortcut.a11yActivate.label",         defaultShortcut: { key: 'Enter', code: 'Enter' }, aliases: [{ key: ' ', code: 'Space' }], readOnly: true, readOnlyReasonKey: "help:shortcut.a11yActivate.readOnlyReason" },
  { id: 'a11yClose',        scope: 'a11y', labelKey: "help:shortcut.a11yClose.label",        defaultShortcut: { key: 'Escape', code: 'Escape' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yClose.readOnlyReason" },
  { id: 'a11yMultiSelect',  scope: 'a11y', labelKey: "help:shortcut.a11yMultiSelect.label",    defaultShortcut: { shift: true, key: 'ArrowDown', code: 'ArrowDown' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yMultiSelect.readOnlyReason" },
  { id: 'a11yToggleSelect', scope: 'a11y', labelKey: "help:shortcut.a11yToggleSelect.label",  defaultShortcut: { ctrl: true, key: 'Click', code: 'Click' }, readOnly: true, readOnlyReasonKey: "help:shortcut.a11yToggleSelect.readOnlyReason" },
];

const EDITABLE_DEFINITIONS = SHORTCUT_DEFINITIONS.filter((d) => !d.readOnly);

export const DEFAULT_SHORTCUTS = Object.fromEntries(
  EDITABLE_DEFINITIONS.map((definition) => [definition.id, normalizeShortcut(definition.defaultShortcut)]),
);

export const DEFAULT_SHORTCUT_LABELS = getShortcutLabelMap(DEFAULT_SHORTCUTS);

function normalizeKey(key) {
  return String(key || '').toLowerCase();
}

function normalizeShortcut(shortcut) {
  return {
    ctrl: !!shortcut?.ctrl,
    shift: !!shortcut?.shift,
    alt: !!shortcut?.alt,
    meta: !!shortcut?.meta,
    code: shortcut?.code || '',
    key: normalizeKey(shortcut?.key),
  };
}

function normalizeStoredShortcut(shortcut) {
  if (!shortcut || typeof shortcut !== 'object' || Array.isArray(shortcut)) return null;
  const normalized = normalizeShortcut(shortcut);
  return normalized.code || normalized.key ? normalized : null;
}

// Le libellé d'une touche. Une lettre et un symbole s'affichent **tels qu'ils
// sont tapés** — sur un AZERTY, la touche de code `KeyQ` porte `A` —, un
// chiffre et une touche nommée par leur position.
function keyLabelFromCode(code, key) {
  if (/^[a-z]$/.test(key ?? '')) return key.toUpperCase();
  if (code?.startsWith('Digit')) return code.slice(5);
  if (code?.startsWith('Numpad')) return code.slice(6).replace(/^([a-z])/, (m) => m.toUpperCase())
    .replace(/^Add$/, '+').replace(/^Subtract$/, '-');
  if (typeof key === 'string' && key.length === 1 && key !== ' ') return key;
  if (code?.startsWith('Key')) return code.slice(3).toUpperCase();
  if (code?.startsWith('Digit')) return code.slice(5);
  if (code?.startsWith('Numpad')) return code.slice(6).replace(/^([a-z])/, (m) => m.toUpperCase());
  if (code === 'Comma') return ',';
  if (code === 'Period') return '.';
  if (code === 'Semicolon') return ';';
  if (code === 'Slash') return '/';
  if (code === 'Backslash') return '\\';
  if (code === 'Quote') return "'";
  if (code === 'BracketLeft') return '[';
  if (code === 'BracketRight') return ']';
  if (code === 'Minus') return '-';
  if (code === 'Equal') return '=';
  if (code === 'NumpadAdd') return '+';
  if (code === 'NumpadSubtract') return '-';
  if (code === 'Enter') return translateHelp("help:keyboard.key.enter");
  if (code === 'Space') return translateHelp("help:keyboard.key.space");
  if (code === 'Escape') return translateHelp("help:keyboard.key.escape");
  if (code === 'ArrowLeft') return '←';
  if (code === 'ArrowRight') return '→';
  if (code === 'ArrowUp') return '↑';
  if (code === 'ArrowDown') return '↓';
  if (code === 'Home') return 'Home';
  if (code === 'End') return 'End';
  if (code === 'PageUp') return 'Page↑';
  if (code === 'PageDown') return 'Page↓';
  if (code === 'Tab') return 'Tab';
  if (code === 'Delete') return translateHelp("help:keyboard.key.delete");
  if (code === 'Backspace') return '⌫';
  if (code === 'Click') return translateHelp("help:keyboard.key.click");
  if (code === 'Drag') return translateHelp("help:keyboard.key.drag");
  if (code && code.startsWith('F') && /^F\d+$/.test(code)) return code;
  if (key) return key.length === 1 ? key.toUpperCase() : key;
  return code || '';
}

export function formatShortcut(shortcut) {
  if (!shortcut) return '';
  const normalized = normalizeShortcut(shortcut);
  const parts = [];
  if (normalized.ctrl) parts.push(commandKeyLabel());
  if (normalized.shift) parts.push(translateHelp("help:keyboard.key.shift"));
  if (normalized.alt) parts.push('Alt');
  if (normalized.meta) parts.push('Meta');
  parts.push(keyLabelFromCode(normalized.code, normalized.key));
  return parts.filter(Boolean).join('+');
}

// Un texte suivi de son raccourci, pour une infobulle : « Agrandir (+) ».
export function withShortcut(text, shortcutLabel) {
  return shortcutLabel ? translateHelp('help:keyboard.tooltip.withShortcut', { text, shortcut: shortcutLabel }) : text;
}

export function getShortcutLabelMap(shortcuts) {
  return Object.defineProperties({}, Object.fromEntries(
    SHORTCUT_DEFINITIONS.map((definition) => [
      definition.id,
      { enumerable: true, get: () => formatShortcut(shortcuts?.[definition.id] ?? definition.defaultShortcut) },
    ]),
  ));
}

export function loadKeyboardShortcuts() {
  const parsed = read(KEYS.KEYBOARD_SHORTCUTS, { parse: JSON.parse });
  if (!parsed) return DEFAULT_SHORTCUTS;
  const panels = migratePanelToggleShortcuts(parsed);
  const selection = migrateSelectionShortcuts(panels.shortcuts);
  const preferences = migratePreferencesShortcuts(selection.shortcuts);
  const migrated = preferences.shortcuts;
  if (panels.changed || selection.changed || preferences.changed) saveKeyboardShortcuts(migrated);
  return Object.fromEntries(
    EDITABLE_DEFINITIONS.map((definition) => [
      definition.id,
      normalizeStoredShortcut(migrated?.[definition.id])
        ?? normalizeShortcut(definition.defaultShortcut),
    ]),
  );
}

// Vague 2 : le modèle « onglets » (tabEdit/tabDiagram + tabOptions sur Ctrl+3)
// devient les 3 bascules de panneaux (toggleTree/toggleSettings/toggleDiagram sur
// Ctrl+1/2/3) et tabOptions déménage sur Ctrl+Maj+O. Migre le blob persisté pour
// éviter des ids morts et un conflit Ctrl+3 invisible entre tabOptions et toggleDiagram.
//
// Correspondance sémantique des vraies personnalisations : tabEdit devient
// toggleSettings (surface la plus proche de l'ancien espace d'édition) et
// tabDiagram devient toggleDiagram. Une nouvelle clé valide gagne toujours ;
// une valeur legacy qui était un ancien défaut laisse les nouveaux Ctrl+1/2/3.
function migratePanelToggleShortcuts(shortcuts) {
  const isShortcutRecord = !!shortcuts && typeof shortcuts === 'object' && !Array.isArray(shortcuts);
  const next = isShortcutRecord ? { ...shortcuts } : {};
  let changed = !isShortcutRecord;
  const legacyValues = {
    tabEdit: normalizeStoredShortcut(next.tabEdit),
    tabDiagram: normalizeStoredShortcut(next.tabDiagram),
  };

  // 1. tabOptions déménage vers Ctrl+Maj+O UNIQUEMENT si sa valeur stockée est un
  //    ancien défaut connu (Ctrl+3 ou Ctrl+4 legacy avant la migration
  //    simulateur). Une vraie personnalisation utilisateur est conservée.
  const legacyOptionsDefaults = [
    { ctrl: true, key: '3', code: 'Digit3' },
    { ctrl: true, key: '4', code: 'Digit4' },
  ];
  if ('tabOptions' in next) {
    const storedOptions = normalizeStoredShortcut(next.tabOptions);
    if (!storedOptions
      || legacyOptionsDefaults.some((legacy) => shortcutEquals(storedOptions, legacy))) {
      next.tabOptions = normalizeShortcut({ ctrl: true, shift: true, key: 'o', code: 'KeyO' });
      changed = true;
    }
  }

  // 2. toggleTree n'a pas d'équivalent legacy. Les alias Numpad restent gérés
  //    par findShortcutAction tant que la combinaison est le défaut.
  if (!normalizeStoredShortcut(next.toggleTree)) {
    next.toggleTree = normalizeShortcut(
      SHORTCUT_DEFINITIONS.find((definition) => definition.id === 'toggleTree').defaultShortcut,
    );
    changed = true;
  }

  // 3. Capture effectuée, les ids legacy peuvent maintenant être supprimés.
  for (const legacyId of ['tabEdit', 'tabDiagram']) {
    if (legacyId in next) {
      delete next[legacyId];
      changed = true;
    }
  }

  const mappings = [
    {
      legacyId: 'tabEdit',
      targetId: 'toggleSettings',
      legacyDefaults: [{ ctrl: true, key: '1', code: 'Digit1' }],
    },
    {
      legacyId: 'tabDiagram',
      targetId: 'toggleDiagram',
      legacyDefaults: [
        { ctrl: true, key: '2', code: 'Digit2' },
        { ctrl: true, key: '3', code: 'Digit3' },
      ],
    },
  ];
  for (const { legacyId, targetId, legacyDefaults } of mappings) {
    // Une nouvelle clé valide, même personnalisée, est la source de vérité.
    if (normalizeStoredShortcut(next[targetId])) continue;
    const definition = SHORTCUT_DEFINITIONS.find((item) => item.id === targetId);
    const fallback = normalizeShortcut(definition.defaultShortcut);
    const legacy = legacyValues[legacyId];
    const isLegacyCustomization = !!legacy
      && !legacyDefaults.some((oldDefault) => shortcutEquals(legacy, oldDefault));
    // Ne pas introduire une collision silencieuse : la personnalisation legacy
    // n'est copiée que si aucune autre action générale effective ne l'utilise.
    next[targetId] = isLegacyCustomization
      && !hasActiveShortcutConflict(next, targetId, legacy)
      ? legacy
      : fallback;
    changed = true;
  }

  return { shortcuts: next, changed };
}

// Vague 3 : copier, couper, coller et supprimer n'ont plus qu'une définition,
// partagée par l'arbre, le diagramme et le graphe. Une personnalisation de
// l'ancienne commande d'arbre ou de diagramme devient celle de la commande
// commune ; si les deux avaient été personnalisées différemment, celle de
// l'arbre gagne, parce que c'est la surface historique du Libre. Une valeur
// déjà posée sur la commande commune reste la source de vérité.
const SELECTION_MIGRATIONS = Object.freeze([
  { targetId: 'selectionCopy', legacyIds: ['treeCopy', 'diagramCopy'] },
  { targetId: 'selectionCut', legacyIds: ['treeCut', 'diagramCut'] },
  { targetId: 'selectionPaste', legacyIds: ['treePaste', 'diagramPaste'] },
  { targetId: 'selectionDelete', legacyIds: ['treeDelete', 'diagramDelete'] },
]);

function migrateSelectionShortcuts(shortcuts) {
  const next = { ...shortcuts };
  let changed = false;
  for (const { targetId, legacyIds } of SELECTION_MIGRATIONS) {
    const definition = SHORTCUT_DEFINITIONS.find((item) => item.id === targetId);
    const customized = legacyIds
      .map((legacyId) => normalizeStoredShortcut(next[legacyId]))
      .find((legacy) => legacy && !shortcutEquals(legacy, definition.defaultShortcut));
    if (!normalizeStoredShortcut(next[targetId]) && customized
      && !hasActiveShortcutConflict(next, targetId, customized)) {
      next[targetId] = customized;
      changed = true;
    }
    for (const legacyId of legacyIds) {
      if (legacyId in next) {
        delete next[legacyId];
        changed = true;
      }
    }
  }
  return { shortcuts: next, changed };
}

// Le popover Options a disparu. Préserver les préférences personnalisées,
// migrer les anciens défauts et retirer la commande qui n'existe plus.
function migratePreferencesShortcuts(shortcuts) {
  const next = { ...shortcuts };
  let changed = false;
  if ('storySettings' in next) {
    delete next.storySettings;
    changed = true;
  }
  const previousDefault = { ctrl: true, shift: true, key: 'o', code: 'KeyO' };
  if (shortcutEquals(next.tabOptions, previousDefault)) {
    const target = SHORTCUT_DEFINITIONS.find((definition) => definition.id === 'tabOptions');
    if (!hasActiveShortcutConflict(next, target.id, target.defaultShortcut)) {
      next.tabOptions = normalizeShortcut(target.defaultShortcut);
      changed = true;
    }
  }
  return { shortcuts: next, changed };
}

// Les contextes où une portée est active.
function scopeContexts(scopeId) {
  return SHORTCUT_SCOPES.find((scope) => scope.id === scopeId)?.contexts ?? [];
}

// Deux portées peuvent-elles être actives au même moment ? C'est la seule
// question qui fasse d'une même touche un conflit.
export function scopesOverlap(leftScope, rightScope) {
  if (leftScope === rightScope) return true;
  const right = scopeContexts(rightScope);
  return scopeContexts(leftScope).some((context) => right.includes(context));
}

function effectiveShortcut(shortcuts, definition) {
  return normalizeStoredShortcut(shortcuts?.[definition.id])
    ?? normalizeShortcut(definition.defaultShortcut);
}

// Une commande active en même temps que `actionId` répond-elle déjà à cette
// touche, par son raccourci ou par l'une de ses variantes ?
function hasActiveShortcutConflict(shortcuts, actionId, shortcut, definitions = EDITABLE_DEFINITIONS) {
  const target = SHORTCUT_DEFINITIONS.find((definition) => definition.id === actionId);
  if (!target) return false;
  return definitions.some((definition) => {
    if (definition.id === actionId || !scopesOverlap(definition.scope, target.scope)) return false;
    const effective = effectiveShortcut(shortcuts, definition);
    if (shortcutEquals(effective, shortcut)) return true;
    return shortcutEquals(effective, definition.defaultShortcut)
      && (definition.aliases ?? []).some((alias) => shortcutEquals(alias, shortcut));
  });
}

export function saveKeyboardShortcuts(shortcuts) {
  write(KEYS.KEYBOARD_SHORTCUTS, shortcuts, { serialize: JSON.stringify });
}

export function resetKeyboardShortcuts() {
  remove(KEYS.KEYBOARD_SHORTCUTS);
  return DEFAULT_SHORTCUTS;
}

export function resetKeyboardShortcutsForScope(shortcuts, scope) {
  const next = { ...shortcuts };
  for (const definition of EDITABLE_DEFINITIONS) {
    if (definition.scope === scope) {
      next[definition.id] = normalizeShortcut(definition.defaultShortcut);
    }
  }
  return next;
}

// Capture une combinaison de touches depuis un évènement clavier.
// Refuse les events de touches "modifier-only" (Ctrl seul, Shift seul, etc.).
// N'exige PAS de modifier — Espace, J, Escape, etc. sont des raccourcis valides.
export function shortcutFromEvent(event) {
  if (['Control', 'Shift', 'Alt', 'Meta', 'Dead', 'Unidentified'].includes(event.key)) return null;
  if (!event.code && !event.key) return null;
  // Sous macOS, Cmd **est** la touche de commande : capturée, elle devient la
  // même commande que Ctrl ailleurs, et le raccourci se partage entre machines.
  const commandIsMeta = commandKeyIsMeta();
  return normalizeShortcut({
    ctrl: event.ctrlKey || (commandIsMeta && event.metaKey),
    shift: event.shiftKey,
    alt: event.altKey,
    meta: commandIsMeta ? false : event.metaKey,
    code: event.code,
    key: event.key,
  });
}

const LATIN_LETTER = /^[a-z]$/;

// Chaque raccourci a une touche de référence, par caractère ou par position.
function shortcutUsesCode({ key, code }) {
  return !!code && !LATIN_LETTER.test(key)
    && (/^(Digit|Numpad)/.test(code) || key.length !== 1);
}

function shortcutEquals(left, right) {
  const a = normalizeShortcut(left);
  const b = normalizeShortcut(right);
  const usesCode = shortcutUsesCode(a);
  return a.ctrl === b.ctrl
    && a.shift === b.shift
    && a.alt === b.alt
    && a.meta === b.meta
    && usesCode === shortcutUsesCode(b)
    && (usesCode ? a.code === b.code : a.key === b.key);
}

// Conflits entre commandes **actives en même temps** : Ctrl+X peut couper des
// nœuds dans le graphe et de l'audio dans l'éditeur audio, mais pas servir
// deux commandes du graphe, ni une commande générale et une commande du graphe.
export function findShortcutConflict(shortcuts, actionId, shortcut) {
  return EDITABLE_DEFINITIONS.find((definition) => (
    hasActiveShortcutConflict(shortcuts, actionId, shortcut, [definition])
  )) || null;
}

// Une frappe répond-elle à ce raccourci ?
//
// La touche se compare selon sa nature, et c'est ce qui rend les raccourcis
// justes sur un AZERTY comme sur un QWERTY :
//
// - une **lettre** se compare au caractère tapé. Comparée à sa position, la
//   touche `Q` d'un AZERTY — code `KeyA` — déclenchait le raccourci de `A`, et
//   `Ctrl+W` celui de `Ctrl+Z`. La position ne sert que lorsque le caractère
//   n'est pas une lettre latine : un clavier cyrillique garde ainsi `Ctrl+Z`
//   sur la touche où il l'attend ;
// - un **chiffre** et une **touche nommée** (flèches, Suppr, F2…) se comparent
//   à leur position : sur un AZERTY, la touche `1` tape `&` ;
// - un **symbole** se compare au caractère tapé, quelle que soit la touche qui
//   le porte. Ses variantes disent avec quelle touche de Maj il s'obtient.
function shortcutMatchesEvent(event, shortcut) {
  const normalized = normalizeShortcut(shortcut);
  // La commande est Ctrl, ou Cmd sous macOS (voir `platformKeys`).
  const commandIsMeta = commandKeyIsMeta();
  const command = !!event.ctrlKey || (commandIsMeta && !!event.metaKey);
  if (command !== normalized.ctrl) return false;
  if (!!event.shiftKey !== normalized.shift) return false;
  if (!!event.altKey !== normalized.alt) return false;
  if (!commandIsMeta && !!event.metaKey !== normalized.meta) return false;
  const eventKey = normalizeKey(event.key);
  if (shortcutUsesCode(normalized)) {
    return event.code === normalized.code
      || (normalized.key.length > 1 && eventKey === normalized.key);
  }
  return (!!normalized.key && eventKey === normalized.key)
    || (LATIN_LETTER.test(normalized.key) && !LATIN_LETTER.test(eventKey)
      && !!normalized.code && event.code === normalized.code);
}

// Snapshot global des raccourcis courants — App.jsx le pousse à chaque update.
// Permet aux composants enfants de lire les raccourcis sans prop-drilling.
let CURRENT_SHORTCUTS = DEFAULT_SHORTCUTS;

export function setCurrentShortcuts(shortcuts) {
  CURRENT_SHORTCUTS = shortcuts || DEFAULT_SHORTCUTS;
}

export function getCurrentShortcuts() {
  return CURRENT_SHORTCUTS;
}

// Recherche une action correspondant à l'évènement.
// `scope` restreint la recherche à une portée, ou à plusieurs s'il est un
// tableau ; sans lui, toutes les portées sont parcourues.
export function findShortcutAction(event, shortcuts, scope = null) {
  const scopes = scope === null ? null : [].concat(scope);
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (definition.readOnly) continue;
    if (scopes && !scopes.includes(definition.scope)) continue;
    const shortcut = shortcuts?.[definition.id] ?? definition.defaultShortcut;
    if (shortcutMatchesEvent(event, shortcut)) return definition.id;
    if (shortcutEquals(shortcut, definition.defaultShortcut)) {
      for (const alias of definition.aliases ?? []) {
        if (shortcutMatchesEvent(event, alias)) return definition.id;
      }
    }
  }
  return null;
}
