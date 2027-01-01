import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { createServer } from './viteTestServer.mjs';
import { withBaseSourceAliases } from './baseSourceAliases.mjs';
import react from '@vitejs/plugin-react';
import i18next from 'i18next';
import fixture from './fixtures/media-fr-base-sources.json' with { type: 'json' };
import { pseudoText } from '../src/i18n/pseudo.js';
import { createTestI18n } from './i18nTestSetup.mjs';
import { applyFrenchSourceCorrections } from './i18nFrenchSourceCorrections.mjs';
import { checkCatalogues } from './check-i18n.mjs';
import fr from '../src/locales/fr/media.json' with { type: 'json' };
import en from '../src/locales/en/media.json' with { type: 'json' };
import it from '../src/locales/it/media.json' with { type: 'json' };
import meta from '../src/locales/_meta/media.json' with { type: 'json' };
import frNative from '../src/locales/fr/native.json' with { type: 'json' };
import enNative from '../src/locales/en/native.json' with { type: 'json' };
import itNative from '../src/locales/it/native.json' with { type: 'json' };
import { presentMedia, mediaRefusal } from '../src/i18n/mediaPresentation.js';
import { presentStoredError, presentUserMessage } from '../src/i18n/userMessage.js';
import { collectMediaLibrary, getEditedImageTags } from '../src/store/mediaLibrary.js';
import { resolveAudioStoriesInProjectOrder, getAssemblyReplacementEligibility, buildMediaAudioToolRequest } from '../src/store/mediaToolContext.js';
import { replaceStoriesWithAssembledStory } from '../src/store/projectModel/audioTransformations.js';
import { fetchSubscriptionSnapshot } from '../src/store/mediaSubscriptionSource.js';
import { REGISTRY_UNREADABLE_ERROR, REGISTRY_WRITE_ERROR } from '../src/store/mediaSubscriptions.js';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..');

const BASE = '9e730689c3943cda333b1d7eb92e4d7f06524c77';
// The disk notice now explains project ownership and lists the files kept.
const diskNotice = 'Tu peux effacer du disque uniquement les fichiers rangés dans les dossiers de ce projet. Les fichiers ci-dessous resteront sur le disque et seront seulement retirés de l’onglet Médias.';
const audioCreationLabels = {
  'explorer.record.tooltip': 'Enregistrer un son',
  'explorer.voice.tooltip': 'Générer une voix',
  'explorer.createAudio.destination': 'Le son arrive dans la médiathèque',
};
const plain = (s) => s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const richPseudoFragments = new Set(Object.values(fr).flatMap(value => [...pseudoText(value).matchAll(/<strong>([^<]+)<\/strong>/g)].map(m => m[1])));

// Corrections FR de typographie, appliquées uniquement aux attentes BASE.
function applyShiftLabels(value) {
  return value.replaceAll('Shift+I', 'Maj+I').replaceAll('Shift+O', 'Maj+O');
}

async function server(original) {
  // Un fichier de la source BASE supprimé depuis n'existe plus sur le disque : il est servi depuis la fixture.
  const baseOnly = (file) => original && fixture.sources[file] && !existsSync(join(ROOT, file));
  return createServer({ configFile: false, plugins: [{ name: 'media-fixtures', enforce: 'pre', resolveId(source, importer) {
    if (!original) return null;
    // La source BASE importe ce module sous son ancien chemin npm.
    if (source === 'wavesurfer.js/dist/webaudio.js') return join(ROOT, 'src/bench/webaudio/webaudio.js');
    if (!importer || !source.startsWith('.')) return null;
    const base = relative(ROOT, resolvePath(dirname(importer), source)).split(sep).join('/');
    const file = [base, `${base}.js`, `${base}.jsx`].find(baseOnly);
    return file ? join(ROOT, file) : null;
  }, load(id) {
    const file = relative(ROOT, id).split(sep).join('/');
    return baseOnly(file) ? fixture.sources[file] : null;
  }, transform(code, id) {
    const file = id.slice(id.indexOf('/src/') + 1);
    if (original && fixture.sources[file]) code = fixture.sources[file];
    if (original) code = withBaseSourceAliases(code, id);
    // En SSR, rendre le contenu après l'ouverture de son emplacement dans la pile.
    if (!original && id.endsWith('/common/NotificationToast.jsx')) code = code
      .replace("import { createPortal } from 'react-dom';", 'const createPortal = children => children;')
      .replace('const { slot, shown } = useToastSlot(visible);', 'const { slot, shown } = { slot: true, shown: visible };');
    if (id.endsWith('/AppModalPortal.jsx')) return 'export function AppModalPortal({children}) { return children; }';
    // Infobulles rendues au survol seulement : exposées en attribut pour l'épreuve SSR.
    if (id.endsWith('/common/Tooltip.jsx')) return 'import { createElement } from "react"; export function Tooltip({ text, children }) { return createElement("span", { title: text }, children); }';
    return code;
  } }, react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
}

// Données d'auteur et détails bruts marqués : ils ne doivent jamais être traduits.
const audio = { id: 'a', path: '/w/_AUTHOR_a.mp3', name: '_AUTHOR_a.mp3', kind: 'audio', ext: 'mp3', exists: true, usages: [{ label: '_AUTHOR_LABEL_', entryId: 'e1' }], usedCount: 2, projectUsedCount: 2, inProject: true, usageKnown: true };
const image = { id: 'b', path: '/w/_AUTHOR_b.png', name: '_AUTHOR_b.png', kind: 'image', ext: 'png', exists: false, usages: [{ label: '_AUTHOR_IMG_' }], usedCount: 1, projectUsedCount: 0, inProject: false, usageKnown: false };
const audio2 = { ...audio, id: 'c', path: '/w/_AUTHOR_c.mp3', name: '_AUTHOR_c.mp3', projectUsedCount: 0, inProject: false };
const noop = () => {};

async function surfaces(s, original = false) {
  const { initializeI18n } = await s.ssrLoadModule('/src/i18n/index.js');
  const runtime = initializeI18n('fr');
  const load = async (file, name) => (await s.ssrLoadModule(`/src/components/${file}.jsx`))[name];
  const components = {
    content: await load('MediaExplorer/MediaExplorerContent', 'MediaExplorerContent'),
    selection: await load('MediaExplorer/MediaSelectionBar', 'MediaSelectionBar'),
    deletion: await load('MediaExplorer/MediaDeleteDialog', 'MediaDeleteDialog'),
    badge: await load('MediaExplorer/UsageBadge', 'UsageBadge'),
    tags: await load('MediaExplorer/TagSection', 'TagSection'),
    relink: await load('MissingMediaRelink/MissingMediaRelinkModal', 'MissingMediaRelinkModal'),
    triage: await load('SessionMediaTriage/SessionMediaTriageModal', 'SessionMediaTriageModal'),
    imageEditor: await load('ImageEditorModal/ImageEditorModal', 'ImageEditorModal'),
    record: await load('RecordModal/RecordModal', 'RecordModal'),
    packAudio: await load('layout/PackAudioProcessingFields', 'PackAudioProcessingFields'),
    subscriptions: original ? await load('MediaSubscriptions/MediaSubscriptionsPanel', 'MediaSubscriptionsPanel') : await load('MediaSubscriptions/MediaSubscriptionsToast', 'MediaSubscriptionsToast'),
  };
  const cols = new Set(['name', 'usage', 'size', 'dim', 'dur', 'fmt', 'date', 'path', 'tags']);
  const contentProps = { sortedVisible: [audio, image], visible: [audio, image], view: 'list', gridCols: '', visibleCols: cols, sortCol: 'name', sortDir: 'asc', onSortClick: noop, onStartResize: noop, headerRef: null, listScrollRef: null, onBackgroundClick: noop, onBackgroundContextMenu: noop, getMeta: () => null, markForProbe: noop, activePopover: null, onActivate: noop, onNavigate: noop, mediaTags: {}, tagsOf: () => ['_AUTHOR_TAG_'], allTags: ['_AUTHOR_TAG_'], onAddMediaTag: noop, onRemoveMediaTag: noop, onDeleteMedia: noop, onDeleteRequest: noop, selectedAudioItems: [], onOpenAssembly: noop, onOpenWorkshop: noop, onEditImage: noop, selectedIds: new Set(), selectedItems: [], onSelectItem: noop, onContextMenuSelect: noop, onSelectNode: noop, onRevealGraphNode: noop, dropOnNode: noop, onImportMedia: noop, onImportStories: noop, onImportMediaFolder: noop };
  const scenarios = [
    ['content', { ...contentProps, isEmpty: true }],
    ['content', { ...contentProps, isEmpty: false, sortedVisible: [] }],
    ['content', { ...contentProps, isEmpty: false }],
    ['content', { ...contentProps, isEmpty: false, view: 'grid' }],
    ['selection', { selectedCount: 3, graphMediaTarget: null, onAssignToGraph: noop, selectedAudioItems: [audio, audio2], onCopyAudio: noop, onCutAudio: noop, onOpenAssembly: noop, onAddMediaTag: noop, bulkTag: '', onBulkTagChange: noop, bulkTagOpen: true, onBulkTagOpenChange: noop, allTags: ['_AUTHOR_TAG_'], visibleSelectedItems: [audio, audio2, image], onClear: noop }],
    ['selection', { selectedCount: 1, graphMediaTarget: { label: '_AUTHOR_TARGET_' }, onAssignToGraph: noop, selectedAudioItems: [audio], allTags: [], visibleSelectedItems: [audio], bulkTag: '' }],
    ['deletion', { items: [audio, { ...audio2, projectUsedCount: 3, inProject: true, usages: [] }], deleteDisk: false, canDeleteFromDisk: false, onDeleteDiskChange: noop, onCancel: noop, onConfirm: noop }],
    ['deletion', { items: [{ ...audio, usages: [], usageKnown: false }], deleteDisk: false, canDeleteFromDisk: false, onDeleteDiskChange: noop, onCancel: noop, onConfirm: noop }],
    ['deletion', { items: [audio2, { ...audio2, id: 'd' }], deleteDisk: true, canDeleteFromDisk: true, onDeleteDiskChange: noop, onCancel: noop, onConfirm: noop }],
    ['deletion', { items: [audio2], deleteDisk: false, canDeleteFromDisk: false, onDeleteDiskChange: noop, onCancel: noop, onConfirm: noop }],
    ['badge', { count: 0, known: false }],
    ['tags', { paths: ['/w/a', '/w/b'], mediaTags: {}, itemTags: [], allProjectTags: ['_AUTHOR_TAG_'], onAddMediaTag: noop, onRemoveMediaTag: noop }],
    ['tags', { paths: ['/w/a'], mediaTags: {}, itemTags: [], allProjectTags: [], onAddMediaTag: noop, onRemoveMediaTag: noop }],
    ['relink', { missingMedia: [{ path: '/_AUTHOR_old/_AUTHOR_x.mp3', fileName: '_AUTHOR_x.mp3', kind: 'audio', labels: ['_AUTHOR_LABEL_'], count: 1 }, { path: '/_AUTHOR_old/_AUTHOR_y.png', fileName: '_AUTHOR_y.png', kind: 'image', labels: [], count: 1 }, { path: '/_AUTHOR_other/_AUTHOR_z.zip', fileName: '_AUTHOR_z.zip', kind: 'archive', labels: [], count: 1 }], workspaceDir: '/_AUTHOR_w', onApply: noop, onClose: noop }],
    ['triage', { items: [{ path: '/_AUTHOR_s/voix-generees/_AUTHOR_1.wav', filename: '_AUTHOR_1.wav' }, { path: '/_AUTHOR_s/enregistrements/_AUTHOR_2.webm', filename: '_AUTHOR_2.webm' }], onResolve: noop }],
    ['triage', { items: [{ path: '/_AUTHOR_s/_AUTHOR_1.wav', filename: '_AUTHOR_1.wav' }], onResolve: noop }],
    ['imageEditor', { sourcePath: '/w/_AUTHOR_b.png', onConfirm: noop, onCancel: noop }],
    ['record', { workspaceDir: '/_AUTHOR_w', onSaved: noop, onClose: noop }],
    ['packAudio', { values: { silenceMode: 'add', harmonizeLoudness: true, leadingSilenceSec: 2 }, onChange: noop }],
    ['packAudio', { values: { silenceMode: 'normalize', harmonizeLoudness: false }, onChange: noop }],
    ['packAudio', { values: { silenceMode: 'off', harmonizeLoudness: true }, onChange: noop }],
    ['subscriptions', { subscriptions: [{ id: 's', title: '_AUTHOR_SRC_', projectName: '_AUTHOR_P_', source: 'youtube', status: 'missing', enabled: false }], notifications: [], toast: { id: 'n', title: '_AUTHOR_SRC_', projectName: '_AUTHOR_P_', source: 'podcast', count: 3 } }],
    ['subscriptions', { subscriptions: [{ id: 's', title: '_AUTHOR_SRC_', projectName: '_AUTHOR_P_', source: 'youtube', status: 'active', enabled: true }], notifications: [{ id: 'n' }, { id: 'm' }], toast: { id: 'n', title: '_AUTHOR_SRC_', projectName: '_AUTHOR_P_', source: 'youtube', count: 1 } }],
  ];
  // Keep the empty case and exercise the complete notice in every language.
  scenarios.push(['deletion', { ...scenarios[9][1], keptOnDisk: [audio2] }]);
  const render = () => scenarios.map(([name, props]) => renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: runtime }, React.createElement(components[name], props))));
  return { runtime, render, components, s };
}

function assertPseudoSurface(html, label) {
  assert.doesNotMatch(html, /(?:media|native):[a-zA-Z]+\.|\[object Object\]/, label);
  const values = [...html.matchAll(/>([^<>]+)</g)].map(m => m[1]);
  values.push(...[...html.matchAll(/(?:title|aria-label|placeholder|alt)="([^"]+)"/g)].map(m => m[1]));
  for (const raw of values) {
    const value = raw.replaceAll('&#x27;', '\'').replaceAll('&amp;', '&').replaceAll('&quot;', '"');
    // Données marquées, glyphes, nombres, durées et extensions techniques.
    if (!/\p{L}{2,}/u.test(value) || value.includes('_AUTHOR_') || /^(?:YouTube|Podcast|\.webm|\{|\}|×[0-9.]+|[0-9.: +-]+(?:s|px|%|°)?|[A-Z0-9]{2,5}|\.[a-z0-9]{2,4}|voix-generees|enregistrements|fichiers-importes|images-generees)$/u.test(value.trim())) continue;
    // Fragment intérieur d’un <Trans> : voyelles pseudo-accentuées (ë, ï, ü) sans crochet.
    assert.ok(value.includes('[') || value.includes(']') || richPseudoFragments.has(value) || /[ëïü]/u.test(value), `${label} hors catalogue : ${value}`);
  }
}

test('Médias : FR identique à la source BASE indépendante, puis EN/IT/pseudo sans fuite', async () => {
  assert.equal(fixture.base, BASE);
  const now = await server(false), original = await server(true);
  try {
    const current = await surfaces(now), before = await surfaces(original, true);
    // M23 a supprimé le déclencheur permanent. Vérifier les anciens déclencheurs avant retrait.
    const withoutRemovedTrigger = (html, index) => {
      if (index !== 21 && index !== 22) return html;
      const count = index === 21 ? '' : '<span class="media-subscriptions-count">2</span>';
      const label = index === 21 ? 'Notifications' : '2 notifications';
      const trigger = `<div class="media-subscriptions"><button type="button" class="media-subscriptions-trigger" aria-expanded="false" aria-controls="media-subscriptions-panel" aria-label="${label}">Notifications${count}</button></div>`;
      assert.ok(html.startsWith(trigger), `déclencheur BASE ${index}`);
      return html.slice(trigger.length);
    };
    // Changement volontaire : Usage devient un bouton parlant (même transformation explicite en liste et grille).
    const withUsageCells = (html, index) => {
      if (index !== 2 && index !== 3) return html;
      return html.replace('Son · _AUTHOR_LABEL_ ×2', '<button type="button" class="media-usage-cell">_AUTHOR_LABEL_ — audio +1</button>')
        .replace('Image · _AUTHOR_IMG_ · usages non calculés', '<button type="button" class="media-usage-cell">?</button>');
    };
    // N1 change le balisage du toast. Comparer les textes et attributs à la BASE après
    // ces seules transformations. Les icônes sont vérifiées par notificationToast.test.mjs.
    const subscriptionScenarios = new Set([21, 22]);
    const withCommonToast = (html, index) => {
      if (!subscriptionScenarios.has(index)) return html;
      return html.replace('media-subscriptions-toast-region', 'notification-toast-region')
        .replace('media-subscriptions-toast', 'notification-toast notification-toast--info')
        .replace('media-subscriptions-item-text', 'notification-toast__text')
        .replace('<strong>', '<strong class="notification-toast__title">')
        .replace('<span>', '<span class="notification-toast__detail">')
        .replace('<button type="button">', '<button class="notification-toast__action" type="button">')
        .replace('<button type="button" class="media-subscriptions-close"', '<button class="notification-toast__close" type="button"')
        .replace('>×</button>', '></button>') + '<div class="notification-toast-region" role="alert"></div>';
    };
    // Changement volontaire : la fenêtre d'enregistrement reçoit le clavier dès son ouverture.
    const withKeyboardEntry = (html) => html.replace('modal-box record-modal">', 'modal-box record-modal" tabindex="-1">');
    const currentHtml = current.render();
    const beforeHtml = before.render().map((html, index) => withKeyboardEntry(withCommonToast(withUsageCells(withoutRemovedTrigger(
      applyShiftLabels(applyFrenchSourceCorrections(html)), index), index), index)));
    // A settled disk check exposes its state even when there is no notice.
    for (const index of [6, 7, 8, 9, 23]) {
      beforeHtml[index] = beforeHtml[index].replace('class="gen-modal"', 'class="gen-modal" aria-busy="false"');
    }
    const oldBox = '<div class="info-box">La suppression disque est disponible uniquement pour les médias placés dans les dossiers gérés par Story Studio. Les fichiers externes peuvent seulement être retirés de l’onglet Médias.</div>';
    assert.ok(beforeHtml[9].includes(oldBox));
    assert.equal(beforeHtml[23], beforeHtml[9]);
    // No files kept means no box. Otherwise the full path distinguishes duplicate names.
    beforeHtml[9] = beforeHtml[9].replace(oldBox, '');
    beforeHtml[23] = beforeHtml[23].replace(oldBox, `<div class="info-box">${diskNotice}`
      + '<ul style="max-height:20vh;overflow-y:auto;overflow-wrap:anywhere;padding-left:18px"><li>/w/_AUTHOR_c.mp3</li></ul></div>');
    // Deux sons sélectionnés : la coupe précède le bouton principal d’assemblage.
    beforeHtml[4] = beforeHtml[4].replace('<button type="button" class="btn btn-primary media-selection-btn">Assembler les audios</button>',
      '<button type="button" class="btn media-selection-btn">Enlever le début ou la fin…</button>$&');
    // Changement volontaire : une seule question pour tous les médias inutilisés, sans cases.
    const triageBox = (intro, hint, rows) => '<div class="session-triage-backdrop"><div class="modal-box session-triage-box">'
      + '<div class="modal-header"><span>Garder les médias inutilisés ?</span></div><div class="session-triage-body">'
      + `<p class="session-triage-text">${intro}</p><ul class="session-triage-list">`
      + rows.map(([path, name]) => `<li class="session-triage-name" title="${path}">${name}</li>`).join('')
      + `</ul><p class="session-triage-text">${hint}</p></div><div class="session-triage-footer">`
      + '<button type="button" class="btn btn-danger-outline">Supprimer</button><button type="button" class="btn btn-primary">Garder</button></div></div></div>';
    for (const index of [14, 15]) assert.match(beforeHtml[index], /Tout abandonner/);
    beforeHtml[14] = triageBox('2 fichiers ne sont utilisés nulle part dans ton projet :',
      'Si tu les gardes, ils restent disponibles dans « Médias ». Sinon, ils sont supprimés.',
      [['/_AUTHOR_s/voix-generees/_AUTHOR_1.wav', '_AUTHOR_1.wav'], ['/_AUTHOR_s/enregistrements/_AUTHOR_2.webm', '_AUTHOR_2.webm']]);
    beforeHtml[15] = triageBox('1 fichier n’est utilisé nulle part dans ton projet :',
      'Si tu le gardes, il reste disponible dans « Médias ». Sinon, il est supprimé.', [['/_AUTHOR_s/_AUTHOR_1.wav', '_AUTHOR_1.wav']]);
    // Changement volontaire : fenêtre redimensionnable, fin des longs chemins visible, infobulles de l'app.
    const relink = 13;
    const replaceOnce = (from, to) => {
      assert.equal(beforeHtml[relink].split(from).length, 2, from);
      beforeHtml[relink] = beforeHtml[relink].replace(from, () => to);
    };
    replaceOnce('<header class="relink-head">', ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw']
      .map(edge => `<div aria-hidden="true" class="aw-edge aw-edge-${edge}" style="cursor:${edge}-resize"></div>`).join('')
      + '<header class="relink-head">');
    for (const dir of ['/_AUTHOR_old', '/_AUTHOR_other']) {
      replaceOnce(`<div class="relink-ghead-path" title="${dir}">${dir}</div>`,
        `<span title="${dir}"><div class="relink-ghead-path"><span>${dir}</span><span class="relink-path-end"><bdi dir="ltr"></bdi></span></div></span>`);
    }
    for (const [dir, base, ext, kind, meta] of [
      ['/_AUTHOR_old', '_AUTHOR_x', '.mp3', 'audio', '_AUTHOR_LABEL_'],
      ['/_AUTHOR_old', '_AUTHOR_y', '.png', 'image', 'Introuvable'],
      ['/_AUTHOR_other', '_AUTHOR_z', '.zip', 'archive', 'Introuvable'],
    ]) {
      const name = `${base}<span class="relink-row-ext">${ext}</span></div>`;
      const details = `<div class="relink-row-meta"><span class="relink-kind">${kind}</span>`;
      replaceOnce(`<div class="relink-row-name" title="${dir}/${base}${ext}">${name}${details}<span>${meta}</span>`,
        `<span title="${dir}/${base}${ext}"><div class="relink-row-name">${name}</span>${details}<span title=""><span>${meta}</span></span>`);
    }
    replaceOnce('<input type="text" placeholder="', '<input autoComplete="off" autoCorrect="off" spellCheck="false" type="text" placeholder="');
    const scan = beforeHtml[relink].match(/<button type="button" class="relink-btn relink-btn-ghost" title="\/_AUTHOR_w">.*?<\/button>/)[0];
    replaceOnce(scan, `<span title="/_AUTHOR_w">${scan.replace(' title="/_AUTHOR_w"', '')}</span>`);
    // Rotation ajoutée après Centrer, désactivée pendant le chargement. Le reset inclut l’angle.
    const editor = 16;
    assert.match(beforeHtml[editor], /Réinitialiser les filtres/);
    beforeHtml[editor] = beforeHtml[editor]
      .replace('>Centrer</button></span>', '$&<span title="Tourne l’image d’un quart de tour vers la droite"><button type="button" class="btn-xs" disabled="">Tourner</button></span>')
      .replace('Réinitialiser les filtres', 'Réinitialiser');
    const currentFr = currentHtml.map(plain), beforeFr = beforeHtml.map(plain);
    assert.equal(currentFr.length, beforeFr.length);
    // Changement UI volontaire : les deux choix restent, l'arrêt passe par Toggle.
    const packAudioScenarios = new Set([18, 19, 20]);
    currentFr.forEach((html, index) => {
      if (!packAudioScenarios.has(index)) assert.equal(html, beforeFr[index], `scénario ${index}`);
      else {
        const expected = beforeFr[index].replace('Ne rien faire', '')
          .replace('Ne touche pas aux silences de début et de fin.', 'Recommandé : mesure les silences et les ramène à exactement 0,4 s au début et 0,4 s à la fin (coupe si trop long, complète si trop court).');
        assert.equal(html, expected, `scénario ${index}`);
      }
    });
    // Attributs accessibles et infobulles compris : HTML FR complet identique.
    currentHtml.forEach((html, index) => {
      if (subscriptionScenarios.has(index)) {
        assert.equal(html.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/g, ''), beforeHtml[index], `scénario ${index} (HTML)`);
      } else if (!packAudioScenarios.has(index)) assert.equal(html, beforeHtml[index], `scénario ${index} (HTML)`);
      else {
        assert.match(html, /aria-label="Activer le traitement des silences de début et de fin"/);
        assert.doesNotMatch(html, /Ne rien faire/);
        assert.equal(/<fieldset[^>]*disabled=""[^>]*inert=""/.test(html), index === 20);
      }
    });
    for (const lng of ['en', 'it', 'pseudo']) {
      await current.runtime.changeLanguage(lng);
      const htmls = current.render();
      htmls.forEach((html, index) => {
        assert.doesNotMatch(html, /media:|native:|\[object Object\]/, `${lng} scénario ${index}`);
        if (lng === 'pseudo') assertPseudoSurface(html, `scénario ${index}`);
        // Les infobulles (Tooltip) ne sont rendues qu'au survol : un scénario sans texte
        // ni attribut accessible n'a rien à comparer en SSR (recette manuelle).
        else if (/\p{L}{2,}/u.test(plain(currentHtml[index]).replaceAll('_AUTHOR_', '')) || /(?:title|aria-label|placeholder)="/.test(currentHtml[index])) {
          assert.notEqual(html, currentHtml[index], `${lng} scénario ${index} identique au FR`);
        }
      });
    }
    await current.runtime.changeLanguage('fr');
    // L'épreuve pseudo détecte bien un texte resté hors catalogue (mutation en mémoire).
    assert.throws(() => assertPseudoSurface('<span title="Vue grille">x</span>', 'mutation'), /hors catalogue : Vue grille/);
    assert.throws(() => assertPseudoSurface('<p>Aucun média pour ce filtre.</p>', 'mutation'), /hors catalogue/);
  } finally { await now.close(); await original.close(); }
});

// Comparaison FR indépendante : chaque segment statique d'une valeur FR figure
// dans la source BASE (git show), pas dans le code converti.
test('chaque texte FR du catalogue provient de la source BASE', () => {
  const sources = Object.values(fixture.sources).join('\n')
    .replaceAll('\\\'', '\'').replaceAll('\\n', '\n')
  // corrections FR explicites appliquées à la source BASE.
  const sourcesFixed = applyShiftLabels(applyFrenchSourceCorrections(sources));
  // Gabarits réassemblés depuis des ternaires/fragments BASE, vérifiés par le rendu SSR ci-dessus
  // ou par les tests ciblés de ce fichier ; libellés neutres de pluriels créés par CLDR.
  // The project-specific notice replaces the workspace wording in BASE.
  assert.equal(fr['delete.disk.unavailable'], diskNotice);
  const composed = new Set([
    'delete.disk.unavailable',
    // Attentes exactes dans le rendu HTML de l’éditeur ci-dessus.
    'imageEditor.rotate.action', 'imageEditor.rotate.tooltip', 'imageEditor.filters.reset',
    'delete.reason.count_one', 'delete.used.count_one', 'delete.used.message_one',
    'selection.count_one', 'selection.audio.copy_one', 'selection.audio.cut_one', 'tile.audio.assemble_one', 'tile.audio.assemble_many', 'tile.drag.sounds_one',
    'tile.files.remove_one', 'tile.files.remove_many', 'explorer.removal.diskCount_one',
    // Fenêtre réécrite : attentes exactes dans le rendu HTML ci-dessus.
    'triage.title', 'triage.unused.count_one', 'triage.unused.count_many', 'triage.unused.count_other',
    'triage.keep.hint_one', 'triage.keep.hint_many', 'triage.keep.hint_other', 'triage.dropAll.action', 'triage.keep.action',
    'relink.row.ambiguous_one', 'relink.remaining.count_one', 'relink.group.resolved_one', 'relink.group.missing_one',
    'relink.group.resolved_many', 'relink.group.resolved_other', 'relink.group.missing_many', 'relink.group.missing_other',
    'subscriptions.newVideos.count_one', 'subscriptions.newVideos.count_many', 'subscriptions.newVideos.count_other',
    'subscriptions.newEpisodes.count_one', 'subscriptions.newEpisodes.count_many', 'subscriptions.newEpisodes.count_other',
    'popover.image.size', 'usage.label.homeStep', 'explorer.tags.bulkHeader',
    'record.preview.playing', 'record.preview.paused', 'record.duration.label', 'relink.progress.label_one', 'relink.progress.label_many', 'relink.progress.label_other', 'relink.ready.label_one', 'relink.ready.label_many', 'relink.ready.label_other',
    'triage.copy.incompleteMessage', 'transfer.incomplete.message',
    // Nouveau contrôle UI, absent de la source BASE : vérifié en SSR ci-dessus.
    'packAudio.silence.ariaLabel',
  ]);
  // Nouveaux avertissements du relink : absents de BASE, ajout visible volontaire.
  const scanWarnings = {
    'association.namedStep': '{{name}} — {{step}}',
    'association.endStep': '{{name}} — Étape de fin',
    'association.prompt': '{{name}} — Question de fin',
    'relink.scan.truncated': 'Recherche incomplète : limite de {{limit}} fichiers atteinte. Choisissez un dossier plus précis ou les fichiers restants individuellement.',
    'relink.scan.unreadable': 'Recherche incomplète : des dossiers sont illisibles ({{count}}). Vérifiez leur accès ou choisissez les fichiers restants individuellement.',
  };
  for (const [key, value] of Object.entries(scanWarnings)) assert.equal(fr[key], value);
  // Nouveau rappel volontaire au démarrage, absent de BASE : attentes explicites.
  const startupReminder = {
    'subscriptions.reminder.title': 'Nouveautés en attente',
    'subscriptions.reminder.action': 'Voir',
    'subscriptions.reminder.count_one': '{{count}} suivi a des nouveautés',
    'subscriptions.reminder.count_many': '{{count}} suivis ont des nouveautés',
    'subscriptions.reminder.count_other': '{{count}} suivis ont des nouveautés',
  };
  for (const [key, value] of Object.entries(startupReminder)) assert.equal(fr[key], value);
  // N5 : copie des médias dans le projet impossible, carte commune (ajout visible volontaire) ; attentes explicites.
  const copyFailures = {
    'transfer.copyFailed.title_one': '{{count}} fichier non copié dans le projet',
    'transfer.copyFailed.title_many': '{{count}} fichiers non copiés dans le projet',
    'transfer.copyFailed.title_other': '{{count}} fichiers non copiés dans le projet',
    'transfer.copyFailed.item': '« {{name}} » a été ajouté sans être copié. Laisse le fichier à sa place et son disque branché.',
    'transfer.projectCopyFailed.title': 'Copie des fichiers dans le projet impossible',
  };
  for (const [key, value] of Object.entries(copyFailures)) assert.equal(fr[key], value);
  // Dépôt de fichiers du bureau sur un champ ou une ligne : avis absents de BASE, attentes explicites.
  const desktopDrop = {
    'drop.image.single': 'Ce champ prend une seule image à la fois : PNG, JPG, WebP ou BMP.',
    'drop.image.heic': 'Les photos HEIC de l’iPhone ne sont pas acceptées : exporte-les en JPEG.',
    'drop.audio.single': 'Ce champ prend un seul fichier son à la fois (MP3, WAV, M4A…).',
    'drop.tree.image': 'Dépose une seule image sur une histoire, un dossier ou le menu racine.',
    'drop.tree.skipped': 'Les images ont été ignorées.',
    'drop.tree.accepted': 'Dépose un son, un pack ou un dossier ici. Pour une image (PNG, JPG, WebP, BMP), vise une histoire ou un dossier.',
  };
  for (const [key, value] of Object.entries(desktopDrop)) assert.equal(fr[key], value);
  assert.equal(fr['subscriptions.section.title'], 'Suivis des médias');
  // Capture micro native : avis de récupération au lancement et avertissements de capture,
  // absents de BASE (le micro passait par la WebView) : attentes explicites.
  const nativeRecording = {
    'record.paused.hint': 'Enregistrement en pause',
    'record.silent.hint': 'Aucun son ne vient du micro. Vérifie qu’il n’est pas coupé et que Story Studio a le droit de l’utiliser.',
    'record.clipping.hint': 'Le son est saturé : baisse le volume d’entrée du micro dans les réglages du système.',
    'record.recovery.title_one': 'Un enregistrement interrompu a été récupéré',
    'record.recovery.title_many': '{{count}} enregistrements interrompus ont été récupérés',
    'record.recovery.title_other': '{{count}} enregistrements interrompus ont été récupérés',
    'record.recovery.item': '{{name}} est dans le dossier des enregistrements.',
    'record.recovery.itemInApp': '{{name}} est gardé dans le dossier de l’application : {{dir}}',
    'record.recovery.problem.title_other': '{{count}} enregistrements interrompus n’ont pas pu être récupérés',
    'record.recovery.problem.title_many': '{{count}} enregistrements interrompus n’ont pas pu être récupérés',
    'record.recovery.problem.title_one': 'Un enregistrement interrompu n’a pas pu être récupéré',
    'record.recovery.itemInFolder': '{{name}} est dans les enregistrements du projet « {{folder}} ».',
    'record.recovery.unreadable_one': 'Une sauvegarde d’enregistrement illisible a été mise de côté.',
    'record.recovery.unreadable_many': '{{count}} sauvegardes d’enregistrement illisibles ont été mises de côté.',
    'record.recovery.unreadable_other': '{{count}} sauvegardes d’enregistrement illisibles ont été mises de côté.',
    'record.recovery.failedItem': 'Sauvegarde {{name}} : {{reason}}',
    // N5 : « Compris » retiré ; la carte de reprise n'a plus que la croix commune « Fermer la notification ».
  };
  for (const [key, value] of Object.entries(nativeRecording)) assert.equal(fr[key], value);
  // Enregistrer sa voix : question avant d'effacer, noms proposés, enchaînement ; absents de BASE.
  const recordingFlow = {
    'record.discard.title': 'Supprimer cet enregistrement ?',
    'record.discard.keep': 'Le garder',
    'record.story.name': 'Nom de l’histoire',
    'record.story.defaultName': 'Histoire enregistrée {{number}}',
    'record.story.saved': '« {{name}} » ajoutée',
    'record.useNext.action': 'Utiliser et enregistrer la suivante',
    'record.file.titleName': '{{name}}, titre',
    'record.file.endName': '{{name}}, fin',
  };
  for (const [key, value] of Object.entries(recordingFlow)) assert.equal(fr[key], value);
  for (const [key, value] of Object.entries(audioCreationLabels)) assert.equal(fr[key], value);
  // Message d'une ligne dont le fichier choisi n'est pas la source du montage : absent de BASE.
  const recipeRelinkRefusal = { 'relink.row.notTheSource': 'Ce fichier n’est pas la source du montage' };
  for (const [key, value] of Object.entries(recipeRelinkRefusal)) assert.equal(fr[key], value);
  // Écoute rapide : barre de saut et rappel des touches, absents de BASE ; attentes explicites.
  const quickListen = {
    'popover.audio.seek': 'Cliquer ou glisser pour avancer dans le son',
    'popover.audio.keys': 'Espace : fermer · ←→ : son voisin',
  };
  for (const [key, value] of Object.entries(quickListen)) assert.equal(fr[key], value);
  // Nouveau montage depuis la médiathèque (ajout voulu) : absent de BASE ; attentes explicites.
  const newMontage = {
    'explorer.newMontage.label': 'Nouveau montage',
    'explorer.newMontage.tooltip': 'Créer un montage sans son de départ',
  };
  for (const [key, value] of Object.entries(newMontage)) assert.equal(fr[key], value);
  // Après Valider dans l'atelier, tous les sons portent le même libellé.
  const workshopCreated = {
    'toolResult.workshopCreated.single': 'Son créé : {{name}}',
  };
  for (const [key, value] of Object.entries(workshopCreated)) assert.equal(fr[key], value);
  // Renommer un média (#19) : absent de BASE ; attentes explicites.
  const rename = {
    'rename.action': 'Renommer…',
    'rename.name': 'Nom sans extension',
    'rename.extension': 'Extension conservée : {{extension}}',
    'rename.cancel': 'Annuler',
    'rename.confirm': 'Renommer',
    'rename.unavailable': 'Sélectionnez un seul fichier existant.',
    'rename.saveFirst': 'Enregistre d’abord le projet, puis renomme ce média.',
    'rename.busy': 'Un enregistrement est en cours. Réessaie dans un instant.',
    'rename.projectUnavailable': 'Le fichier du projet ou de récupération a changé ou est inaccessible. Vérifie-le avant de renommer ce média.',
    'rename.opaqueRecipe': 'Renommage impossible : un montage utilise une recette que cette version ne peut pas lire.',
  };
  for (const [key, value] of Object.entries(rename)) assert.equal(fr[key], value);
  // Suppression d'un montage : refus disque annoncé avant confirmation, absent de BASE.
  // Attentes explicites ; la fixture historique reste inchangée.
  const recipeDeletion = {
    'delete.disk.recipeProtected_one': 'Suppression du disque impossible : cette source est nécessaire aux montages suivants.',
    'delete.disk.recipeProtected_other': 'Suppression du disque impossible : ces sources sont nécessaires aux montages suivants.',
    'delete.disk.recipeProtected_many': 'Suppression du disque impossible : ces sources sont nécessaires aux montages suivants.',
    'delete.disk.recipeSource_one': '{{name}} — montage : {{montages}}',
    'delete.disk.recipeSource_other': '{{name}} — montages : {{montages}}',
    'delete.disk.recipeSource_many': '{{name}} — montages : {{montages}}',
  };
  for (const [key, value] of Object.entries(recipeDeletion)) assert.equal(fr[key], value);
  // Bibliothèque de pictogrammes : fenêtre nouvelle, absente de BASE ; attentes explicites.
  const pictogramLibrary = {
    'pictograms.dialog.title': "Choisir un pictogramme",
    'pictograms.close.action': "Fermer",
    'pictograms.search.label': "Rechercher un pictogramme",
    'pictograms.search.placeholder': "Rechercher parmi les {{total}} pictogrammes…",
    'pictograms.results.count_one': "{{count}} résultat",
    'pictograms.results.count_many': "{{count}} résultats",
    'pictograms.results.count_other': "{{count}} résultats",
    'pictograms.results.empty': "Aucun résultat pour cette recherche.",
    'pictograms.results.loading': "Chargement des pictogrammes…",
    'pictograms.page.previous': "Page précédente",
    'pictograms.page.next': "Page suivante",
    'pictograms.page.position': "Page {{page}} / {{total}}",
    'pictograms.preview.caption': "Aperçu · 320 × 240",
    'pictograms.preview.current': "Image actuelle",
    'pictograms.preview.missing': "Image introuvable",
    'pictograms.preview.empty': "Choisis un dessin dans la grille.",
    'pictograms.choose.action': "Choisir",
    'pictograms.replace.action': "Remplacer l’image",
    'pictograms.cancel.action': "Annuler",
    'pictograms.busy': "Enregistrement…",
    'pictograms.error.conflict': "L’image a changé pendant le choix : elle est conservée. Rouvre la bibliothèque pour la remplacer.",
    'pictograms.error.stale': "Le projet a changé pendant le choix : aucune image n’a été modifiée.",
    'pictograms.error.write': "Le pictogramme n’a pas pu être enregistré dans le projet.",
    'pictograms.error.catalog': "Ce pictogramme est illisible dans l’installation de Story Studio.",
  };
  for (const [key, value] of Object.entries(pictogramLibrary)) assert.equal(fr[key], value);
  // Bibliothèque complète : thèmes, onglets, marques des suggestions, favoris
  // et récents ; ajout voulu, absent de BASE ; attentes explicites.
  const pictogramLibraryFull = {
    'pictograms.theme.label': "Thème",
    'pictograms.theme.all': "Tous les thèmes",
    'pictograms.theme.animals-nature': "Animaux et nature",
    'pictograms.theme.people-body': "Personnes et gestes",
    'pictograms.theme.smileys-emotion': "Émotions",
    'pictograms.theme.food-drink': "Aliments et boissons",
    'pictograms.theme.travel-places': "Voyages et lieux",
    'pictograms.theme.activities': "Activités",
    'pictograms.theme.objects': "Objets",
    'pictograms.theme.symbols': "Symboles",
    'pictograms.theme.flags': "Drapeaux",
    'pictograms.tab.label': "Afficher",
    'pictograms.tab.all': "Tous",
    'pictograms.tab.favorites': "Favoris · {{total}}",
    'pictograms.tab.recents': "Récents",
    'pictograms.suggestions.first': "Suggestions en premier",
    'pictograms.mark.reliable': "Suggéré",
    'pictograms.mark.weak': "Idée",
    'pictograms.mark.current': "Actuelle",
    'pictograms.markDetail.reliable': "Correspond au titre.",
    'pictograms.markDetail.weak': "Idée tirée du titre, à vérifier.",
    'pictograms.markDetail.current': "C’est déjà l’image actuelle.",
    'pictograms.favorite.add': "Ajouter aux favoris",
    'pictograms.favorite.remove': "Retirer des favoris",
    'pictograms.favorites.empty': "Ajoute un favori depuis l’aperçu.",
    'pictograms.recents.empty': "Aucun pictogramme utilisé pour le moment.",
  };
  for (const [key, value] of Object.entries(pictogramLibraryFull)) assert.equal(fr[key], value);
  // Relecture d'un lot : fenêtre nouvelle, absente de BASE ; attentes explicites.
  const pictogramBatch = {
    'pictograms.batch.title': "Pictogrammes",
    'pictograms.batch.selected_one': "{{count}} élément sélectionné",
    'pictograms.batch.selected_many': "{{count}} éléments sélectionnés",
    'pictograms.batch.selected_other': "{{count}} éléments sélectionnés",
    'pictograms.batch.ignored.archives_one': "{{count}} archive ignorée",
    'pictograms.batch.ignored.archives_many': "{{count}} archives ignorées",
    'pictograms.batch.ignored.archives_other': "{{count}} archives ignorées",
    'pictograms.batch.ignored.transparent_one': "{{count}} dossier en écran transparent ignoré",
    'pictograms.batch.ignored.transparent_many': "{{count}} dossiers en écran transparent ignorés",
    'pictograms.batch.ignored.transparent_other': "{{count}} dossiers en écran transparent ignorés",
    'pictograms.batch.ignored.actions_one': "{{count}} liste de choix ignorée",
    'pictograms.batch.ignored.actions_many': "{{count}} listes de choix ignorées",
    'pictograms.batch.ignored.actions_other': "{{count}} listes de choix ignorées",
    'pictograms.batch.ignored.others_one': "{{count}} autre élément ignoré",
    'pictograms.batch.ignored.others_many': "{{count}} autres éléments ignorés",
    'pictograms.batch.ignored.others_other': "{{count}} autres éléments ignorés",
    'pictograms.batch.loading': "Préparation des propositions…",
    'pictograms.batch.failed': "Les propositions n’ont pas pu être préparées. Ferme la fenêtre et réessaie.",
    'pictograms.batch.filter.label': "Filtrer les lignes",
    'pictograms.batch.filter.all': "Toutes · {{total}}",
    'pictograms.batch.filter.duplicates': "Doublons · {{total}}",
    'pictograms.batch.filter.noProposal': "Sans proposition · {{total}}",
    'pictograms.batch.filter.illustrated': "Déjà illustrées · {{total}}",
    'pictograms.batch.filter.failed': "Non appliquées · {{total}}",
    'pictograms.batch.filter.empty': "Aucune ligne dans ce filtre.",
    'pictograms.batch.duplicates.none': "Aucun doublon",
    'pictograms.batch.duplicates.count_one': "{{count}} élément partage un dessin",
    'pictograms.batch.duplicates.count_many': "{{count}} éléments partagent un dessin",
    'pictograms.batch.duplicates.count_other': "{{count}} éléments partagent un dessin",
    'pictograms.batch.diversify.action': "Diversifier les propositions",
    'pictograms.batch.diversify.hint': "Tes choix manuels sont conservés.",
    'pictograms.batch.select.empty': "Cocher les propositions des éléments sans image · {{total}}",
    'pictograms.batch.replace.add_one': "Remplacer aussi {{count}} image existante",
    'pictograms.batch.replace.add_many': "Remplacer aussi les {{count}} images existantes",
    'pictograms.batch.replace.add_other': "Remplacer aussi les {{count}} images existantes",
    'pictograms.batch.replace.remove_one': "Retirer {{count}} remplacement ajouté",
    'pictograms.batch.replace.remove_many': "Retirer les {{count}} remplacements ajoutés",
    'pictograms.batch.replace.remove_other': "Retirer les {{count}} remplacements ajoutés",
    'pictograms.batch.column.name': "Élément",
    'pictograms.batch.column.current': "Actuelle",
    'pictograms.batch.column.proposal': "Proposition",
    'pictograms.batch.row.unnamed': "Sans nom",
    'pictograms.batch.row.folder': "Dossier",
    'pictograms.batch.row.choose': "Choisir…",
    'pictograms.batch.row.edit': "Modifier",
    'pictograms.batch.row.chooseFor': "Choisir un pictogramme pour {{name}}",
    'pictograms.batch.row.editFor': "Modifier la proposition pour {{name}}",
    'pictograms.batch.row.noImage': "Aucune",
    'pictograms.batch.row.missing': "Introuvable",
    'pictograms.batch.status.noProposal': "Sans proposition",
    'pictograms.batch.status.kept': "Image conservée",
    'pictograms.batch.status.keptNoProposal': "Image conservée · sans proposition",
    'pictograms.batch.status.inPlace': "Image conservée · déjà ce dessin",
    'pictograms.batch.status.skipped': "Laissé sans image",
    'pictograms.batch.status.manual': "Choix manuel · {{name}}",
    'pictograms.batch.status.replaces': "Remplace l’image actuelle",
    'pictograms.batch.status.duplicate': "Même dessin que « {{name}} »",
    'pictograms.batch.status.keptMatch': "Même dessin que l’image conservée de « {{name}} »",
    'pictograms.batch.result.applied': "Image appliquée",
    'pictograms.batch.result.conflict': "L’image a changé entre-temps : elle est conservée.",
    'pictograms.batch.result.missing': "Cet élément n’existe plus ou n’accepte plus d’image.",
    'pictograms.batch.summary.kept_one': "{{count}} image conservée",
    'pictograms.batch.summary.kept_many': "{{count}} images conservées",
    'pictograms.batch.summary.kept_other': "{{count}} images conservées",
    'pictograms.batch.summary.empty_one': "{{count}} sans image",
    'pictograms.batch.summary.empty_many': "{{count}} sans image",
    'pictograms.batch.summary.empty_other': "{{count}} sans image",
    'pictograms.batch.summary.replacements_one': "dont {{count}} remplacement",
    'pictograms.batch.summary.replacements_many': "dont {{count}} remplacements",
    'pictograms.batch.summary.replacements_other': "dont {{count}} remplacements",
    'pictograms.batch.summary.hidden_one': "dont {{count}} hors filtre",
    'pictograms.batch.summary.hidden_many': "dont {{count}} hors filtre",
    'pictograms.batch.summary.hidden_other': "dont {{count}} hors filtre",
    'pictograms.batch.apply.action_one': "Appliquer {{count}} image",
    'pictograms.batch.apply.action_many': "Appliquer {{count}} images",
    'pictograms.batch.apply.action_other': "Appliquer {{count}} images",
    'pictograms.batch.alert.applied_one': "{{count}} image appliquée.",
    'pictograms.batch.alert.applied_many': "{{count}} images appliquées.",
    'pictograms.batch.alert.applied_other': "{{count}} images appliquées.",
    'pictograms.batch.alert.failed_one': "{{count}} élément n’a pas été modifié.",
    'pictograms.batch.alert.failed_many': "{{count}} éléments n’ont pas été modifiés.",
    'pictograms.batch.alert.failed_other': "{{count}} éléments n’ont pas été modifiés.",
  };
  for (const [key, value] of Object.entries(pictogramBatch)) assert.equal(fr[key], value);
  // Questions asked when the app closes over unsaved work: absent from BASE, explicit expectations.
  const closeQuestions = {
    'imageEditor.discard.title': 'Les retouches ne sont pas validées, elles seront perdues',
    'imageEditor.discard.body': 'Fermer maintenant garde l’image telle qu’elle était.',
    'imageEditor.discard.confirm': 'Fermer quand même',
    'imageEditor.discard.cancel': 'Continuer',
    'pictograms.batch.discard.title': 'Tes choix ne sont pas validés, ils seront perdus',
    'pictograms.batch.discard.body': 'Fermer maintenant n’applique aucun de ces choix.',
    'pictograms.batch.discard.confirm': 'Fermer quand même',
    'pictograms.batch.discard.cancel': 'Continuer',
  };
  for (const [key, value] of Object.entries(closeQuestions)) assert.equal(fr[key], value);
  const missing = [];
  const association = {
    'explorer.usage.associate': 'Associer…',
    'explorer.usage.named': '{{name}} — {{field}}',
    'explorer.usage.more': '{{label}} +{{additional}}',
    'explorer.usage.replaced': 'Média associé à {{name}} : le fichier précédent a été remplacé.',
    'explorer.usage.assigned': 'Média associé à {{name}}.',
    'explorer.usage.failed': 'Association impossible : aucun champ n’a été modifié.',
  };
  for (const [key, value] of Object.entries(association)) assert.equal(fr[key], value);
  for (const [key, value] of Object.entries(fr)) {
    if (Object.hasOwn(association, key) || Object.hasOwn(closeQuestions, key)) continue;
    if (Object.hasOwn(recipeRelinkRefusal, key) || Object.hasOwn(quickListen, key) || Object.hasOwn(newMontage, key)) continue;
    if (Object.hasOwn(rename, key)) continue;
    if (Object.hasOwn(recipeDeletion, key)) continue;
    if (Object.hasOwn(pictogramLibrary, key) || Object.hasOwn(pictogramLibraryFull, key) || Object.hasOwn(pictogramBatch, key)) continue;
    if (Object.hasOwn(copyFailures, key) || Object.hasOwn(desktopDrop, key)) continue;
    if (Object.hasOwn(workshopCreated, key)) continue;
    if (Object.hasOwn(scanWarnings, key) || Object.hasOwn(startupReminder, key) || Object.hasOwn(nativeRecording, key) || Object.hasOwn(recordingFlow, key) || key === 'subscriptions.section.title') continue;
    if (Object.hasOwn(audioCreationLabels, key)) continue;
    if (composed.has(key)) continue;
    const segments = value.split(/{{[^}]+}}|<\/?strong>/).map((part) => part.trim()).filter((part) => /\p{L}/u.test(part));
    if (segments.some((segment) => !sourcesFixed.includes(segment))) missing.push(key);
  }
  assert.deepEqual(missing, []);
});

test('pluriels CLDR 0/1/2/1 000 000, sans _zero, count transmis', () => {
  const runtime = createTestI18n();
  const plural = (catalogue) => [...new Set(Object.keys(catalogue).filter(k => /_(one|many|other)$/.test(k)).map(k => k.replace(/_(one|many|other)$/, '')))];
  const sets = [['media', { fr, en, it }], ['native', { fr: frNative, en: enNative, it: itNative }]];
  for (const lng of ['fr', 'en', 'it']) {
    runtime.changeLanguage(lng);
    for (const [ns, catalogues] of sets) {
      const catalogue = catalogues[lng];
      assert.ok(!Object.keys(catalogue).some(k => k.endsWith('_zero')));
      for (const base of plural(catalogues.fr)) {
        for (const count of [0, 1, 2, 1000000]) {
          const category = new Intl.PluralRules(lng).select(count);
          const expected = catalogue[`${base}_${category}`].replaceAll('{{count}}', String(count)).replaceAll('{{files}}', 'F');
          assert.equal(runtime.t(`${ns}:${base}`, { count, files: 'F' }), expected, `${lng} ${ns}:${base} ${count}`);
        }
      }
    }
  }
  // FR : 0 au singulier (convention CLDR du chantier), 1 000 000 en « many ».
  runtime.changeLanguage('fr');
  assert.equal(runtime.t('media:selection.count', { count: 0 }), '0 sélectionné');
  assert.equal(runtime.t('media:selection.count', { count: 2 }), '2 sélectionnés');
  assert.equal(runtime.t('media:selection.count', { count: 1000000 }), '1000000 sélectionnés');
});

test('relink : progression et pied accordés par count (0/1/2/1 000 000, FR/EN/IT)', () => {
  const runtime = createTestI18n();
  const expected = {
    fr: { progress: ['0 relié sur 3', '1 relié sur 3', '2 reliés sur 3', '1000000 reliés sur 3'], ready: ['0 / 3 prêt à appliquer', '1 / 3 prêt à appliquer', '2 / 3 prêts à appliquer', '1000000 / 3 prêts à appliquer'] },
    en: { progress: ['0 of 3 relinked', '1 of 3 relinked', '2 of 3 relinked', '1000000 of 3 relinked'], ready: ['0 / 3 ready to apply', '1 / 3 ready to apply', '2 / 3 ready to apply', '1000000 / 3 ready to apply'] },
    it: { progress: ['0 su 3 ricollegati', '1 su 3 ricollegato', '2 su 3 ricollegati', '1000000 su 3 ricollegati'], ready: ['0 / 3 pronti da applicare', '1 / 3 pronto da applicare', '2 / 3 pronti da applicare', '1000000 / 3 pronti da applicare'] },
  };
  for (const lng of ['fr', 'en', 'it']) {
    runtime.changeLanguage(lng);
    [0, 1, 2, 1000000].forEach((count, index) => {
      assert.equal(plain(runtime.t('media:relink.progress.label', { count, total: 3 })), expected[lng].progress[index], `${lng} progress ${count}`);
      assert.equal(plain(runtime.t('media:relink.ready.label', { count, total: 3 })), expected[lng].ready[index], `${lng} ready ${count}`);
    });
  }
});

test('règle d’or : fuite FR détectée par mutation en mémoire, neutres nominatifs seulement', () => {
  const clean = checkCatalogues({ fr: { media: fr }, en: { media: en }, it: { media: it } }, { media: meta });
  assert.deepEqual(clean.errors, []);
  for (const [lng, key] of [['en', 'explorer.empty.title'], ['it', 'explorer.empty.title']]) {
    const resources = { fr: { media: fr }, en: { media: structuredClone(en) }, it: { media: structuredClone(it) } };
    resources[lng].media[key] = fr[key];
    assert.ok(checkCatalogues(resources, { media: meta }).errors.includes(`${lng}/media:${key} règle d’or : texte français`));
  }
  for (const key of Object.keys(fr)) {
    assert.ok(meta[key]?.context?.length > 20, `contexte ${key}`);
    for (const lng of ['en', 'it']) {
      if (!Object.hasOwn({ en, it }[lng], key)) continue;
      assert.equal(meta[key][lng].status, 'ai-reviewed', `${lng}/media:${key}`);
    }
  }
});

test('descripteurs retenus : refus, erreurs et dialogues relus FR → EN → IT sans mutation', async () => {
  i18next.init(createTestI18n().options);
  const project = { projectType: 'pack', rootAudio: '/w/_AUTHOR_root.wav', rootEntries: [
    { id: 's1', type: 'story', name: '', audio: '' },
    { id: 'm1', type: 'menu', name: '', children: [{ id: 's2', type: 'story', name: '_AUTHOR_S2_', audio: '/w/_AUTHOR_s2.wav' }] },
  ], globalOptions: {} };
  const before = JSON.stringify(project);
  const missingAudio = resolveAudioStoriesInProjectOrder(project, ['s1']);
  const mixed = buildMediaAudioToolRequest({ project, entryIds: ['m1'], tool: 'split', requestId: 'r' });
  const replaced = replaceStoriesWithAssembledStory(project, { entryIds: ['s2'], outputPath: '' });
  const library = () => collectMediaLibrary({ project });
  const stored = { userMessage: { code: 'FILES_MEDIA_COPY', params: { error: 'RAW' }, detail: 'RAW' }, prefix: { key: 'media:record.write.failedPrefix' } };
  const expectations = {
    fr: ['L’histoire « sans nom » ne possède pas d’audio principal.', 'Sélectionne uniquement des histoires.', 'Accueil'],
    en: ['The story “untitled” has no main audio.', 'Select only stories.', 'Cover'],
    it: ['La storia «senza nome» non ha un audio principale.', 'Seleziona solo storie.', 'Copertina'],
  };
  const tagAtCreation = {};
  for (const lng of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(lng);
    assert.equal(missingAudio.code, 'missing-audio'); assert.notEqual(missingAudio.code, 'mixed-selection');
    assert.deepEqual(missingAudio.reasonRef, { key: 'media:tool.refusal.missingAudio', params: { name: { key: 'media:story.unnamed' } } });
    assert.equal(missingAudio.reason, expectations[lng][0]);
    assert.equal(mixed.code, 'mixed-selection'); assert.equal(mixed.reason, expectations[lng][1]);
    assert.equal(replaced.ok, false); assert.equal(replaced.code, 'missing-output'); assert.equal(replaced.reason, presentMedia({ key: 'media:tool.refusal.missingOutput' }));
    assert.equal(library().find(item => item.path === '/w/_AUTHOR_root.wav').usages[0].label, expectations[lng][2]);
    assert.equal(library().find(item => item.path === '/w/_AUTHOR_s2.wav').usages[0].label, '_AUTHOR_S2_');
    const shown = presentStoredError(stored);
    assert.ok(shown.startsWith(i18next.t('media:record.write.failedPrefix')));
    assert.ok(shown.endsWith(presentUserMessage(stored.userMessage).message));
    assert.doesNotMatch(shown, /\[object Object\]|media:/);
    tagAtCreation[lng] = getEditedImageTags({}, '/w/x.png');
  }
  assert.deepEqual(tagAtCreation, { fr: ['modifiée'], en: ['edited'], it: ['modificata'] });
  assert.equal(JSON.stringify(project), before, 'aucune mutation du projet');
  await i18next.changeLanguage('fr');
});

test('suivi des médias : registre neutre (clés), refus de lecture codés et relus dans la langue active', async () => {
  i18next.init(createTestI18n().options);
  assert.equal(REGISTRY_UNREADABLE_ERROR, 'media:subscriptions.registry.unreadable');
  assert.equal(REGISTRY_WRITE_ERROR, 'media:subscriptions.registry.writeFailed');
  const errors = [];
  try { await fetchSubscriptionSnapshot({ source: 'podcast', url: 'u' }, async () => ({ title: 'x' })); } catch (error) { errors.push(error); }
  try { await fetchSubscriptionSnapshot({ source: 'podcast', url: 'u' }, async () => ({ episodes: [{ id: '' }] })); } catch (error) { errors.push(error); }
  assert.deepEqual(errors.map(error => error.code), ['SUBSCRIPTION_SOURCE_INCOMPLETE', 'SUBSCRIPTION_SOURCE_UNSTABLE_ID']);
  assert.deepEqual(errors.map(error => error.presentationRef.key), ['media:subscriptions.source.incomplete', 'media:subscriptions.source.unstableId']);
  for (const lng of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(lng);
    assert.equal(errors[0].message, i18next.t('media:subscriptions.source.incomplete'));
    const presented = presentUserMessage(errors[1]);
    assert.equal(presented.message, i18next.t('media:subscriptions.source.unstableId'));
    assert.equal(presented.fallback, false); assert.notEqual(presented.code, 'UNEXPECTED_ERROR');
    if (lng !== 'fr') assert.ok(!errors[0].message.includes('incomplète'));
  }
  await i18next.changeLanguage('fr');
});

test('refus d’outil : mediaRefusal garde le code et la clé, le texte suit la langue', async () => {
  i18next.init(createTestI18n().options);
  const refusal = mediaRefusal({ ok: false, code: 'not-consecutive' }, 'media:tool.refusal.notConsecutive');
  const eligibility = getAssemblyReplacementEligibility({ projectType: 'pack', rootEntries: [{ id: 'a', type: 'story', audio: '/a' }], globalOptions: {} }, ['a']);
  for (const lng of ['fr', 'en', 'it']) {
    await i18next.changeLanguage(lng);
    assert.equal(refusal.code, 'not-consecutive'); assert.equal(refusal.reason, i18next.t('media:tool.refusal.notConsecutive'));
    assert.equal(eligibility.code, 'assemble-count'); assert.equal(eligibility.reason, i18next.t('media:tool.refusal.twoStoriesNeeded'));
    assert.equal(JSON.parse(JSON.stringify(refusal)).reasonRef.key, 'media:tool.refusal.notConsecutive');
  }
  await i18next.changeLanguage('fr');
});

test('media subscriptions preferences section renders in FR, EN, IT and pseudo', async () => {
  const s = await server(false);
  try {
    const { initializeI18n } = await s.ssrLoadModule('/src/i18n/index.js');
    const runtime = initializeI18n('fr');
    const { MediaSubscriptionsSection } = await s.ssrLoadModule('/src/tabs/OptionsTab/MediaSubscriptionsSection.jsx');
    for (const language of ['fr', 'en', 'it', 'pseudo']) {
      await runtime.changeLanguage(language);
      const html = renderToStaticMarkup(React.createElement(MediaSubscriptionsSection, { className: 'opts-card', subscriptions: {} }));
      assert.match(html, /<section id="media-subscriptions" class="opts-card">/);
      assert.doesNotMatch(html, /media:|\[object Object\]|media-subscriptions-trigger/);
      if (language === 'pseudo') assertPseudoSurface(html, 'section suivis');
      else assert.ok(plain(html).includes(({ fr, en, it })[language]['subscriptions.section.title']));
    }
  } finally { await s.close(); }
});
