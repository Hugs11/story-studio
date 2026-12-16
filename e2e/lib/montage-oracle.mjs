import assert from 'node:assert/strict';

// render/mix.rs::Mixer::new étend les deux blocs autour de la jonction :
// [at - floor(crossfadeIn/2), at + ceil(crossfadeIn/2)].
// render/mix.rs::Fade::amplitude et profile.rs::v1_crossfade : sin/cos à
// puissance constante, progress = inward/(length-1), sans déplacement des blocs.
// toneTimeline détecte un ton au-delà de 20 % de l'énergie dominante : les
// bords audibles du segment mixte ne sont donc pas les bords du fondu entier.
export function expectedMontage(info) {
  const [a, b, c] = [...info.blocks].sort((x, y) => x.at.frames - y.at.frames);
  assert.equal(info.blocks.length, 3, 'trois blocs requis');
  const rate = info.recipe.timelineRate;
  const frames = b.crossfadeIn?.frames ?? 0;
  assert(frames > 0, 'fondu enchaîné absent de B');
  const crossStart = b.at.seconds - Math.floor(frames / 2) / rate;
  const crossEnd = b.at.seconds + Math.ceil(frames / 2) / rate;
  const threshold = 2 / Math.PI * Math.atan(Math.sqrt(0.2));
  const mixedStart = crossStart + threshold * (frames - 1) / rate;
  const mixedEnd = crossStart + (1 - threshold) * (frames - 1) / rate;
  return {
    blocks: [a, b, c], crossStart, crossEnd,
    timeline: [
      { label: '440', start: a.at.seconds, end: mixedStart },
      { label: '440+880', start: mixedStart, end: mixedEnd },
      { label: '880', start: mixedEnd, end: c.at.seconds },
      { label: '660', start: c.at.seconds, end: c.at.seconds + c.out.seconds - c.in.seconds },
    ],
  };
}

// Une piste, blocs de tons distincts, enchaînés éventuels (même loi que expectedMontage) : un segment par bloc,
// un segment mixte par enchaîné, silence dans un vide ; deux voisins du même ton se fondent en un segment.
// Refuse fondus simples, gains et recouvrements : cette attente ne les modélise pas.
export function junctionTimeline(info, labelOf) {
  assert.equal(info.tracks.length, 1, 'une seule piste');
  const rate = info.recipe.timelineRate;
  const blocks = [...info.blocks].sort((x, y) => x.at.frames - y.at.frames);
  assert(blocks.length > 0, 'au moins un bloc requis');
  const threshold = 2 / Math.PI * Math.atan(Math.sqrt(0.2));
  const end = block => block.at.seconds + block.out.seconds - block.in.seconds;
  const endFrames = block => block.at.frames + block.out.frames - block.in.frames;
  const raw = [];
  let cursor = 0;
  blocks.forEach((block, i) => {
    assert(!block.fadeIn?.frames && !block.fadeOut?.frames, 'fondu simple hors modèle');
    assert(!block.gainDb && !info.tracks[0].gainDb, 'gain hors modèle');
    const label = String(labelOf(block));
    const previous = blocks[i - 1];
    const frames = block.crossfadeIn?.frames ?? 0;
    if (previous) assert(block.at.frames >= endFrames(previous), 'blocs superposés');
    if (previous && frames > 0 && endFrames(previous) === block.at.frames) {
      const crossStart = block.at.seconds - Math.floor(frames / 2) / rate;
      const mixedStart = crossStart + threshold * (frames - 1) / rate;
      const mixedEnd = crossStart + (1 - threshold) * (frames - 1) / rate;
      const both = [Number(labelOf(previous)), Number(label)].sort((a, b) => a - b).join('+');
      raw.at(-1).end = mixedStart;
      raw.push({ label: both, start: mixedStart, end: mixedEnd });
      raw.push({ label, start: mixedEnd, end: end(block) });
    } else {
      if (block.at.seconds > cursor + 1e-9) raw.push({ label: 'silence', start: cursor, end: block.at.seconds });
      raw.push({ label, start: block.at.seconds, end: end(block) });
    }
    cursor = end(block);
  });
  return raw.reduce((merged, segment) => {
    if (merged.at(-1)?.label === segment.label) merged.at(-1).end = segment.end;
    else merged.push({ ...segment });
    return merged;
  }, []);
}

// Montage bout à bout (poses E sans fondu ni gain) : un segment par bloc, dans
// l'ordre de `at`, borné par [at ; at + out - in]. `labelOf(block)` donne le ton
// attendu (fréquence de la source). Refuse fondus, gains, recouvrements et trous :
// cette attente ne les modélise pas (expectedMontage couvre le fondu de b1).
export function sequenceTimeline(info, labelOf) {
  const blocks = [...info.blocks].sort((x, y) => x.at.frames - y.at.frames);
  assert(blocks.length > 0, 'au moins un bloc requis');
  return blocks.map((block, i) => {
    assert(!block.fadeIn?.frames && !block.fadeOut?.frames && !block.crossfadeIn?.frames, 'fondu hors modèle bout à bout');
    assert(!block.gainDb, 'gain hors modèle bout à bout');
    const previous = blocks[i - 1];
    if (previous) {
      assert.equal(block.at.frames, previous.at.frames + previous.out.frames - previous.in.frames, 'blocs non jointifs');
      assert.notEqual(String(labelOf(block)), String(labelOf(previous)), 'deux tons voisins identiques : indiscernables');
    }
    return { label: String(labelOf(block)), start: block.at.seconds, end: block.at.seconds + block.out.seconds - block.in.seconds };
  });
}

