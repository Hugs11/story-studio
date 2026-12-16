import assert from 'node:assert/strict';
import test from 'node:test';
import { ffmpegGoneAfter, parsePs, parseWindowsSample, peakOf, summarizeTree, treeOf } from './memory.mjs';

const rows = [
  { pid: 1, ppid: 0, name: 'init', rssKb: 100 },
  { pid: 10, ppid: 1, name: 'story_studio_lib.exe', rssKb: 1000 },
  { pid: 11, ppid: 10, name: 'ffmpeg.exe', rssKb: 400 },
  { pid: 12, ppid: 11, name: 'conhost.exe', rssKb: 50 },
  { pid: 13, ppid: 10, name: 'ffmpeg', rssKb: 300 },
  { pid: 20, ppid: 1, name: 'ffmpeg', rssKb: 9999 },
];

test('un enfant déjà observé reste suivi après la disparition de son parent', () => {
  const known = new Set();
  assert.equal(summarizeTree(rows, 10, known).ffmpegCount, 2);
  const orphan = [{ pid: 11, ppid: 1, name: 'ffmpeg.exe', rssKb: 400 }];
  assert.equal(summarizeTree(orphan, 10, known).ffmpegCount, 1);
  assert.equal(summarizeTree([], 10, known).ffmpegCount, 0);
});

test("l'arbre du binaire de test comprend ses descendants et eux seuls", () => {
  assert.deepEqual(treeOf(rows, 10).map(r => r.pid).sort((a, b) => a - b), [10, 11, 12, 13]);
  assert.deepEqual(treeOf(rows, 999), []);
});

test('le résumé compte le binaire et ses ffmpeg, pas les ffmpeg étrangers', () => {
  const s = summarizeTree(rows, 10);
  assert.equal(s.rssKb, 1750);
  assert.equal(s.ffmpegCount, 2);
  assert.equal(s.ffmpegKb, 700);
});

test('lecture de ps et du relevé PowerShell', () => {
  assert.deepEqual(parsePs('  10   1  2048 /usr/bin/ffmpeg\n  11  10   512 test-bin\n'),
    [{ pid: 10, ppid: 1, rssKb: 2048, name: 'ffmpeg' }, { pid: 11, ppid: 10, rssKb: 512, name: 'test-bin' }]);
  const json = JSON.stringify([{ ProcessId: 5, ParentProcessId: 1, Name: 'ffmpeg.exe', WorkingSetSize: 2097152 }]);
  assert.deepEqual(parseWindowsSample(json), [{ pid: 5, ppid: 1, name: 'ffmpeg.exe', rssKb: 2048 }]);
  assert.deepEqual(parseWindowsSample('pas du json'), []);
});

test('le pic retient le maximum de chaque série', () => {
  const peak = peakOf([{ rssKb: 1024, ffmpegKb: 0, ffmpegCount: 0, processCount: 1 }, { rssKb: 3072, ffmpegKb: 1024, ffmpegCount: 2, processCount: 3 }]);
  assert.equal(peak.peakMb, 3);
  assert.equal(peak.peakFfmpegCount, 2);
});

test("l'instant où le dernier ffmpeg disparaît se date sur les relevés postérieurs à la demande", () => {
  const samples = [
    { at: 900, ffmpegCount: 0 }, // avant la demande : ignoré
    { at: 1010, ffmpegCount: 2 },
    { at: 1060, ffmpegCount: 1 },
    { at: 1110, ffmpegCount: 0 },
    { at: 1160, ffmpegCount: 0 },
  ];
  assert.deepEqual(ffmpegGoneAfter(samples, 1000), { goneMs: 110, ffmpegSeenAfterRequest: true, samplesAfterRequest: 4 });
  assert.equal(ffmpegGoneAfter([{ at: 1100, ffmpegCount: 1 }], 1000).goneMs, null);
});
