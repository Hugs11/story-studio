import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { compareCaptures, recordKey, loadExpectations } from './compare.mjs';
import { ffmpegGoneAfter } from './memory.mjs';
import { executeSteps, makeDecide } from './steps.mjs';
import { attributionSteps, attributionSummary } from './seance-plan.mjs';
import { runPairs } from './paired.mjs';
import { summarizeMenuTrace } from './menu-inventory.mjs';

const capture = row => new Map([[recordKey(row), row]]);
test('B1 seuls les nouveaux avis du code attendu sont permis, pour c et t', () => {
  const rules = loadExpectations(new URL('./ecarts-attendus/E4-4.json', import.meta.url));
  for (const prefix of ['c', 't']) {
    const ref = { input: `${prefix}:x`, route: 'agregat', role: 'included', notices: [{ code: 'OLD', value: 1 }] };
    const added = { code: 'AUDIO_INCLUDED_PACK_CONVERTED', count: 1 };
    const compare = notices => compareCaptures(capture(ref), capture({ ...ref, notices }), rules.filter(r => r.input === `${prefix}:*`));
    assert.equal(compare([...ref.notices, added]).ok, true);
    for (const notices of [[...ref.notices, { code: 'WRONG' }], [{ code: 'OLD', value: 2 }, added], [added], [], [...ref.notices, added, { code: 'WRONG' }]]) {
      assert.equal(compare(notices).ok, false, JSON.stringify(notices));
    }
    const old = { ...ref, notices: [added] };
    assert.equal(compareCaptures(capture(old), capture({ ...old, notices: [{ ...added, count: 2 }] }), rules).ok, false);
  }
});
test('B2 une reprise enfant invalide le premier zero', () => {
  const samples = [1, 0, 1, 0].map((ffmpegCount, i) => ({ at: [1000, 1050, 1100, 1650][i], ffmpegCount }));
  assert.equal(ffmpegGoneAfter(samples, 1000).goneMs, 650);
  assert.equal(ffmpegGoneAfter(samples.slice(0, 3), 1000).goneMs, null);
});
test('B3 identite verifiee avant only et redo, refus sans ecrasement', async () => {
  // Absent d'un clone où rien n'a encore été compilé.
  mkdirSync(resolve('src-tauri/target'), { recursive: true });
  const dir = mkdtempSync(join(resolve('src-tauri/target'), 'identity-review-'));
  try {
    const binary = join(dir, 'head');
    const reference = join(dir, 'reference');
    const ffmpeg = join(dir, 'ffmpeg');
    writeFileSync(binary, 'head'); writeFileSync(reference, 'reference'); writeFileSync(ffmpeg, 'ffmpeg');
    const state = {};
    const ctx = { binary, referenceBinary: reference, ffmpeg, state, timeouts: {}, smoke: true };
    const steps = attributionSteps(ctx);
    const preflight = steps[0];
    let calls = 0;
    const probe = { name: 'probe', timeoutMin: 1, run: async () => { calls++; return {}; } };
    const save = () => {};
    await executeSteps([preflight, probe], { state, save, only: 'probe' });
    assert.equal(calls, 1);
    const original = structuredClone(state.build);
    for (const file of [binary, reference, ffmpeg]) {
      const before = readFileSync(file); writeFileSync(file, 'changed');
      for (const options of [{ only: 'probe' }, { redo: new Set(['probe']) }, {}]) {
        await assert.rejects(executeSteps([preflight, probe], { state, save, ...options }), /campaign/);
        assert.deepEqual(state.build, original);
        assert.equal(calls, 1);
      }
      writeFileSync(file, before);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('expiration conserve chaque paire et les IC, y compris redo', async () => {
  const state = {};
  const saved = [];
  const step = { name: 'bench:menus-hmoins-hplus', timeoutMin: 0.001, run: async signal => {
    return runPairs(async (_, i) => {
      if (i === 2) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      if (signal.aborted) throw new Error('aborted');
      return { a: 100, b: 101, warmA: 90, warmB: 91 };
    }, makeDecide({}, true), { min: 10, max: 10, onPair: (pairs, result) => signal.checkpoint({ raw: [...pairs], result }) });
  } };
  for (const redo of [new Set(), new Set([step.name])]) {
    await executeSteps([step], { state, redo, save: () => saved.push(structuredClone(state)) });
    assert.equal(state[step.name].status, 'failed');
    assert.equal(state[step.name].result.raw.length, 2);
    assert.equal(state[step.name].result.result.cold.n, 2);
    const text = attributionSummary(state);
    assert.match(text, /incomplet/);
    assert.match(text, /IC95/);
    assert.match(text, /co\u00fbt global du d\u00e9tecteur \(mono et st\u00e9r\u00e9o\)/);
  }
  assert.ok(saved.some(s => s[step.name]?.result?.raw.length === 1));
});
test('I2 aucune comptabilite de hachages internes inventee', () => {
  const report = summarizeMenuTrace([], [{ sha256: 'a', bytes: 10 }], [{ sha256: 'a', size: 8 }]);
  assert.equal(report.contents[0].hashedSourceBytes, undefined);
  assert.equal(report.contents[0].hashedOutputBytes, undefined);
  assert.match(report.fold, /non observable/);
  assert.match(report.engineHashes, /non observables/);
});
test('I2 un plan Fold effectivement applique est releve par contenu', () => {
  const report = summarizeMenuTrace([
    { input: 'w/snapshots/a', sha256: 'a', success: true, args: ['-af', 'pan=mono|c0=0.5*c0-0.5*c1,ebur128'], stderr: '' },
  ], [{ sha256: 'a', bytes: 10 }, { sha256: 'b', bytes: 20 }]);
  assert.equal(report.contents[0].fold, 'Fold (plan observé)');
  assert.match(report.contents[1].fold, /non observé/);
});
test('e47 le test ecrivain existe seulement dans le complement de capture', () => {
  const head = readFileSync('src-tauri/src/native_pack/assets/advanced/tests/e47_reference.rs', 'utf8');
  assert.doesNotMatch(head, /fn write_e47_reference_dump/);
  assert.match(readFileSync('bench/sound-oracle/e47-capture-writer.rs', 'utf8'), /fn write_e47_reference_dump/);
  assert.match(readFileSync('bench/sound-oracle/capture-e47.mjs', 'utf8'), /appendFileSync.*e47_reference.rs.*e47-capture-writer.rs/);
});
