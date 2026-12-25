import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Vite charge les données JSON sans attribut d'import ; Node les lit ici de la même façon.
registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    return specifier.endsWith('.json') ? { ...resolved, importAttributes: { type: 'json' } } : resolved;
  },
});
const { appPictogramListSuggestions, appPictogramSuggestions } = await import('../src/pictograms/appPictograms.js');

const TITLES = [
  '2 PRINCESS TALES 👑 The Snow Queen + Cinderella | 3D Cartoon with @lesptitszamis',
  '🎃 Halloween: Trick or Treat! 👻 | Bedtime Story for Kids | 3D Cartoon',
  '8 Histoires de Méchant Loup | Conte | Dessin Animé avec @lesptitszamis',
  '7 Histoires de Méchant Loup | Conte | Dessin Animé avec @lesptitszamis',
  'Le thé de la reine',
];

test('fiche et import : chaque titre se lit dans sa langue, avec le même résultat', async () => {
  const list = await appPictogramListSuggestions({ titles: TITLES }, 'fr');
  const single = await Promise.all(TITLES.map((title) => appPictogramSuggestions({
    title, neighbours: TITLES.filter((other) => other !== title),
  }, 'fr')));
  assert.deepEqual(list, single);
  assert.deepEqual(list.map((result) => result.reliableKey), ['1f478', '1f383', '1f43a', '1f43a', null]);
  const tea = ['1f375', '1fad6', '2615'];
  const keys = (result) => result.candidates.map((candidate) => candidate.key);
  assert.equal(keys(list[0]).some((key) => tea.includes(key)), false, '« The » n’est pas « thé »');
  assert.ok(keys(list[4]).some((key) => tea.includes(key)), 'le vrai thé reste proposé');
});

test('« Le Loup et les 7 Chevreaux » garde le loup parmi d’autres « Le Loup et… »', async () => {
  const titles = ['Le Loup et les 7 Chevreaux', 'Le Loup et le Buffle', 'Le Loup et le Cochon', 'Raiponce | Conte pour Enfants'];
  const keys = (await appPictogramListSuggestions({ titles }, 'fr')).map((result) => result.reliableKey);
  assert.equal(keys[0], '1f43a');
  assert.equal(keys[3], '1f478');
});

test('sans ponctuation, comme dans un projet déjà importé', async () => {
  const suggest = async (title) => (await appPictogramSuggestions({ title }, 'fr')).candidates;
  assert.deepEqual((await suggest('2 PRINCESS TALES The Snow Queen + Cinderella 3D Cartoon with @lesptitszamis')).map((item) => item.key), ['1f478', '2744-fe0f']);
  assert.deepEqual((await suggest('Halloween Trick or Treat! Bedtime Story for Kids 3D Cartoon')).map((item) => item.key), ['1f383']);
});

test('la langue déclarée du pack garde la priorité ; inconnue, rien', async () => {
  const title = 'The wolf';
  assert.equal((await appPictogramSuggestions({ title }, 'fr')).reliableKey, '1f43a');
  assert.equal((await appPictogramSuggestions({ title, packLanguage: 'fr' }, 'fr')).reliableKey, null);
  assert.deepEqual(await appPictogramSuggestions({ title, packLanguage: 'de' }, 'fr'), { candidates: [], reliableKey: null });
});
