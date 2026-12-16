import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cursorAgainstDriver, driverCursorVerdict, driverLatencies, driverVerdict } from './analyze.mjs';

const events = rows => {
  const dir = mkdtempSync(join(tmpdir(), 'driver-clock-'));
  writeFileSync(join(dir, 'events.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return dir;
};

test('la latence est l’instant de présentation moins l’instant du geste, en ms', () => {
  const dir = events([
    { kind: 'play', t: 1e7, firstPresented: 1e7 + 120_000 },
    { kind: 'play', t: 2e7, firstPresented: 2e7 + 150_000 },
    { kind: 'stop', t: 3e7, lastPresented: 3e7 + 90_000 },
  ]);
  const play = driverLatencies(dir, ['play'], 'firstPresented').play;
  assert.deepEqual([play.markers, play.missing, play.presented.p50, play.presented.max], [2, 0, 12, 15]);
  assert.equal(driverLatencies(dir, ['stop'], 'lastPresented').stop.presented.p95, 9);
});

test('une présentation absente ou antérieure au geste n’est pas mesurée', () => {
  const dir = events([
    { kind: 'play', t: 1e7, firstPresented: null },
    { kind: 'play', t: 2e7, firstPresented: 2e7 - 10 },
  ]);
  const play = driverLatencies(dir, ['play'], 'firstPresented').play;
  assert.equal(play.missing, 2);
  assert.equal(driverVerdict(play, 2, 'p95', 100), 'non mesuré');
});

test('verdict sur l’horloge du pilote : tenu sous le seuil, manqué au-dessus, non mesuré si incomplet', () => {
  const dir = events(Array.from({ length: 5 }, (_, i) => ({ kind: 'play', t: (i + 1) * 1e7, firstPresented: (i + 1) * 1e7 + 400_000 })));
  const play = driverLatencies(dir, ['play'], 'firstPresented').play;
  assert.equal(driverVerdict(play, 5, 'p95', 100), 'tenu');
  assert.equal(driverVerdict(play, 5, 'p95', 30), 'manqué');
  assert.equal(driverVerdict(play, 6, 'p95', 100), 'non mesuré');
});

test('curseur contre l’ancre : une position qui suit la carte à 44,1 kHz donne zéro, un retard de 40 ms est vu', () => {
  // Tampons de 480 trames à 48 kHz présentés toutes les 10 ms ; le son (début à 1000) démarre au tampon 0.
  const tap = Array.from({ length: 200 }, (_, i) => [1e8 + i * 100_000, 480, i * 480]);
  const truthAt = t => 1000 + ((t - 1e8) * 48000 / 1e7) * 44100 / 48000;
  const rows = Array.from({ length: 150 }, (_, i) => 1e8 + 5_000_000 + i * 70_000 + 13).map(t => [t, truthAt(t)]);
  const exact = cursorAgainstDriver(rows, tap, 48000, 0, 1000);
  assert.ok(exact.n >= 100 && exact.p95 < 0.01, JSON.stringify(exact));
  const late = cursorAgainstDriver(rows.map(([t, p]) => [t, p - 40 * 44.1]), tap, 48000, 0, 1000);
  assert.ok(Math.abs(late.p50 - 40) < 0.01 && late.p95 > 35);
  assert.equal(driverCursorVerdict(exact), 'tenu');
  assert.equal(driverCursorVerdict(late), 'manqué');
  assert.equal(driverCursorVerdict({ n: 5, p95: 0 }), 'non mesuré');
});
