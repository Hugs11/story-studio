import assert from 'node:assert/strict';
import { ffmpeg } from './audio-oracles.mjs';
export { SOURCE_CANCELLATION_ALLOW as B1_IPC_ALLOW } from './ipc-allow.mjs';
export { expectedMontage } from './montage-oracle.mjs';

// Contre-épreuve depuis les vrais WAV, mêmes positions/enveloppes/durées, B/C
// permutés. Boucler C couvre la réserve du fondu et les 2 s de B sans silence.
export function invertedMontage(path, sources, expected) {
  const [a, b, c] = expected.blocks;
  const fade = expected.crossEnd - expected.crossStart;
  const aEnd = a.at.seconds + a.out.seconds - a.in.seconds;
  const spans = [
    { source: sources[0], start: a.at.seconds, end: expected.crossEnd, offset: a.in.seconds, fadeOut: true },
    { source: sources[2], start: expected.crossStart, end: b.at.seconds + b.out.seconds - b.in.seconds,
      offset: b.in.seconds - (b.at.seconds - expected.crossStart), fadeIn: true },
    { source: sources[1], start: c.at.seconds, end: c.at.seconds + c.out.seconds - c.in.seconds, offset: c.in.seconds, gain: c.gainDb },
  ];
  assert(aEnd === b.at.seconds, 'jonction A/B jointive');
  const filters = spans.map((s, i) => {
    // Un B entier sans marge ne peut pas produire le fondu demandé ; ne pas
    // fabriquer cette marge dans l'attente ou dans la contre-épreuve.
    assert(s.offset >= 0, 'marge source insuffisante pour le fondu');
    const duration = s.end - s.start;
    return `[${i}:a]atrim=start=${s.offset}:duration=${duration},asetpts=PTS-STARTPTS`
      + (s.fadeIn ? `,afade=t=in:st=0:d=${fade}:curve=qsin` : '')
      + (s.fadeOut ? `,afade=t=out:st=${duration - fade}:d=${fade}:curve=qsin` : '')
      + (s.gain === undefined ? '' : `,volume=${s.gain}dB`)
      + `,adelay=${Math.round(s.start * 44100)}S:all=1[p${i}]`;
  });
  ffmpeg([
    ...spans.flatMap(s => ['-stream_loop', '-1', '-i', s.source.path]),
    '-filter_complex', `${filters.join(';')};[p0][p1][p2]amix=inputs=3:normalize=0:duration=longest[out]`,
    '-map', '[out]', '-c:a', 'flac', '-sample_fmt', 's16', path,
  ]);
}
