import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { compareTraces, runTrace } from './simulator.mjs';

const state = (title = '01') => ({
  title, sub: 'Couverture', hasImage: true, okDisabled: false,
  homeDisabled: true, playbackVisible: true, duration: '0:10',
});
const trace = (before = state(), after = state('Histoire')) => ({
  steps: [{ before, after, requested: 'ok', executed: 'ok' }], stuckAt: null,
});

test('parité : divergence initiale seule 01 / 7+]01 détectée avant tout geste', () => {
  const result = compareTraces(trace(), trace(state('7+]01')));
  assert.equal(result.identical, false);
  assert.deepEqual(result.firstDivergence, { index: -1, field: 'title', a: '01', b: '7+]01' });
});

test('parité : tous les champs de navigation initiaux sont comparés', () => {
  for (const [field, value] of Object.entries({
    sub: 'Menu', hasImage: false, okDisabled: true, homeDisabled: false, playbackVisible: false,
  })) {
    const result = compareTraces(trace(), trace({ ...state(), [field]: value }));
    assert.equal(result.identical, false, field);
    assert.equal(result.firstDivergence.index, -1, field);
    assert.equal(result.firstDivergence.field, field);
  }
});

test('parité : états identiques acceptés, divergence après geste toujours indexée 0', () => {
  assert.equal(compareTraces(trace(), trace()).identical, true);
  const result = compareTraces(trace(), trace(state(), state('Autre histoire')));
  assert.equal(result.identical, false);
  assert.equal(result.firstDivergence.index, 0);
});

test('parité : durée initiale informative, longueur toujours bloquante', () => {
  const result = compareTraces(trace(), trace({ ...state(), duration: '0:13' }));
  assert.equal(result.identical, true);
  assert.deepEqual(result.durationGaps, [{ index: -1, title: '01', a: '0:10', b: '0:13' }]);
  const shortened = compareTraces(trace(), { steps: [] });
  assert.equal(shortened.identical, false);
  assert.equal(shortened.firstDivergence.field, 'longueur');
});

// Page factice avec horloge virtuelle : le même callback evaluate que dans
// Playwright lit les seuls attributs du contrat produit.
function autoplayPage(duration, { autoplay = true, neverEnds = false, transitionDelay = 100, silent = false, openingDelay = 0, provisionalDuration = null, correctionAt = 800, currentTime = 0, okDisabled = false } = {}) {
  let time = 0;
  let entered = null;
  let stageId = 'Couverture';
  const listeners = new Set(); // Attentes historiques : aucune écoute du transport.
  const clicks = [];
  const autoplayWaits = [];
  let waitStarted = null;
  const element = {
    dataset: {},
    getAttribute(name) {
      return this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] ?? null;
    },
  };
  function sync() {
    const question = stageId === 'Question';
    const ready = question && time >= entered + openingDelay;
    element.dataset = {
      stageKey: stageId + '||',
      autoAdvance: question && autoplay ? (silent ? 'silent' : 'audio') : 'none',
      ...(ready && !silent ? {
        audioDurationMs: String((provisionalDuration !== null && time < entered + correctionAt ? provisionalDuration : duration) * 1000),
        audioPositionMs: String(currentTime * 1000),
      } : {}),
    };
  }
  function advance(ms) {
    time += ms;
    // L'erreur rendant l'écran muet survient au début du sondage du harnais.
    if (entered !== null && !neverEnds && autoplay && stageId === 'Question'
      && time >= (silent ? (waitStarted ?? Infinity) + 300 : entered + openingDelay + duration * 1000 + transitionDelay)) {
      stageId = 'Titre 1';
    }
    sync();
  }
  sync();
  const format = seconds => `0:${String(Math.floor(seconds)).padStart(2, '0')}`;
  function locator(selector = '') {
    return {
      first() { return this; },
      locator, filter() { return this; },
      waitFor: async () => {},
      count: async () => selector.includes('playback') ? Number(stageId === 'Question' && !silent) : 1,
      innerText: async () => selector.includes('title') ? stageId : '—',
      isDisabled: async () => selector.includes('btn-ok') && stageId === 'Question' && okDisabled,
      allInnerTexts: async () => [format((time - entered) / 1000), format(duration)],
      evaluate: async (fn, autoWaitMs) => {
        if (selector.includes('story-img')) return fn({ tagName: 'DIV' });
        waitStarted = time;
        const result = await runInNewContext(`(${fn.toString()})(element, autoWaitMs)`, {
          element, autoWaitMs, Map, Date: { now: () => time },
          setTimeout: (resolve, ms) => { advance(ms); resolve(); },
        });
        autoplayWaits.push(time - waitStarted);
        return result;
      },
      click: async () => {
        clicks.push({ stageId, time });
        if (selector.includes('lunii-buttons button')) stageId = 'Couverture';
        else if (stageId === 'Couverture') {
          stageId = 'Question'; entered = time;
        } else if (stageId === 'Titre 1') stageId = 'Titre 2';
        sync();
      },
    };
  }
  return { locator, waitForTimeout: async ms => advance(ms), clicks,
    clock: () => time, waitStarted: () => waitStarted, listeners, autoplayWaits };
}

test('parité : fins réelles 1,7 s / 2,6 s puis right, right sur le même écran', async () => {
  const a = autoplayPage(1.7);
  const b = autoplayPage(2.6);
  const script = ['right', 'right', 'right']; // entrée Question puis les deux gestes du diagnostic
  const ta = await runTrace(a, script);
  const tb = await runTrace(b, script);
  assert.equal(compareTraces(ta, tb).identical, true);
  for (const [page, duration] of [[a, 1700], [b, 2600]]) {
    assert.equal(page.clicks[1].stageId, 'Titre 1');
    const elapsed = page.clicks[1].time - page.clicks[0].time;
    assert.ok(elapsed >= duration + 100, 'attendre aussi la transition après ended');
    assert.ok(elapsed < duration + 1000, 'durée + 1 s est une borne, pas une attente fixe');
    assert.equal(page.listeners.size, 0);
  }
});

test('parité : autoplay absent détecté dans before avant un geste qui rejoint le même écran', async () => {
  const ta = await runTrace(autoplayPage(1.7), ['right', 'right', 'right']);
  const tb = await runTrace(autoplayPage(2.6, { autoplay: false }), ['right', 'right', 'right']);
  const result = compareTraces(ta, tb);
  assert.equal(result.identical, false);
  assert.equal(result.firstDivergence.index, 1);
  assert.equal(result.firstDivergence.phase, 'before');
  assert.equal(result.firstDivergence.field, 'title');
  // Isoler le signal before même si les états après geste sont identiques.
  tb.steps.forEach((step, i) => { step.after = ta.steps[i].after; });
  assert.equal(compareTraces(ta, tb).firstDivergence.phase, 'before');
});

test('parité : son sans fin échoue à la borne nommée, sans jouer le geste suivant', async () => {
  const page = autoplayPage(1.7, { neverEnds: true });
  await assert.rejects(runTrace(page, ['right', 'right']), /AUTOPLAY_TIMEOUT.*durée \+ 1 s/);
  assert.equal(page.clock(), page.waitStarted() + 2700);
  assert.equal(page.clicks.length, 1);
  assert.equal(page.listeners.size, 0);
});

test('parité : contre-épreuve décalée d’un pas toujours divergente', async () => {
  const a = await runTrace(autoplayPage(1.7), ['right', 'right', 'right']);
  const b = await runTrace(autoplayPage(2.6), ['right', 'right', 'right', 'right']);
  assert.equal(compareTraces(a, b).identical, false);
});

test('parité : sous-titre before comparé même si les états après restent identiques', () => {
  const a = { steps: [trace().steps[0], trace().steps[0]] };
  const b = { steps: [trace().steps[0], trace({ ...state(), sub: 'Autre option' }).steps[0]] };
  assert.deepEqual(compareTraces(a, b).firstDivergence, {
    index: 1, phase: 'before', field: 'sub', a: 'Couverture', b: 'Autre option',
  });
});

test('parité : histoire autoplay de 30 s sans attente de fin, puis Maison après attente bornée', async (t) => {
  const page = autoplayPage(30, { okDisabled: true });
  t.mock.method(Date, 'now', page.clock);
  const trace = await runTrace(page, ['right', 'ok'], { autoWaitMs: 1200 });
  assert.deepEqual(page.autoplayWaits, [0]);
  assert.equal(trace.stuckAt, null);
  assert.equal(trace.steps[1].before.title, 'Question');
  assert.equal(trace.steps[1].executed, 'ok→bloqué, Maison de secours (histoire longue présumée)');
  assert.equal(trace.steps[1].after.title, 'Couverture');
  assert.equal(page.clicks.length, 2);
  assert.equal(page.clicks[1].stageId, 'Question');
  assert.equal(page.clicks[1].time - page.waitStarted(), 1200);
  assert.ok(page.clicks[1].time < 30_000);
  assert.equal(page.listeners.size, 0);
});

test('parité : durée égale au seuil attend, borne calculée sur le temps restant', async () => {
  const page = autoplayPage(1.7, { neverEnds: true, currentTime: 1.2 });
  await assert.rejects(runTrace(page, ['right', 'right'], { autoWaitMs: 1700 }), /AUTOPLAY_TIMEOUT/);
  assert.equal(page.clock(), page.waitStarted() + 1500);
  assert.equal(page.clicks.length, 1);
  assert.equal(page.listeners.size, 0);
});

test('parité : seuil personnalisé inférieur à la durée laisse jouer le geste sans attente', async () => {
  const page = autoplayPage(2.6);
  const trace = await runTrace(page, ['right', 'right'], { autoWaitMs: 1700 });
  assert.deepEqual(page.autoplayWaits, [0]);
  assert.equal(trace.steps[1].before.title, 'Question');
  assert.equal(page.clicks[1].stageId, 'Question');
});


test('autoplay muet : attend la transition sans exception', async () => {
  const page = autoplayPage(0, { silent: true });
  await runTrace(page, ['right', 'right'], { settleMs: 0 });
  assert.equal(page.clicks[1].stageId, 'Titre 1');
  assert.ok(page.autoplayWaits[0] > 0);
  assert.equal(page.autoplayWaits[0], 300);
});

test('autoplay muet sans transition : borne 300 ms + 1 s', async () => {
  const page = autoplayPage(0, { silent: true, neverEnds: true });
  await assert.rejects(runTrace(page, ['right', 'right']), /AUTOPLAY_TIMEOUT/);
  assert.equal(page.clock(), page.waitStarted() + 1300);
  assert.equal(page.clicks.length, 1);
});

test('durée corrigée : attente plafonnée à autoWaitMs + 2 s', async () => {
  const page = autoplayPage(1.7, { provisionalDuration: 1, correctionAt: 1800, neverEnds: true });
  await assert.rejects(runTrace(page, ['right', 'right'], { autoWaitMs: 1700 }), /AUTOPLAY_TIMEOUT/);
  assert.equal(page.clock(), page.waitStarted() + 3700);
});

test('ouverture native à 800 ms : attend la durée puis la transition', async () => {
  const page = autoplayPage(1.7, { openingDelay: 800 });
  await runTrace(page, ['right', 'right'], { settleMs: 0 });
  assert.equal(page.clicks[1].stageId, 'Titre 1');
  assert.ok(page.clicks[1].time >= page.clicks[0].time + 2600);
});

test('ouverture absente : état indisponible seulement après 5 s', async () => {
  const page = autoplayPage(1.7, { openingDelay: Infinity });
  await assert.rejects(runTrace(page, ['right', 'right']), /AUTOPLAY_STATE_UNAVAILABLE/);
  assert.equal(page.clock(), page.waitStarted() + 5000);
  assert.equal(page.clicks.length, 1);
});

test('durée provisoire 1 s corrigée à 1,7 s : recalcule la borne', async () => {
  const page = autoplayPage(1.7, { provisionalDuration: 1, correctionAt: 1600, transitionDelay: 1000 });
  await runTrace(page, ['right', 'right'], { settleMs: 0 });
  assert.equal(page.clicks[1].stageId, 'Titre 1');
  assert.ok(page.clicks[1].time >= page.clicks[0].time + 2700);
});

test('garde source : aucune lecture de fibre dans simulator.mjs', async () => {
  const source = await readFile(new URL('./simulator.mjs', import.meta.url), 'utf8');
  assert.ok(!source.includes('__reactFiber'));
});
