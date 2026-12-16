import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { config } from './config.mjs';
import { createStepRoot } from './step-root.mjs';
import { launchApp } from './launch.mjs';
import {
  checkNotices, installNoticeOracle, noticeLimitMs, noticeVerdict, readNoticeOracle,
} from './notice-oracle.mjs';

// Page simulée : `evaluate` exécute la fonction dans Node, avec un document minimal posé en global.
function fakePage(t) {
  let now = 0;
  let tick = null;
  const state = { focused: true, hidden: false, modals: [], workshop: false, active: null };
  const stack = { getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, bottom: 300 }) };
  const cards = [];
  function card({ severity = 'success', title, detail = '', autoCloseMs = 6000, run = '1' }) {
    const attrs = { 'data-auto-close-ms': String(autoCloseMs), 'data-notice-run': run };
    const node = {
      hovered: false, rect: { left: 10, right: 390, top: 10, bottom: 60 },
      getAttribute: name => attrs[name] ?? null,
      setAttribute: (name, value) => { attrs[name] = value; },
      hasAttribute: name => name in attrs,
      querySelector: selector => selector.endsWith('__title') ? { textContent: node.title }
        : selector.endsWith('__detail') ? { textContent: node.detail } : null,
      classList: { contains: name => name === `notification-toast--${node.severity}` },
      matches: selector => selector === ':hover' && node.hovered,
      contains: other => other === node,
      closest: () => stack,
      getBoundingClientRect: () => node.rect,
      title, detail, severity,
    };
    cards.push(node);
    return node;
  }
  const document = {
    get hidden() { return state.hidden; },
    hasFocus: () => state.focused,
    get activeElement() { return state.active; },
    getElementById: () => stack,
    querySelector: selector => (selector === '.audio-workshop' && state.workshop ? {} : null),
    querySelectorAll: selector => selector.startsWith('.notification-toast--') ? cards.filter(c => !c.removed) : state.modals,
  };
  const saved = Object.fromEntries(['window', 'document', 'setInterval', 'clearInterval'].map(key => [key, globalThis[key]]));
  t.mock.method(performance, 'now', () => now);
  Object.assign(globalThis, {
    window: { innerWidth: 1000, innerHeight: 800 }, document,
    setInterval: fn => { tick = fn; return 1; }, clearInterval: () => { tick = null; },
  });
  t.after(() => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  } });
  const page = { evaluate: async (fn, arg) => fn(arg) };
  // Avance par pas de 500 ms, comme l'intervalle réel.
  const advance = ms => { for (let done = 0; done < ms; done += 500) { now += 500; tick?.(); } };
  return { page, state, card, advance, setNow: value => { now = value; } };
}

test('mesure : seul le temps de visibilité réelle compte (fenêtre, survol, focus, modale, zone visible)', async t => {
  const { page, state, card, advance } = fakePage(t);
  assert.equal(await installNoticeOracle(page), true);
  assert.equal(await installNoticeOracle(page), true, 'installation idempotente');
  const shown = card({ title: 'Extrait « Pluie » ajouté aux médias' });
  advance(500); // première vue : non comptée
  advance(3000);
  state.focused = false; advance(10_000); state.focused = true;
  shown.hovered = true; advance(10_000); shown.hovered = false;
  state.active = shown; advance(10_000); state.active = null;
  state.modals = [{ matches: () => false, contains: () => false, getAttribute: () => 'Préférences' }];
  advance(10_000);
  state.modals = [];
  shown.rect = { left: 10, right: 390, top: 400, bottom: 450 }; advance(10_000);
  shown.rect = { left: 10, right: 390, top: 10, bottom: 60 };
  advance(2000); // reprise : le premier intervalle n'est pas compté
  const reading = await readNoticeOracle(page);
  assert.equal(reading.measured, true);
  assert.equal(reading.cards.length, 1);
  assert.equal(reading.cards[0].visibleMs, 4500);
  assert.equal(noticeVerdict([reading]).ok, true);
  advance(4000);
  const late = await readNoticeOracle(page);
  assert.equal(late.cards[0].visibleMs, 8500);
  assert.equal(late.cards[0].surface, 'fenêtre principale');
  assert.equal(noticeVerdict([late]).ok, false);
});

test('mesure : l’atelier ne suspend pas ; un nouveau compte (même texte) et une carte retirée sont distingués', async t => {
  const { page, state, card, advance } = fakePage(t);
  await installNoticeOracle(page);
  state.modals = [{ matches: () => false, contains: node => node === 'workshop', getAttribute: () => null }];
  // La modale de l'atelier le contient : pas de suspension.
  globalThis.document.querySelector = selector => (selector === '.audio-workshop' ? 'workshop' : null);
  const notice = card({ severity: 'info', title: 'Annulé : coupe', autoCloseMs: 4000 });
  advance(500);
  advance(4000);
  notice.setAttribute('data-notice-run', '2');
  advance(500);
  advance(4000);
  notice.removed = true;
  advance(500);
  const { cards } = await readNoticeOracle(page);
  assert.deepEqual(cards.map(c => [c.visibleMs, c.open, c.surface, c.autoCloseMs]), [
    [4000, false, 'atelier', 4000], [4000, false, 'atelier', 4000],
  ]);
  assert.equal(noticeVerdict([{ measured: true, cards }]).ok, true);
});

test('mesure : des reprises répétées après pause ne créditent rien de plus que le temps actif', async t => {
  const { page, card, advance } = fakePage(t);
  await installNoticeOracle(page);
  const shown = card({ title: 'Prise enregistrée' });
  advance(500); // première vue
  // 20 cycles : 500 ms survolée, 500 ms libre. Temps réellement actif entre deux relevés actifs : nul.
  for (let cycle = 0; cycle < 20; cycle += 1) {
    shown.hovered = true; advance(500);
    shown.hovered = false; advance(500);
  }
  const reading = await readNoticeOracle(page);
  assert.equal(reading.cards[0].visibleMs, 0, 'chaque reprise ne doit pas ajouter un tick entier');
  assert.equal(noticeVerdict([reading]).ok, true);
});

test('session : cartes vues mais fenêtre jamais focalisée = non concluant, jamais OK', async t => {
  const { page, state, card, advance } = fakePage(t);
  state.focused = false;
  await installNoticeOracle(page);
  card({ title: 'Son créé : pluie.flac' });
  advance(30_000);
  const reading = await readNoticeOracle(page);
  assert.deepEqual([reading.measured, reading.activeMs, reading.cards[0].visibleMs], [true, 0, 0]);
  const verdict = noticeVerdict([reading]);
  assert.equal(verdict.ok, null);
  assert.equal(verdict.unmeasured.length, 1);
  // Fenêtre active une partie de la session : mesure réelle.
  state.focused = true; advance(2000);
  const later = await readNoticeOracle(page);
  assert.equal(later.activeMs, 1500);
  assert.equal(noticeVerdict([later]).ok, true);
  // Aucune carte vue : rien à juger, OK même sans temps actif ; carte à fermeture manuelle seule : idem.
  assert.equal(noticeVerdict([{ measured: true, activeMs: 0, cards: [] }]).ok, true);
  assert.equal(noticeVerdict([{ measured: true, activeMs: 0, cards: [{ autoCloseMs: -1, visibleMs: 0 }] }]).ok, true);
});

test('limites : 8 s par défaut, durée déclarée + 2 s si plus longue, fermeture manuelle non jugée', () => {
  assert.equal(noticeLimitMs({ autoCloseMs: 6000 }), 8000);
  assert.equal(noticeLimitMs({ autoCloseMs: 4000 }), 8000);
  assert.equal(noticeLimitMs({ autoCloseMs: 10_000 }), 12_000);
  assert.equal(noticeLimitMs({ autoCloseMs: null }), 8000, 'attribut absent : limite commune');
  assert.equal(noticeLimitMs({ autoCloseMs: -1 }), null);
  const cards = [
    { text: 'Modification multiple appliquée', severity: 'success', surface: 'catalogue', autoCloseMs: 10_000, visibleMs: 11_000 },
    { text: 'Nouvelle version disponible', severity: 'info', surface: 'fenêtre principale', autoCloseMs: -1, visibleMs: 60_000 },
  ];
  assert.equal(noticeVerdict([{ measured: true, cards }]).ok, true);
});

test('verdict : KO nommé (texte, surface, durée) ; mesure impossible = null, jamais false', () => {
  const checks = [];
  const ctx = { check: (label, ok, detail) => checks.push({ label, ok, detail }) };
  const offender = { text: 'Son créé : pluie.flac', severity: 'success', surface: 'médiathèque', autoCloseMs: null, visibleMs: 14_200, open: true };
  checkNotices(ctx, [{ measured: true, cards: [offender] }, { measured: false, error: 'page fermée' }], { label: 'étape' });
  checkNotices(ctx, [{ measured: false, error: 'observation non installée' }], { label: 'étape' });
  checkNotices(ctx, [], { label: 'étape' });
  checkNotices(ctx, [{ measured: true, cards: [] }], { label: 'étape' });
  assert.deepEqual(checks.map(c => c.ok), [false, null, null, true]);
  assert.equal(checks[0].label, 'étape : « Son créé : pluie.flac » (success, médiathèque, 14.2 s > 8 s)');
  assert.deepEqual(checks[0].detail.offenders[0], { text: 'Son créé : pluie.flac', surface: 'médiathèque', severity: 'success', visibleMs: 14_200, limitMs: 8000, open: true });
  assert.equal(checks[1].label, 'étape : non mesuré');
});

test('outillage défaillant : aucune exception, relevé non concluant', async () => {
  assert.equal(await installNoticeOracle({}), false);
  assert.equal(await installNoticeOracle({ evaluate: async () => { throw new Error('cible fermée'); } }), false);
  assert.deepEqual(await readNoticeOracle({}, { installed: false }), { measured: false, error: 'observation non installée' });
  const lost = await readNoticeOracle({ evaluate: async () => null });
  assert.equal(lost.measured, false);
  const slow = await readNoticeOracle({ evaluate: () => new Promise(() => {}) }, { timeoutMs: 20 });
  assert.deepEqual(slow, { measured: false, error: 'délai 20 ms dépassé' });
});

test('harnais commun : chaque étape porte le contrôle ; une carte restée fait échouer l’étape, une page muette non', async t => {
  t.mock.method(console, 'log', () => {});
  const artifacts = resolve('e2e/artifacts');
  mkdirSync(artifacts, { recursive: true });
  const workDir = mkdtempSync(join(artifacts, 'notice-oracle-'));
  const oldWorkDir = config.workDir;
  config.workDir = workDir;
  t.after(() => { config.workDir = oldWorkDir; rmSync(workDir, { recursive: true, force: true }); });
  const checks = [];
  const ctx = { name: 'cartes', runDir: workDir, provenance: {}, steps: checks,
    dir: (...parts) => join(workDir, 'runs', ...parts),
    check(label, ok, detail) { checks.push({ label, ok, detail }); },
    shot: async () => {},
  };
  const root = join(workDir, 'recette');
  mkdirSync(root);
  const stale = { text: 'Son créé : pluie.flac', severity: 'success', surface: 'fenêtre principale', autoCloseMs: 6000, visibleMs: 30_000, open: true };
  const pages = [
    { evaluate: async fn => (fn.name === 'installInPage' ? true : { activeMs: 1000, cards: [] }) },
    { evaluate: async fn => (fn.name === 'installInPage' ? true : { activeMs: 30_000, cards: [stale] }) },
    {},
  ];
  const harness = createStepRoot(ctx, { name: ctx.name, root, folders: ['projet', 'workspace'],
    launch: options => launchApp({ ...options, waitReady: false }, { launch: async () => ({
      page: { locator: () => ({ count: async () => 0 }), addLocatorHandler: async () => {}, ...pages.shift() },
      events: { all: () => [], ipc: () => [], setStep() {} }, stop: async () => {},
    }) }) });
  const result = await harness.run([
    harness.step('propre', null, async () => {}),
    harness.step('restee', null, async () => {}),
    harness.step('muette', null, async () => {}),
  ], ['--fresh']);
  const notices = checks.filter(c => c.label.includes('cartes success/info'));
  assert.deepEqual(notices.map(c => [c.label.split(' : ')[0], c.ok]), [['propre', true], ['restee', false], ['muette', null]]);
  assert.match(notices[1].label, /« Son créé : pluie\.flac » \(success, fenêtre principale, 30\.0 s > 8 s\)/);
  assert.deepEqual(result.done, ['propre', 'muette']);
  assert.deepEqual(result.failed, ['restee']);
});

test('harnais et launchApp : deux sessions, un seul contrôle par étape et aucun relevé doublé', async t => {
  t.mock.method(console, 'log', () => {});
  const artifacts = resolve('e2e/artifacts');
  mkdirSync(artifacts, { recursive: true });
  const workDir = mkdtempSync(join(artifacts, 'notice-relaunch-'));
  const previous = config.workDir;
  config.workDir = workDir;
  t.after(() => { config.workDir = previous; rmSync(workDir, { recursive: true, force: true }); });
  const checks = [], calls = [];
  const ctx = { name: 'relances', runDir: workDir, provenance: {}, steps: checks,
    dir: (...parts) => join(workDir, ...parts), shot: async () => {},
    check(label, ok, detail) { checks.push({ label, ok, detail }); },
  };
  const root = join(workDir, 'recette');
  mkdirSync(root);
  let sequence = 0;
  const harness = createStepRoot(ctx, { name: ctx.name, root, folders: ['workspace'],
    launch: options => launchApp({ ...options, waitReady: false }, { noticeContext: ctx, launch: async () => {
      const session = ++sequence;
      return { page: {
        locator: () => ({ count: async () => 0 }), addLocatorHandler: async () => {},
        evaluate: async fn => {
          calls.push([session, fn.name]);
          return fn.name === 'installInPage' ? true : { activeMs: 1000, cards: [] };
        },
      }, events: { all: () => [], ipc: () => [], setStep() {} }, stop: async () => { calls.push([session, 'stop']); } };
    } }),
  });
  await harness.run([harness.step('rouvrir', null, async () => {
    await harness.stop();
    await harness.relaunch({ fresh: false, label: 'rouvrir' });
  })], ['--fresh']);
  assert.deepEqual(calls, [[1, 'installInPage'], [1, 'readInPage'], [1, 'stop'],
    [2, 'installInPage'], [2, 'readInPage'], [2, 'stop']]);
  const notices = checks.filter(check => check.label.includes('cartes success/info'));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].label, 'rouvrir : cartes success/info fermées seules (8 s réelles)');
  assert.equal(notices[0].ok, true);
  assert.equal(notices[0].detail.sessions, 2);
});
