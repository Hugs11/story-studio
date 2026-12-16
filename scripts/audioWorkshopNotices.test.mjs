import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOTICE_DEFAULT_MS } from '../src/components/common/noticeTimer.js';
import { createWorkshopNoticeController, workshopAlert } from '../src/components/AudioWorkshop/workshopNotices.js';
import { arrivalNotice } from '../src/components/AudioWorkshop/workshopAudioInputs.js';

// Les messages de l'atelier quittent l'en-tête pour les notifications d'Annuler /
// Rétablir, au-dessus de l'atelier ; une voix lancée depuis l'atelier montre un indicateur qui tourne, puis une
// notification à l'arrivée et le son mis en évidence dans les Médias.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

test('history duration crosses the notice controller and toast; ordinary messages keep the default', () => {
  const shown = [];
  const controller = createWorkshopNoticeController({ show: notice => shown.push(notice), hide() {} });
  controller.announce('undo', 'info', 4000);
  controller.announce('created', 'success');
  assert.equal(shown[0].autoCloseMs, 4000);
  assert.equal(shown[1].autoCloseMs, undefined);
  assert.match(read('src/components/AudioWorkshop/useWorkshopNotices.jsx'), /autoCloseMs=\{notice\?\.autoCloseMs\}/);
});

test('visible media results retain selection and reveal, without local success surfaces', () => {
  const explorer = read('src/components/MediaExplorer/MediaExplorerImpl.jsx');
  assert.doesNotMatch(explorer, /media-success-toast|MediaToolResultBanner|renamedPath|imageEdit\.notice/);
  assert.match(explorer, /onRenamed=\{\(path\) => \{\s*setPendingSelectPaths\(\[path\]\)/);
  assert.match(explorer, /onCreated: \(path\) => \{\s*setPendingSelectPaths\(\[path\]\)/);
  assert.match(explorer, /setSelectedIds\(new Set\(createdItems\.map\(\(item\) => item\.id\)\)\);\s*setPendingRevealMediaId\(createdItems\[0\]\?\.id/);
  assert.match(explorer, /severity="success" visible=\{Boolean\(creationNotice\)\}/);
});

test('les infos et les créations remplacent la même notification, pour six secondes visibles', () => {
  const shown = [];
  let hidden = 0;
  const notices = createWorkshopNoticeController({ show: (notice) => shown.push(notice), hide: () => { hidden += 1; } });
  notices.announce('');
  notices.announce(null);
  assert.deepEqual(shown, [], 'un texte vide n’annonce rien');
  notices.announce('Pas de marge dans les sons à cette jonction');
  notices.announce('Extrait créé', 'success');
  assert.deepEqual(shown, [
    { text: 'Pas de marge dans les sons à cette jonction', severity: 'info', sequence: 1 },
    { text: 'Extrait créé', severity: 'success', sequence: 2 },
  ]);
  assert.equal(NOTICE_DEFAULT_MS, 6000);
  notices.close();
  assert.equal(hidden, 1);
});

test('une erreur reste jusqu\'à sa croix ; fermée, elle ne revient pas tant qu\'elle est la même', () => {
  assert.equal(workshopAlert('', null), '');
  assert.equal(workshopAlert('Le geste a été refusé.', null), 'Le geste a été refusé.');
  assert.equal(workshopAlert('Le geste a été refusé.', 'Le geste a été refusé.'), '');
  assert.equal(workshopAlert('Lecture impossible', 'Le geste a été refusé.'), 'Lecture impossible');
});

test('l\'en-tête de l\'atelier ne garde aucun message ; refus, annulations et erreurs vont aux notifications', () => {
  const workshop = read('src/components/AudioWorkshop/AudioWorkshop.jsx');
  const head = workshop.slice(workshop.indexOf('<header className="at-head">'), workshop.indexOf('</header>'));
  assert.ok(head.length > 0);
  assert.doesNotMatch(head, /className="msg|role="alert"|alertText|noticeText/);
  assert.doesNotMatch(workshop, /setMessage\(/);
  // `notify` (refus et Annuler / Rétablir de `useWorkshopEditing`) annonce la notification.
  assert.match(workshop, /const notify = useCallback\(\(text, severity = 'info', autoCloseMs\) => \{ setFailure\(null\); setFieldFailure\(null\); announce\(text, severity, autoCloseMs\); \}, \[announce\]\);/);
  assert.match(workshop, /useWorkshopNotices\(\{ alertText, alertDetail, alertSeverity, onDismissAlert: /);
  assert.match(workshop, /\{notices\.toasts\}/);
  const editing = read('src/components/AudioWorkshop/useWorkshopEditing.js');
  assert.match(editing, /now\.notify\(now\.t\('workshop:refusal\.noCrossfadeMargin'\), 'warning'\)/);
  assert.match(editing, /notify\(label === null \? t\('workshop:message\.nothingToUndo'\) : t\('workshop:message\.undone', \{ label \}\), label === null \? 'warning' : 'info', label === null \? undefined : HISTORY_NOTICE_DURATION_MS\)/);
  // Même présentation que la notification d'Annuler / Rétablir du projet (`HistoryToast`).
  const hook = read('src/components/AudioWorkshop/useWorkshopNotices.jsx');
  assert.match(hook, /import \{ NotificationToast \} from '\.\.\/common\/NotificationToast\.jsx';/);
  assert.match(read('src/components/AudioWorkshop/workshopNotices.js'), /createHistoryNoticeController/);
});

test('la pile des notifications passe au-dessus de l\'atelier modal', () => {
  const css = read('src/components/AudioWorkshop/AudioWorkshop.css');
  const overlay = Number(css.match(/\.aw-ov \{[^}]*z-index: (\d+)/)[1]);
  const stack = Number(css.match(/body:has\(\.aw-ov\[data-notifications-uncovered\]\) \.notification-toast-stack \{ z-index: (\d+); \}/)[1]);
  assert.ok(stack > overlay, `${stack} > ${overlay}`);
  const portal = read('src/components/common/AppModalPortal.css');
  const portalLayer = Number(portal.match(/\.app-modal-overlay \{[^}]*z-index: (\d+)/)[1]);
  const nestedStack = Number(css.match(/body:has\(\.app-modal-overlay \.aw-ov\[data-notifications-uncovered\]\) \.notification-toast-stack \{ z-index: (\d+); \}/)[1]);
  assert.ok(nestedStack > portalLayer, `${nestedStack} > ${portalLayer}`);
  const workshop = read('src/components/AudioWorkshop/AudioWorkshop.jsx');
  assert.match(workshop, /data-notifications-uncovered=\{notices.covered \? undefined : true\}/);
  assert.doesNotMatch(css, /\.at-head \.msg/);
});

test('une voix en cours montre un indicateur qui tourne, avec son infobulle', () => {
  const workshop = read('src/components/AudioWorkshop/AudioWorkshop.jsx');
  assert.match(workshop, /\{inputs\.waiting \? \(\s*<Tooltip text=\{t\('workshop:media\.voice\.pending'\)\}[\s\S]{0,200}<Loader2 className="aw-spin"/);
  assert.match(workshop, /onNotice: \(text\) => announce\(text, 'success'\),/);
  const hook = read('src/components/AudioWorkshop/useWorkshopAudioInputs.jsx');
  assert.match(hook, /waiting: pending\.length,/);
  // À l'arrivée : ouverte dans la source et mise en évidence dans les Médias (`onArrived` → `setRevealPath`), puis notifiée.
  assert.match(hook, /arrived\.current\?\.\(sourceItemOf\(path\)\);\s*notice\.current\?\.\(arrivalNotice\('voice', path\)\);/);
  assert.match(hook, /arrived\.current\?\.\(sourceItemOf\(path\)\);\s*notice\.current\?\.\(arrivalNotice\('record', path\)\);/);
});

test('la notification d\'arrivée nomme le son sans son extension', () => {
  assert.equal(arrivalNotice('voice', 'C:\\w\\voix\\Bonjour.wav'), 'Voix arrivée dans les Médias : « Bonjour »');
  assert.equal(arrivalNotice('record', '/w/prise 1.wav'), 'Prise ajoutée aux Médias : « prise 1 »');
  assert.equal(arrivalNotice('voice', '/w/v.wav', (key, params) => `${key}|${params.name}`), 'workshop:media.voice.arrived|v');
});

test('N5 : un geste réussi ferme l’avertissement du geste précédent, jamais un refus émis pendant ce geste', () => {
  let visible = null;
  const notices = createWorkshopNoticeController({ show: (notice) => { visible = notice; }, hide: () => { visible = null; } });
  // Collage vide, puis M (repère posé) : l'avertissement se ferme.
  notices.announce('Rien à coller', 'warning');
  let mark = notices.mark();
  notices.settle(mark);
  assert.equal(visible, null);
  // Coupe refusée, puis coupe réussie.
  notices.announce('Rien à couper ici', 'warning');
  mark = notices.mark();
  notices.settle(mark);
  assert.equal(visible, null);
  // Avertissement « piste figée » émis pendant le geste qui réussit : il reste.
  notices.announce('Rien à coller', 'warning');
  mark = notices.mark();
  notices.announce('Piste figée', 'warning');
  notices.settle(mark);
  assert.equal(visible?.text, 'Piste figée');
  // Une création ou une information garde sa carte et sa durée.
  notices.announce('Extrait créé', 'success');
  notices.settle(notices.mark());
  assert.equal(visible?.text, 'Extrait créé');
  notices.announce('Annulé : coupe');
  notices.settle(notices.mark());
  assert.equal(visible?.text, 'Annulé : coupe');
  // Sans carte au début du geste, rien n'est fermé.
  notices.close();
  mark = notices.mark();
  assert.equal(mark, 0);
  notices.settle(mark);
  assert.equal(visible, null);
});
