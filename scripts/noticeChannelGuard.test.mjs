// Garde des canaux de message : un succès ou une information se ferme seul (carte commune, 6 s de visibilité
// réelle) ; seules les surfaces classées ci-dessous y dérogent. Chaque entrée de liste blanche cite la question
// du choix de canal qui la justifie (1 décision, 2 état durable, 3 progression, 4 refus, 5 résultat déjà visible,
// 6 résultat ailleurs ou action facile à manquer). Toute nouvelle surface oblige à la classer ici.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

// Cartes communes success/info qui ne se ferment pas en 6 s (`autoCloseMs` posé, gravité pas forcément
// warning/error). Clé : fichier.
const TOAST_EXCEPTIONS = {
  'src/components/Catalogue/UndoNotice.jsx': 'règle 6, exception de durée : Annuler du catalogue, 10 s',
  'src/components/common/HistoryToast.jsx': 'règle 6, exception de durée : Annuler/Rétablir, 4 s',
  'src/components/AudioWorkshop/useWorkshopNotices.jsx': 'relais de la durée demandée par l’atelier (Annuler/Rétablir 4 s, sinon défaut)',
  'src/components/ReleaseNotice.jsx': 'règle 6, info porteuse d’une action d’invitation : fermeture manuelle',
  'src/components/MediaSubscriptions/MediaSubscriptionsToast.jsx': 'règle 6, info porteuse d’une action d’invitation : fermeture manuelle',
  'src/components/common/StoryMergeNotice.jsx': 'règle 3 : visible tant que la fusion tourne',
  'src/components/LuniiCloseNotice.jsx': 'règle 3 : visible tant que la fermeture attend la Lunii',
  'src/components/common/AppImportNotice.jsx': 'règle 4 : avis d’import warning ou error, fermés à la main ; « ouvert dans le graphe » (info) se ferme seul',
};

// Minuteurs locaux qui effacent un état affiché. Clé : fichier#setter.
const TIMER_EXCEPTIONS = {
  'src/components/Catalogue/fiche/CopyUuid.jsx#setCopied': 'règle 5 : retour « Copié » sur le bouton',
  'src/components/Catalogue/menus/CatalogueMenu.jsx#setCopied': 'règle 5 : retour « Copié » sur l’entrée de menu',
  'src/components/RenderQueuePanel/RenderQueuePanel.jsx#setCopyStatus': 'règle 5 : retour « Copié » sur le bouton',
  'src/tabs/OptionsTab/DiagnosticSection.jsx#setCopiedLogPath': 'règle 5 : retour « Copié » près du bouton',
  'src/hooks/useSaveProgress.js#setSaveToast': 'règle 5 : marque « Enregistré » de la barre de titre',
  'src/hooks/useSaveProgress.js#setSaveProgress': 'règle 3 : fin de la fenêtre de progression d’enregistrement',
  'src/hooks/useSaveProgress.js#setSaveAsProgress': 'règle 3 : fin de la fenêtre de progression d’enregistrement',
  'src/hooks/useAppPreferences.js#setSaveProgress': 'règle 3 : fin de la fenêtre de progression de consolidation',
  'src/components/Catalogue/fiche/FicheDialog.jsx#setHighlight': 'hors message : surbrillance passagère d’une ligne',
  'src/tabs/OptionsTab/useOptionsSectionNav.js#setHighlightedSectionId': 'hors message : surbrillance passagère d’une section',
  'src/components/editors/RootEditor.jsx#setAutoNextHighlighted': 'hors message : surbrillance passagère d’un réglage',
};

// Surfaces `role="status"` faites à la main avec une classe de message (*-toast, *-result, *-notice,
// *-banner, *-success). Clé : fichier#classe.
const STATUS_SURFACES = {
  'src/components/Catalogue/lunii/LuniiBanner.jsx#lunii-banner': 'règle 2 : état durable de l’appareil',
  'src/components/YoutubeImport/YoutubeImportFunnel.jsx#youtube-funnel-notice': 'règle 2 : plafond de sélection, durée de l’état',
  'src/components/common/ImportNoticeToast.jsx#import-notice': 'règle 6, info porteuse d’une action d’invitation (annonce de langue)',
  'src/components/funnels/FunnelDoneState.jsx#funnel-done-notice': 'règle 5 : bilan dans l’étape finale du parcours',
  'src/components/CommunityPackChecker/CommunityPackChecker.jsx#checker-export-notice': 'règle 5 : résultat d’un export ou d’une copie, près de son bouton, jusqu’au geste ou à l’écran suivant',
  'src/components/layout/PackNameModal.jsx#pack-meta-notice': 'règle 5 : avis local dans la fenêtre, jusqu’au geste suivant',
  'src/components/layout/Toolbar.jsx#chrome-toolbar-notice': 'règle 2 : édition suspendue, durée de l’état',
  'src/components/AdvancedWorkspace/ZipReviewPanel.jsx#advanced-review-banner': 'règle 2 : revue d’une archive en cours, durée de la revue',
};

// `onAnnounce` pousse une entrée dans l'Activité du catalogue. Clé : fichier.
const ANNOUNCE_EXCEPTIONS = {
  'src/hooks/useCatalogueActions.js': 'règle 4 : sélection repliée sur le dossier parent (résultat partiel)',
};

function sourceFiles() {
  const files = [];
  for (const entry of readdirSync(new URL('src/', root), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(jsx?|mjs)$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
    const absolute = join(entry.parentPath ?? entry.path, entry.name);
    const path = relative(fileURLToPath(root), absolute).replaceAll('\\', '/');
    files.push({ path, text: readFileSync(absolute, 'utf8') });
  }
  return files;
}

// Fin d'une balise ouvrante ou d'un appel : accolades, parenthèses et chaînes équilibrées.
function balancedEnd(text, start, closers) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') quote = char;
    else if (char === '{' || char === '(' || char === '[') depth += 1;
    else if (char === '}' || char === ')' || char === ']') {
      if (depth === 0 && closers.includes(char)) return i;
      depth -= 1;
    } else if (depth === 0 && closers.includes(char)) return i;
  }
  return text.length;
}

function attributes(tag) {
  const found = {};
  const pattern = /([\w-]+)=/g;
  let depth = 0;
  for (let i = 0; i < tag.length; i += 1) {
    const char = tag[i];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    if (depth !== 0) continue;
    pattern.lastIndex = i;
    const match = pattern.exec(tag);
    if (!match || match.index !== i || /[\w-]/.test(tag[i - 1] ?? '')) continue;
    const valueStart = i + match[0].length;
    const end = tag[valueStart] === '{' ? balancedEnd(tag, valueStart + 1, '}') : tag.indexOf(tag[valueStart], valueStart + 1);
    found[match[1]] = tag.slice(valueStart, end + 1);
    i = end;
  }
  return found;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function scanNoticeChannels(files) {
  const violations = [];
  for (const { path, text } of files) {
    // 1. Carte commune success/info qui ne se ferme pas en 6 s.
    for (const match of text.matchAll(/<NotificationToast\b/g)) {
      const tag = text.slice(match.index, balancedEnd(text, match.index + 1, '>'));
      const attrs = attributes(tag);
      const severity = attrs.severity ?? '"info"';
      if (/^["']?(warning|error)["']?$/.test(severity.replace(/^\{|\}$/g, ''))) continue;
      if (attrs.autoCloseMs === undefined) continue;
      if (!TOAST_EXCEPTIONS[path]) {
        violations.push(`${path}:${lineOf(text, match.index)} carte ${severity} avec autoCloseMs=${attrs.autoCloseMs}`);
      }
    }
    // 2. Minuteur local qui efface un message.
    for (const match of text.matchAll(/\bsetTimeout\(\s*\(\)\s*=>\s*\{?\s*(set[A-Z]\w*)\(\s*(?:null|false|undefined|''|""|'idle')\s*\)/g)) {
      if (!TIMER_EXCEPTIONS[`${path}#${match[1]}`]) {
        violations.push(`${path}:${lineOf(text, match.index)} minuteur local ${match[1]}`);
      }
    }
    // 3. Surface de message faite à la main sous role="status".
    for (const match of text.matchAll(/role=(?:"status"|'status'|\{\s*['"]status['"]\s*\})/g)) {
      const open = text.lastIndexOf('<', match.index);
      const close = balancedEnd(text, match.index, '>');
      const className = attributes(text.slice(open, close)).className ?? '';
      const classes = new Set([...className.matchAll(/[a-z][\w-]*-(?:toast|result|notice|banner|success)(?![\w-])/g)].map(m => m[0]));
      for (const name of classes) {
        if (!STATUS_SURFACES[`${path}#${name}`]) {
          violations.push(`${path}:${lineOf(text, match.index)} surface role="status" .${name}`);
        }
      }
    }
    // 4. Succès poussé dans l'Activité du catalogue.
    for (const match of text.matchAll(/\bonAnnounce(?:\?\.)?\(/g)) {
      const end = balancedEnd(text, match.index + match[0].length, ')');
      const argument = text.slice(match.index + match[0].length, end);
      const lineStart = text.lastIndexOf('\n', match.index) + 1;
      const statement = text.slice(lineStart, match.index);
      const where = `${path}:${lineOf(text, match.index)}`;
      if (/\.done['"`]/.test(argument)) violations.push(`${where} onAnnounce d'une clé *.done`);
      else if (/\bon\w*Done\b/.test(statement)) violations.push(`${where} onAnnounce relayé par un rappel *Done`);
      else if (!ANNOUNCE_EXCEPTIONS[path]) violations.push(`${where} onAnnounce non classé`);
    }
  }
  return violations;
}

test('les canaux de message du code actuel sont tous classés', () => {
  const files = sourceFiles();
  assert.ok(files.some(file => file.path === 'src/components/common/NotificationToast.jsx'), 'chemins relatifs à la racine');
  assert.deepEqual(scanNoticeChannels(files), []);
});

test('chaque entrée de liste blanche existe encore et cite sa justification', () => {
  const files = new Map(sourceFiles().map(file => [file.path, file.text]));
  for (const table of [TOAST_EXCEPTIONS, TIMER_EXCEPTIONS, STATUS_SURFACES, ANNOUNCE_EXCEPTIONS]) {
    for (const [key, reason] of Object.entries(table)) {
      const [path, name] = key.split('#');
      assert.ok(files.has(path), `${key} : fichier absent, entrée à retirer`);
      if (name) assert.ok(files.get(path).includes(name), `${key} : ${name} absent, entrée à retirer`);
      assert.match(reason, /règle [1-6]|hors message|relais/, `${key} : justification sans question citée`);
    }
  }
});

// État d'avant la remise en ordre des messages de médiathèque, atelier et catalogue. Fichiers copiés à
// l'octet près par `git show ac5e66ad00780ae8dec2c16fee65743f4d1522b8:<chemin>` (parent de e899fab8), jamais
// depuis le code vérifié.
const BEFORE = [
  'src/components/MediaExplorer/MediaToolResultBanner.jsx',
  'src/components/MediaExplorer/MediaExplorerImpl.jsx',
  'src/components/MediaExplorer/useMediaImageEdit.js',
  'src/components/RecordingRecovery/RecordingRecoveryNotice.jsx',
  'src/hooks/useCatalogueSelectionActions.js',
  'src/hooks/useCatalogueRemoval.js',
  'src/store/catalogue/ficheActionHandlers.js',
];

test('la garde échoue sur l’état d’avant : bandeau, minuteurs locaux, prises récupérées, succès dans l’Activité', () => {
  const files = BEFORE.map(path => ({
    path,
    text: readFileSync(new URL(`scripts/fixtures/notice-channels-before/${path.slice(4).replaceAll('/', '__')}.txt`, root), 'utf8'),
  }));
  const found = scanNoticeChannels(files).map(line => line.replace(/:\d+ /, ' '));
  assert.deepEqual(found.sort(), [
    'src/components/MediaExplorer/MediaExplorerImpl.jsx minuteur local setRenamedPath',
    'src/components/MediaExplorer/MediaExplorerImpl.jsx surface role="status" .media-success-toast',
    'src/components/MediaExplorer/MediaExplorerImpl.jsx surface role="status" .media-success-toast',
    'src/components/MediaExplorer/MediaToolResultBanner.jsx surface role="status" .media-tool-result',
    'src/components/MediaExplorer/useMediaImageEdit.js minuteur local setNotice',
    'src/components/RecordingRecovery/RecordingRecoveryNotice.jsx carte {notice.unreadable.length || notice.failed.length ? (notice.recovered.length ? \'warning\' : \'error\') : \'info\'} avec autoCloseMs={null}',
    'src/hooks/useCatalogueRemoval.js onAnnounce d\'une clé *.done',
    'src/hooks/useCatalogueSelectionActions.js onAnnounce d\'une clé *.done',
    'src/store/catalogue/ficheActionHandlers.js onAnnounce relayé par un rappel *Done',
  ].sort());
});

test('la garde reconnaît chaque forme isolément', () => {
  const at = (path, text) => scanNoticeChannels([{ path, text }]);
  assert.deepEqual(at('src/x.jsx', '<NotificationToast severity="success" autoCloseMs={null} visible />').length, 1);
  assert.deepEqual(at('src/x.jsx', '<NotificationToast severity="warning" autoCloseMs={null} visible />'), []);
  assert.deepEqual(at('src/x.jsx', '<NotificationToast severity="success" onClose={() => { if (a > b) close(); }} visible />'), []);
  assert.deepEqual(at('src/x.jsx', '<NotificationToast onClose={() => a > b} autoCloseMs={9000} />').length, 1);
  assert.deepEqual(at('src/x.js', 'const t = window.setTimeout(() => setDone(null), 3000);').length, 1);
  assert.deepEqual(at('src/x.js', 'setTimeout(() => setCountdown(c => c - 1), 1000);'), []);
  assert.deepEqual(at('src/x.jsx', '<div className={`zone-result ${a}`} role="status">ok</div>').length, 1);
  assert.deepEqual(at('src/x.jsx', '<p className="advanced-canvas__status" role="status">x</p>'), []);
  assert.deepEqual(at('src/x.js', "onAnnounce({ key: 'catalogue:x.fallback' });").length, 1);
  assert.deepEqual(at('src/hooks/useCatalogueActions.js', "onAnnounce({ key: 'catalogue:x.done' });").length, 1);
  assert.deepEqual(at('src/x.js', 'function f({ onAnnounce, onError }) {}'), []);
});
