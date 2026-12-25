import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpeg } from './audio-oracles.mjs';
import { createTone } from './audio-output-helpers.mjs';
import { decodedAudioHash } from './workshop.mjs';
import {
  decodePcm, pcmHash, toneTimeline, expectTimeline, rampCheck, levelDb, FLAC_EDGE_TOL, MP3_EDGE_TOL,
} from './tone-oracle.mjs';

let dir;
const file = name => join(dir, name);
const freqs = [880, 660, 440]; // L'oracle trie numériquement, indépendamment de cet ordre.
const expected = [
  { label: '440', start: 0, end: 1, duration: 1 },
  { label: '880', start: 1, end: 2, duration: 1 },
  { label: '660', start: 2, end: 2.5, duration: 0.5 },
];
const crossfadeExpected = [
  { label: '440', start: 0, end: 0.7 },
  { label: '440+880', start: 0.7, end: 1, duration: 0.3 },
  { label: '880', start: 1, end: 1.7 },
  { label: '660', start: 1.7, end: 2.2 },
];
const timeline = name => toneTimeline(file(name), { freqs });
function passes(result) {
  assert.equal(result.ok, true, JSON.stringify(result));
}
function rejects(t, result, pattern) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.mismatches.join('\n'), pattern);
  t.diagnostic(result.mismatches.join(' ; '));
}

before(() => {
  const artifacts = fileURLToPath(new URL('../artifacts/', import.meta.url));
  mkdirSync(artifacts, { recursive: true });
  dir = mkdtempSync(join(artifacts, 'story-tone-oracle-'));
  const a = createTone(dir, 'A', 440, 1).path;
  const b = createTone(dir, 'B', 880, 1).path;
  const c = createTone(dir, 'C', 660, 0.5).path;
  const inputs = ['-i', a, '-i', b, '-i', c];
  const flac = ['-c:a', 'flac', '-sample_fmt', 's16', '-ac', '1'];
  ffmpeg([...inputs, '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1', ...flac, file('suite.flac')]);
  ffmpeg([...inputs, '-filter_complex', '[0:a][2:a][1:a]concat=n=3:v=0:a=1', ...flac, file('inverse.flac')]);
  // Courbes logarithmiques : deux tons au-dessus de 20 % de l'énergie
  // dominante sur presque tout le chevauchement de 300 ms.
  // Mélange fait ici : `acrossfade` et `amix` de FFmpeg 7 (Linux, macOS) perdent parfois une de leurs sources.
  for (const [name, curve] of [['crossfade', 'log'], ['linear-crossfade', 'tri']]) {
    const faded = [[a, `afade=t=out:st=0.7:d=0.3:curve=${curve}`], [b, `afade=t=in:st=0:d=0.3:curve=${curve}`], [c, 'anull']]
      .map(([path, filter], index) => {
        const pcm = file(`${name}-${index}.pcm`);
        ffmpeg(['-i', path, '-af', filter, '-f', 's16le', '-ar', '44100', '-ac', '1', pcm]);
        return readFileSync(pcm);
      });
    const starts = [0, 0.7, 1.7].map(seconds => Math.round(seconds * 44100) * 2);
    const mixed = Buffer.alloc(starts[2] + faded[2].length);
    faded.forEach((source, index) => {
      for (let at = 0; at < source.length; at += 2) {
        const target = starts[index] + at;
        mixed.writeInt16LE(mixed.readInt16LE(target) + source.readInt16LE(at), target);
      }
    });
    writeFileSync(file(`${name}.pcm`), mixed);
    ffmpeg(['-f', 's16le', '-ar', '44100', '-ac', '1', '-i', file(`${name}.pcm`), ...flac, file(`${name}.flac`)]);
  }
  ffmpeg(['-i', file('suite.flac'), '-c:a', 'libmp3lame', '-q:a', '5', file('suite.mp3')]);
  ffmpeg([...inputs, '-filter_complex', '[0:a]aloop=loop=1:size=44100,atrim=duration=1.1[a];[1:a]atrim=duration=0.9[b];[a][b][2:a]concat=n=3:v=0:a=1',
    ...flac, file('decale.flac')]);
  ffmpeg([...inputs, '-filter_complex', '[0:a]apad=pad_dur=0.2[a];[a][1:a][2:a]concat=n=3:v=0:a=1',
    ...flac, file('silence.flac')]);
  ffmpeg([...inputs, '-filter_complex', '[0:a]apad=pad_dur=0.02[a];[a][1:a][2:a]concat=n=3:v=0:a=1',
    ...flac, file('silence-20ms.flac')]);
  createTone(dir, 'inconnu', 330, 1);
  ffmpeg(['-i', a, '-af', 'afade=t=in:st=0:d=1', ...flac, file('fade-in.flac')]);
  ffmpeg(['-i', a, '-af', 'afade=t=out:st=0:d=1', ...flac, file('fade-out.flac')]);
  for (const [name, stop] of [['bruit-un', 0.44999], ['bruit-deux', 0.49999]]) {
    ffmpeg(['-i', a, '-af', `afade=t=in:st=0:d=1,aeval=val(0)*if(between(t\\,0.4\\,${stop})\\,0.1\\,1)`,
      ...flac, file(`${name}.flac`)]);
  }
  for (const [name, amplitude] of [['bruit-leger', 10 ** (-2 / 20)], ['trou-50ms', 0]]) {
    ffmpeg(['-i', a, '-af', `afade=t=in:st=0:d=1,aeval=val(0)*if(between(t\\,0.4\\,0.44999)\\,${amplitude}\\,1)`,
      ...flac, file(`${name}.flac`)]);
  }
  ffmpeg(['-i', a, '-af', 'volume=-6dB', ...flac, file('moins6.flac')]);
  ffmpeg(['-i', a, '-compression_level', '0', ...flac, file('hash-0.flac')]);
  ffmpeg(['-i', a, '-compression_level', '8', ...flac, file('hash-8.flac')]);
  ffmpeg(['-i', a, '-f', 's16le', '-c:a', 'pcm_s16le', file('source.pcm')]);
  const raw = readFileSync(file('source.pcm'));
  raw.writeInt16LE(raw.readInt16LE(400) + 1, 400); // Un seul échantillon, un seul LSB.
  writeFileSync(file('modifie.pcm'), raw);
  ffmpeg(['-f', 's16le', '-ar', '44100', '-ac', '1', '-i', file('modifie.pcm'), ...flac, file('hash-modifie.flac')]);
});

after(() => {
  if (!dir) return;
  // Seulement nos fichiers directs, aucune suppression récursive hors worktree.
  for (const name of readdirSync(dir)) unlinkSync(file(name));
  rmdirSync(dir);
});

test('FLAC : PCM float mono, suite exacte et bords à ±25 ms', () => {
  const pcm = decodePcm(file('suite.flac'));
  assert.ok(pcm instanceof Float32Array);
  assert.equal(pcm.length, 20000);
  assert.equal(decodePcm(file('suite.flac'), { rate: 16000 }).length, 40000);
  const actual = timeline('suite.flac');
  passes(expectTimeline(actual, expected));
  assert.deepEqual(actual.map(segment => segment.hz), [[440], [880], [660]]);
  assert.deepEqual(toneTimeline(pcm, { freqs }), actual);
  assert.equal(FLAC_EDGE_TOL, 0.025);
  assert.equal(MP3_EDGE_TOL, 0.06);
});

test('fondu enchaîné logarithmique : 300 ms de tons mixtes, sans silence', () => {
  const actual = timeline('crossfade.flac');
  passes(expectTimeline(actual, crossfadeExpected));
  assert.ok(actual.every(segment => segment.label !== 'silence'));
});

test('fondu linéaire : le segment mixte reflète le seuil de présence', () => {
  const actual = timeline('linear-crossfade.flac');
  passes(expectTimeline(actual, [
    { label: '440' }, { label: '440+880', duration: 0.12 }, { label: '880' }, { label: '660' },
  ]));
  assert.ok(actual.every(segment => segment.label !== 'silence'));
});

test('MP3 : même suite, bords à ±60 ms', () => {
  passes(expectTimeline(timeline('suite.mp3'), expected, { edgeTol: MP3_EDGE_TOL }));
});

test('afade : enveloppes montante et descendante, niveau relatif −6 dB', () => {
  passes(rampCheck(file('fade-in.flac'), 0, 1, 'up'));
  passes(rampCheck(file('fade-out.flac'), 0, 1, 'down'));
  assert.equal(rampCheck(file('fade-in.flac'), 0, 1, 'down').ok, false);
  const delta = levelDb(file('moins6.flac'), 0, 1) - levelDb(file('A.wav'), 0, 1);
  assert.ok(Math.abs(delta + 6) < 0.01, `gain mesuré ${delta} dB`);
});

test('hash : réexport, deux encodages identiques en PCM, un échantillon différent', () => {
  assert.equal(pcmHash, decodedAudioHash);
  assert.notDeepEqual(readFileSync(file('hash-0.flac')), readFileSync(file('hash-8.flac')));
  assert.equal(pcmHash(file('hash-0.flac')), pcmHash(file('hash-8.flac')));
  assert.notEqual(pcmHash(file('hash-0.flac')), pcmHash(file('hash-modifie.flac')));
});

test('rampe : une fenêtre à −2 dB admise, creux de −20 dB et deux fenêtres refusés', () => {
  passes(rampCheck(file('bruit-leger.flac'), 0, 1, 'up'));
  assert.equal(rampCheck(file('bruit-un.flac'), 0, 1, 'up').ok, false);
  assert.equal(rampCheck(file('bruit-deux.flac'), 0, 1, 'up').ok, false);
});

test('contre-épreuve : trou total de 50 ms au milieu du fondu', () => {
  assert.equal(rampCheck(file('trou-50ms.flac'), 0, 1, 'up').ok, false);
});

test('contre-épreuve : silence FLAC de 20 ms entre deux tons', t => {
  const actual = timeline('silence-20ms.flac');
  const silence = actual.find(segment => segment.label === 'silence');
  assert.ok(silence);
  assert.ok(Math.abs(silence.end - silence.start - 0.02) < 1e-9);
  rejects(t, expectTimeline(actual, expected), /segment 1: label attendu 880, obtenu silence/);
});

test('contre-épreuve : 330 Hz absent des fréquences listées', t => {
  const actual = timeline('inconnu.wav');
  assert.deepEqual(actual, [{ label: 'inconnu', hz: [], start: 0, end: 1 }]);
  rejects(t, expectTimeline(actual, [{ label: '440', start: 0, end: 1 }]), /obtenu inconnu/);
});

test('fenêtre inconnue de 20 ms conservée, silences de bord absorbés', () => {
  const pcm = new Float32Array(8000);
  for (let i = 160; i < 7840; i++) {
    const hz = i >= 3200 && i < 3360 ? 330 : 440;
    pcm[i] = 0.1 * Math.sin(2 * Math.PI * hz * i / 8000);
  }
  passes(expectTimeline(toneTimeline(pcm, { freqs }), [
    { label: '440', start: 0, end: 0.4 },
    { label: 'inconnu', start: 0.4, end: 0.42 },
    { label: '440', start: 0.42, end: 1 },
  ]));
});

test('frontière hors grille : coupe 440→880 à 0,51 s', () => {
  const pcm = Float32Array.from({ length: 8000 }, (_, i) =>
    0.3 * Math.sin(2 * Math.PI * (i < 4080 ? 440 : 880) * i / 8000));
  const actual = toneTimeline(pcm, { freqs });
  passes(expectTimeline(actual, [
    { label: '440', start: 0, end: 0.51, duration: 0.51 },
    { label: '880', start: 0.51, end: 1, duration: 0.49 },
  ]));
  assert.equal(actual[0].end, 0.51);
  assert.equal(actual[1].start, 0.51);
});

test('frontière hors grille : silence puis 440 à 0,11 s', () => {
  const pcm = Float32Array.from({ length: 8000 }, (_, i) =>
    i < 880 ? 0 : 0.3 * Math.sin(2 * Math.PI * 440 * i / 8000));
  const actual = toneTimeline(pcm, { freqs });
  passes(expectTimeline(actual, [
    { label: 'silence', start: 0, end: 0.11, duration: 0.11 },
    { label: '440', start: 0.11, end: 1, duration: 0.89 },
  ]));
  assert.equal(actual[0].end, 0.11);
  assert.equal(actual[1].start, 0.11);
});

for (const [durationMs, nextHz] of [[20, 440], [40, 880], [100, 880]]) {
  test(`contre-épreuve : 330 Hz sur ${durationMs} ms entre 440 et ${nextHz}`, t => {
    const end = 3200 + durationMs * 8;
    const pcm = Float32Array.from({ length: 8000 }, (_, i) => {
      const hz = i < 3200 ? 440 : i < end ? 330 : nextHz;
      return 0.3 * Math.sin(2 * Math.PI * hz * i / 8000);
    });
    const actual = toneTimeline(pcm, { freqs });
    assert.deepEqual(actual[1], { label: 'inconnu', hz: [], start: 0.4, end: end / 8000 });
    rejects(t, expectTimeline(actual, [
      { label: '440', start: 0, end: 0.4 },
      { label: String(nextHz), start: 0.4, end: 1 },
    ]), /obtenu inconnu/);
  });
}

test('contre-épreuve : B et C inversés', t => {
  rejects(t, expectTimeline(timeline('inverse.flac'), expected), /segment 1: label attendu 880, obtenu 660/);
});

test('contre-épreuve : B à 1,1 s au lieu de 1 s, même à tolérance MP3', t => {
  rejects(t, expectTimeline(timeline('decale.flac'), expected, { edgeTol: MP3_EDGE_TOL }),
    /segment 1 \(880\): start attendu 1 s, obtenu 1.1 s, écart 0.100000 s/);
});

test('contre-épreuve : fondu absent', t => {
  const result = rampCheck(file('A.wav'), 0, 1, 'up');
  assert.equal(result.ok, false);
  const rise = result.levels.at(-1) - result.levels[0];
  assert.ok(rise < 10);
  t.diagnostic(`fondu absent : montée ${rise.toFixed(3)} dB < 10 dB ; ok=${result.ok}`);
});

test('contre-épreuve : silence de 200 ms imprévu entre A et B', t => {
  const actual = timeline('silence.flac');
  passes(expectTimeline(actual, [
    { label: '440', start: 0, end: 1 },
    { label: 'silence', start: 1, end: 1.2, duration: 0.2 },
    { label: '880', start: 1.2, end: 2.2 },
    { label: '660', start: 2.2, end: 2.7 },
  ]));
  rejects(t, expectTimeline(actual, expected), /segment 1: label attendu 880, obtenu silence/);
});

test('contre-épreuve : coupe franche à la place du fondu enchaîné', t => {
  rejects(t, expectTimeline(timeline('suite.flac'), crossfadeExpected),
    /segment 1: label attendu 440\+880, obtenu 880/);
});

test('fenêtres parasites : absorption premier, milieu, dernier et fusion', () => {
  const pcm = new Float32Array(8000);
  for (let i = 0; i < pcm.length; i++) {
    const hz = i < 160 || (i >= 3200 && i < 3360) || i >= 7840 ? 880 : 440;
    pcm[i] = 0.1 * Math.sin(2 * Math.PI * hz * i / 8000);
  }
  passes(expectTimeline(toneTimeline(pcm, { freqs }), [{ label: '440', start: 0, end: 1 }]));
});

test('comparaison stricte : segment absent, durée fausse et tolérance inclusive', () => {
  assert.equal(expectTimeline([], [{ label: '440' }]).ok, false);
  assert.equal(expectTimeline([{ label: '440', start: 0, end: 1 }], []).ok, false);
  assert.equal(expectTimeline([{ label: '440', start: 0, end: 1 }], [{ label: '440', duration: 0.8 }]).ok, false);
  passes(expectTimeline([{ label: '440', start: 0.025, end: 1.025 }], [{ label: '440', start: 0, end: 1 }]));
});
