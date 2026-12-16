import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { checkNoIpcErrors, saveAndWait, waitSaved } from './strict-oracles.mjs';

function fixture(t) {
  const base = join(import.meta.dirname, '..', 'artifacts', 'strict-oracles-tests');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'project.mbah');
  return file;
}

function fakePage(state = {}) {
  let cycles = 0;
  const page = {
    get cycles() { return cycles; },
    locator(selector) {
      if (selector === '.chrome-titlebar-status.is-failed') cycles++;
      let textFilter = null;
      return {
        filter({ hasText }) { textFilter = hasText; return this; },
        async count() {
          if (selector.includes('[role=')) return state.dialog?.includes(textFilter) ? 1 : 0;
          return Number(Boolean(state[selector]));
        },
        async innerText() { return selector.includes('[role=') ? state.dialog : state[selector]; },
      };
    },
  };
  return page;
}

const saved = { '.chrome-titlebar-status.is-saved': true };

test('waitSaved : succès après écriture réelle, progression terminée et titre propre', async t => {
  const file = fixture(t);
  writeFileSync(file, 'avant');
  utimesSync(file, new Date(0), new Date(0));
  const before = statSync(file).mtimeMs;
  const state = { ...saved, '.save-progress-box': true };
  const page = fakePage(state);
  const timer = setTimeout(() => {
    writeFileSync(file, 'après');
    state['.save-progress-box'] = false;
  }, 15);
  t.after(() => clearTimeout(timer));
  assert.deepEqual(await waitSaved(page, file, { before, timeout: 1000, poll: 5 }), {
    mtimeMs: statSync(file).mtimeMs, size: statSync(file).size,
  });
});

test('waitSaved : is-failed prime sur un fichier changé, avant deux cycles', async t => {
  const file = fixture(t);
  writeFileSync(file, 'avant');
  utimesSync(file, new Date(0), new Date(0));
  const before = statSync(file).mtimeMs;
  writeFileSync(file, 'écrit malgré échec');
  assert.notEqual(statSync(file).mtimeMs, before);
  const page = fakePage({ ...saved, '.chrome-titlebar-status.is-failed': 'Échec enregistrement' });
  await assert.rejects(waitSaved(page, file, { before, poll: 100 }), /SAVE_FAILED: Échec enregistrement/);
  assert.ok(page.cycles < 2);
});

test('waitSaved : dialogue Enregistrement impossible, rejet immédiat', async t => {
  const page = fakePage({ dialog: 'Enregistrement impossible : disque plein' });
  await assert.rejects(waitSaved(page, fixture(t), { before: null }), /SAVE_FAILED: Enregistrement impossible : disque plein/);
  assert.equal(page.cycles, 1);
});

test('waitSaved : date inchangée, SAVE_TIMEOUT avec dernier état', async t => {
  const file = fixture(t);
  writeFileSync(file, 'inchangé');
  await assert.rejects(waitSaved(fakePage(saved), file, {
    before: statSync(file).mtimeMs, timeout: 20, poll: 5,
  }), /SAVE_TIMEOUT: .*"mtimeMs".*"saved":1/);
});

test('waitSaved : is-dirty persistant, SAVE_TIMEOUT malgré écriture', async t => {
  const file = fixture(t);
  writeFileSync(file, 'écrit');
  await assert.rejects(waitSaved(fakePage({ ...saved, '.chrome-titlebar-status.is-dirty': true }), file, {
    before: null, timeout: 20, poll: 5,
  }), /SAVE_TIMEOUT: .*"dirty":1/);
});

test('waitSaved : fichier absent ou vide, aucun succès', async t => {
  const file = fixture(t);
  await assert.rejects(waitSaved(fakePage(saved), file, { before: null, timeout: 0 }), /SAVE_TIMEOUT: .*"file":null/);
  writeFileSync(file, '');
  await assert.rejects(waitSaved(fakePage(saved), file, { before: null, timeout: 0 }), /SAVE_TIMEOUT: .*"size":0/);
});

test('saveAndWait : première sauvegarde, sauvegarde existante et Enregistrer sous', async t => {
  for (const mode of ['first', 'existing', 'as']) {
    const file = fixture(t);
    if (mode !== 'first') {
      writeFileSync(file, 'avant');
      utimesSync(file, new Date(0), new Date(0));
    }
    const calls = [];
    const page = fakePage(saved);
    page.evaluate = async (_fn, args) => calls.push(args);
    page.keyboard = { async press(shortcut) { calls.push(shortcut); writeFileSync(file, 'sauvé'); } };
    page.getByRole = () => ({ first: () => ({ waitFor: async () => { throw new Error('pas de demande'); } }) });
    const result = await saveAndWait(page, file, { first: mode === 'first', as: mode === 'as', timeout: 100 });
    assert.ok(result.size > 0);
    assert.deepEqual(calls, mode === 'existing' ? ['Control+s']
      : [['save', file], mode === 'as' ? 'Control+Shift+s' : 'Control+s']);
  }
});

test('waitSaved : progression persistante empêche le succès malgré fichier changé et is-saved', async t => {
  const file = fixture(t);
  writeFileSync(file, 'écrit');
  await assert.rejects(waitSaved(fakePage({ ...saved, '.save-progress-box': true }), file, {
    before: null, timeout: 0,
  }), /SAVE_TIMEOUT: .*"progress":1/);
});

test('waitSaved : is-saved absent empêche le succès malgré fichier changé et progression absente', async t => {
  const file = fixture(t);
  writeFileSync(file, 'écrit');
  await assert.rejects(waitSaved(fakePage(), file, { before: null, timeout: 0 }), /SAVE_TIMEOUT: .*"saved":0/);
});

test('saveAndWait : first obligatoire, erreur avant toute interaction', async () => {
  for (const options of [undefined, {}, { first: null }, { first: 'true' }]) {
    await assert.rejects(saveAndWait({}, 'inutilisé.mbah', options), /first doit être un booléen explicite/);
  }
});

test('saveAndWait : first explicite, indépendant de la présence du fichier', async t => {
  for (const first of [true, false]) {
    const file = fixture(t), calls = [];
    if (first) {
      writeFileSync(file, 'rejeu');
      utimesSync(file, new Date(0), new Date(0));
    }
    const page = fakePage(saved);
    page.evaluate = async (_fn, args) => calls.push(args);
    page.keyboard = { async press(shortcut) { calls.push(shortcut); writeFileSync(file, 'sauvé'); } };
    page.getByRole = () => ({ first: () => ({ waitFor: async () => { throw new Error('pas de demande'); } }) });
    await saveAndWait(page, file, { first, timeout: 100 });
    assert.deepEqual(calls, first ? [['save', file], 'Control+s'] : ['Control+s']);
  }
});

test('saveAndWait : nouvel essai réussi après is-failed hérité du précédent enregistrement', async t => {
  const file = fixture(t), state = { '.chrome-titlebar-status.is-failed': 'Échec précédent' };
  const page = fakePage(state);
  let timer;
  t.after(() => clearTimeout(timer));
  page.keyboard = { async press() {
    timer = setTimeout(() => {
      state['.chrome-titlebar-status.is-failed'] = false;
      state['.chrome-titlebar-status.is-saved'] = true;
      writeFileSync(file, 'réessai réussi');
    }, 15);
  } };
  page.getByRole = () => ({ first: () => ({ waitFor: async () => { throw new Error('pas de demande'); } }) });
  assert.ok((await saveAndWait(page, file, { first: false, timeout: 1000 })).size > 0);
});

test('waitSaved : is-failed réapparu après disparition de l’échec hérité est un nouvel échec', async t => {
  const file = fixture(t), state = { '.chrome-titlebar-status.is-failed': false };
  const timer = setTimeout(() => { state['.chrome-titlebar-status.is-failed'] = 'Nouvel échec'; }, 15);
  t.after(() => clearTimeout(timer));
  await assert.rejects(waitSaved(fakePage(state), file, { before: null, failedBefore: true, timeout: 1000, poll: 5 }),
    /SAVE_FAILED: Nouvel échec/);
});

function check(events, options) {
  const calls = [];
  const ok = checkNoIpcErrors({ check: (...args) => calls.push(args) }, { all: () => events }, options);
  assert.equal(calls.length, 1);
  return { ok, call: calls[0] };
}

const ipc = { kind: 'ipc.error', cmd: 'save_project', text: 'disque plein', step: 'save' };
const allow = [{ cmd: ipc.cmd, text: /disque plein/g, reason: 'refus attendu du disque plein' }];

test('checkNoIpcErrors : erreur admise et motivée', () => {
  assert.deepEqual(check([ipc, ipc], { allow }), {
    ok: true, call: ['aucune ipc.error hors liste blanche', true, {
      unexpected: [], allowed: [0, 1].map(() => ({ cmd: ipc.cmd, reason: allow[0].reason })),
    }],
  });
});

test('checkNoIpcErrors : erreur non admise, détail complet', () => {
  const other = { ...ipc, text: 'autre erreur' };
  assert.deepEqual(check([other], { allow, label: 'IPC' }), {
    ok: false, call: ['IPC', false, { unexpected: [other], allowed: [] }],
  });
  assert.equal(check([ipc], { allow: [{ cmd: 'autre', reason: 'autre commande' }] }).ok, false);
});

test('checkNoIpcErrors : entrée sans motif, TypeError avant tout check', () => {
  for (const reason of [undefined, '', '  ']) {
    assert.throws(() => check([], { allow: [{ cmd: ipc.cmd, reason }] }), TypeError);
  }
});

test('checkNoIpcErrors : filtre step, et seuls les ipc.error comptent', () => {
  assert.equal(check([ipc, { ...ipc, kind: 'console.error', step: 'open' }], { step: 'open' }).ok, true);
  assert.equal(check([ipc], { step: 'save' }).ok, false);
  assert.equal(check([ipc], { allow: [{ cmd: ipc.cmd, reason: 'refus prévu' }] }).ok, true);
});
