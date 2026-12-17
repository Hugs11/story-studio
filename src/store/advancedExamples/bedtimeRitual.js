import { exampleContentLanguage, exampleTranslator } from '../../i18n/examplesPresentation.js';
import { RANDOM_OPTION_INDEX } from '../optionSelection.js';
import { BEDTIME_STORY_COUNTS, DEFAULT_BEDTIME_STORY_COUNT } from '../bedtimeRitual.js';
import { exampleBuilder } from './exampleBuilder.js';

const FIRST_DRAW_X = 2480;
const DRAW_SPACING = 840;

const STORIES = [
  { title: 'examples:bedtime.owl.title', narration: 'examples:bedtime.owl.narration' },
  { title: 'examples:bedtime.fox.title', narration: 'examples:bedtime.fox.narration' },
  { title: 'examples:bedtime.boat.title', narration: 'examples:bedtime.boat.narration' },
];

export function bedtimeRitual(language = 'fr', { storyCount = DEFAULT_BEDTIME_STORY_COUNT } = {}) {
  if (!BEDTIME_STORY_COUNTS.includes(storyCount)) throw new RangeError('Le rituel attend de 1 à 10 histoires.');
  const tx = exampleTranslator(language);
  const titleKey = 'examples:bedtime.example.title';
  const descriptionKey = 'examples:bedtime.example.description';
  const b = exampleBuilder('bedtime-ritual', tx(titleKey), tx(descriptionKey), {
    tx, language: exampleContentLanguage(language), titleKey, descriptionKey,
  });
  const entry = b.stage(tx('examples:bedtime.entry'), 0, 0, { role: 'entry', image: true });
  const hub = b.stage(tx('examples:bedtime.menu'), 640, 0);
  const intro = b.stage(tx('examples:bedtime.intro'), 320, -360);
  b.link(entry, intro, tx('examples:content.opening.start'), 160, -180);
  b.link(intro, hub, tx('examples:content.opening.menu'), 480, -180);

  const choices = STORIES.map(({ title }, index) => (
    b.stage(tx(title), 1280, index * 360, { role: 'choice', image: true })
  ));
  const ritual = b.stage(tx('examples:bedtime.ritual'), 1280, 1080, { role: 'choice', image: true });
  const menu = b.action(tx('examples:bedtime.choose'), [...choices, ritual], 960, 0);
  const backToHub = b.action(tx('examples:content.opening.back'), [hub], 960, 1080);
  const ritualIndex = choices.length;
  b.transition(hub, menu);

  const stories = STORIES.map(({ title, narration }, index) => {
    const y = index * 360;
    const stage = b.stage(tx(narration), 1920, y, { controls: { ok: false } });
    b.link(choices[index], stage, tx('examples:bedtime.listen', { title: tx(title) }), 1600, y);
    b.transition(stage, menu, index);
    b.transition(stage, menu, index, 'home');
    b.transition(choices[index], backToHub, 0, 'home');
    return stage;
  });

  const draws = Array.from({ length: storyCount }, (_, index) => {
    const x = FIRST_DRAW_X + index * DRAW_SPACING;
    const copies = stories.map((sourceRank, storyIndex) => {
      const copy = b.stage(b.stages[sourceRank].name, x + 360, 1080 + storyIndex * 360,
        { controls: { ok: false } });
      b.stages[copy].audioSourceRank = sourceRank;
      b.transition(copy, menu, ritualIndex, 'home');
      return copy;
    });
    const action = b.action(tx('examples:bedtime.draw', { number: index + 1 }), copies, x, 1080);
    return { action, copies };
  });
  const finishX = FIRST_DRAW_X + storyCount * DRAW_SPACING;
  const farewell = b.stage(tx('examples:bedtime.farewell'), finishX + 360, 1080,
    { image: true, controls: { ok: false, autoplay: false } });
  const finish = b.action(tx('examples:bedtime.finish'), [farewell], finishX, 1080);
  b.transition(ritual, draws[0].action, RANDOM_OPTION_INDEX);
  draws.forEach(({ copies }, index) => {
    const next = draws[index + 1];
    copies.forEach((stage) => b.transition(stage, next?.action ?? finish, next ? RANDOM_OPTION_INDEX : 0));
  });
  // Le message termine la lecture. Maison permet de retrouver l’entrée du rituel.
  b.transition(farewell, menu, ritualIndex, 'home');
  b.transition(ritual, backToHub, 0, 'home');
  return { ...b.finish(), storyCount };
}
