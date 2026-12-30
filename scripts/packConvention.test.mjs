import test from 'node:test';
import assert from 'node:assert/strict';

import { generateConventionName, getExportPackName, parseConventionName } from '../src/utils/packConvention.js';

test('sans âge, la convention ne crée aucun préfixe', () => {
  assert.equal(generateConventionName({ title: 'Mon pack', version: 4 }), 'Mon_pack_V4');
});

test('parses a valid community convention name', () => {
  const parsed = parseConventionName('3+]Example_stories_(8_chapitres)[by_example_author_V2');

  assert.equal(parsed.minAge, '3');
  assert.equal(parsed.title, 'Example stories');
  assert.equal(parsed.bonus, '8 chapitres');
  assert.equal(parsed.author, 'example author');
  assert.equal(parsed.version, 2);
});

test('non convention name returns null', () => {
  assert.equal(parseConventionName('Mon pack perso'), null);
});

test('parses a convention zip filename without keeping the extension', () => {
  const parsed = parseConventionName('4+]Example_story_V2.zip');

  assert.equal(parsed.minAge, '4');
  assert.equal(parsed.title, 'Example story');
  assert.equal(parsed.version, 2);
});

test('generates a minimal convention name', () => {
  assert.equal(generateConventionName({ title: 'Mon pack' }), 'Mon_pack');
});

test('generates a producer prefix even without author', () => {
  assert.equal(generateConventionName({
    title: 'Example stories',
    producer: 'Example Producer',
    version: 3,
    minAge: '3',
  }), '3+]Example_Producer_-_Example_stories_V3');
});

test('roundtrips a convention name through parse and generate', () => {
  const raw = '3+]Example_stories_(8_chapitres)[by_example_author_V2';
  assert.equal(generateConventionName(parseConventionName(raw)), raw);
});

test('roundtrips a custom minimum age', () => {
  const raw = '5+]Example_stories_V2';
  const parsed = parseConventionName(raw);

  assert.equal(parsed.minAge, '5');
  assert.equal(generateConventionName(parsed), raw);
});

test('roundtrips a producer with spaces and a bonus', () => {
  const raw = '3+]Example_Producer_-_Example_stories_(8_chapitres)[by_example_author_V2';
  const parsed = parseConventionName(raw);

  assert.equal(parsed.producer, 'Example Producer');
  assert.equal(parsed.bonus, '8 chapitres');
  assert.equal(generateConventionName(parsed), raw);
});

test('does not mistake a hyphenated title for a producer', () => {
  const parsed = parseConventionName('3+]Example_stories[by_example_author_V2');

  assert.equal(parsed.producer, '');
  assert.equal(parsed.title, 'Example stories');
});

test('legacy naming mode preserves the raw export name', () => {
  assert.equal(getExportPackName({
    title: 'Mon pack perso',
    namingMode: 'legacy',
    legacyExportName: 'Mon pack perso',
  }), 'Mon pack perso');
});

test('un nom libre vide reprend le titre sans préfixe de convention', () => {
  assert.equal(getExportPackName({
    title: 'Mon pack perso',
    minAge: '6',
    version: 2,
    namingMode: 'legacy',
    legacyExportName: '',
  }), 'Mon pack perso');
});

test('convention naming mode ignores legacy export name', () => {
  assert.equal(getExportPackName({
    title: 'Mon pack perso',
    namingMode: 'convention',
    legacyExportName: 'Mon pack perso',
  }), 'Mon_pack_perso');
});

test('a title that repeats the age prefix does not double it in the convention name', () => {
  assert.equal(
    generateConventionName({ title: '3+ Example-graphe', minAge: '3', version: 3 }),
    '3+]Example-graphe_V3',
  );
  assert.equal(generateConventionName({ title: '6+]Titre', minAge: '6' }), '6+]Titre');
});

test('a number that is not an age prefix stays in the title', () => {
  assert.equal(generateConventionName({ title: '3+5 Histoires', minAge: '3' }), '3+]3+5_Histoires');
  assert.equal(generateConventionName({ title: '3+Titre', minAge: '3' }), '3+]3+Titre');
});

test('without an entered age, the convention name takes the age the title carries', () => {
  // Pack importé « 5+ Titre du pack » : sans âge saisi, il sortait « 3+]… ».
  assert.equal(
    generateConventionName({ title: '5+ Titre du pack', minAge: '', version: 2 }),
    '5+]Titre_du_pack_V2',
  );
  // Un âge saisi l'emporte sur celui du titre.
  assert.equal(generateConventionName({ title: '5+ Titre', minAge: '7' }), '7+]Titre');
  // Ni l'un ni l'autre : aucun préfixe.
  assert.equal(generateConventionName({ title: 'Titre' }), 'Titre');
});

test('des crochets libres sans marqueur auteur ne sont pas une convention', () => {
  for (const title of ['Le Renard [édition 2]', 'Le_Renard[bonus_V2', 'Le Renard [by Esope]']) {
    assert.equal(parseConventionName(title), null);
  }
});

// Fiche → nom écrit → fiche relue → nom regénéré : titre et producteur saisis
// doivent revenir à l'identique et le nom ne doit pas bouger.
function roundtrip(metadata) {
  const written = generateConventionName(metadata);
  const reread = parseConventionName(written);
  return { written, reread, rewritten: generateConventionName(reread) };
}

test("un titre dont le premier mot est le nom de l'auteur garde son trait d'union", () => {
  const { written, reread, rewritten } = roundtrip({ title: 'Jean-Pierre', author: 'Jean', minAge: '3' });
  assert.equal(written, '3+]Jean-Pierre[by_Jean');
  assert.equal(reread.title, 'Jean-Pierre');
  assert.equal(reread.producer, '');
  assert.equal(rewritten, written);
});

test("un producteur égal à l'auteur n'est jamais lu devant le séparateur espacé", () => {
  const reread = parseConventionName('3+]Jean_-_Le_loup[by_Jean');
  assert.equal(reread.producer, '');
  assert.equal(reread.title, 'Jean - Le loup');
  assert.equal(generateConventionName(reread), '3+]Jean_-_Le_loup[by_Jean');
});

test('un vrai producteur et son titre font l\u2019aller-retour', () => {
  const { written, reread, rewritten } = roundtrip({
    title: 'Le loup', producer: 'Studio Lune', author: 'Marie', minAge: '3',
  });
  assert.equal(reread.producer, 'Studio Lune');
  assert.equal(reread.title, 'Le loup');
  assert.equal(rewritten, written);
});

// Seul « _-_ » sépare un producteur : un trait d'union simple appartient au titre
// (« Arc-en-ciel » n'est pas le producteur « Arc » et le titre « en-ciel »).
test("un titre à trait d'union sans producteur est relu tel quel", () => {
  const { written, reread, rewritten } = roundtrip({ title: 'Arc-en-ciel', author: 'Marie', minAge: '5' });
  assert.equal(written, '5+]Arc-en-ciel[by_Marie');
  assert.equal(rewritten, written);
  assert.equal(reread.producer, '');
  assert.equal(reread.title, 'Arc-en-ciel');
});

test('un producteur saisi s\u2019écrit avec le séparateur espacé et le nom reste stable', () => {
  const { written, reread, rewritten } = roundtrip({
    title: 'Le loup', producer: 'Studio Lune', author: 'Marie', minAge: '3',
  });
  assert.equal(written, '3+]Studio_Lune_-_Le_loup[by_Marie');
  assert.equal(reread.producer, 'Studio Lune');
  assert.equal(reread.title, 'Le loup');
  assert.equal(rewritten, written);
});

test('un producteur d\u2019un seul mot s\u2019écrit aussi avec le séparateur espacé', () => {
  const { written, reread, rewritten } = roundtrip({ title: 'Titre', producer: 'RTL', minAge: '5' });
  assert.equal(written, '5+]RTL_-_Titre');
  assert.equal(reread.producer, 'RTL');
  assert.equal(reread.title, 'Titre');
  assert.equal(rewritten, written);
});

test('un trait d\u2019union simple d\u2019un autre outil reste dans le titre et le nom ne bouge pas', () => {
  const raw = '5+]RTL-Titre[by_Auteur';
  const reread = parseConventionName(raw);
  assert.equal(reread.producer, '');
  assert.equal(reread.title, 'RTL-Titre');
  assert.equal(generateConventionName(reread), raw);
});

test('un nom Producteur_-_Titre est regénéré à l\u2019identique', () => {
  for (const raw of ['5+]Prod_-_Titre', '5+]Prod_-_Titre[by_Auteur_V2', '3+]Studio_Lune_-_Le_loup_(bonus)[by_Marie']) {
    assert.equal(generateConventionName(parseConventionName(raw)), raw);
  }
});

test('skip matching producer and bonus at title boundaries', () => {
  const title = "L'été bleu - La lune (douze épisodes)";
  const metadata = { title, producer: 'LETE-BLEU', bonus: 'Douze_Episodes', minAge: '5' };
  assert.equal(generateConventionName(metadata), "5+]L'été_bleu_-_La_lune_(douze_épisodes)");
  assert.equal(generateConventionName({ title: 'Volume 1 - 10', bonus: '10' }), 'Volume_1_-_10');
  assert.equal(generateConventionName({ title: 'Lune', producer: 'Lune', bonus: 'Lune' }), 'Lune_-_Lune_(Lune)');
});

test('keep partial matches and interior words', () => {
  assert.equal(generateConventionName({ title: 'Lunette du soir', producer: 'Lune', bonus: 'du' }),
    'Lune_-_Lunette_du_soir_(du)');
  assert.equal(generateConventionName({ title: 'Volume 110', bonus: '10' }), 'Volume_110_(10)');
});

for (const title of ['Lunaria Comptines', 'Lunaria : Comptines', 'Lunaria — Comptines', 'Lunaria - Comptines']) {
  test(`preserve producer when reopening ${title}`, () => {
    const { written, reread } = roundtrip({ title, producer: 'Lunaria', minAge: '5' });
    const expected = title === 'Lunaria - Comptines' ? 'Comptines' : title;
    assert.equal(written, `5+]Lunaria_-_${expected.replaceAll(' ', '_')}`);
    assert.equal(reread.producer, 'Lunaria');
    assert.equal(reread.title, expected);
  });
}

test('keep a bonus matching a bare trailing number', () => {
  const { written, reread } = roundtrip({ title: 'Les aventures 12', bonus: '12', minAge: '5' });
  assert.equal(written, '5+]Les_aventures_12_(12)');
  assert.equal(reread.bonus, '12');
  assert.equal(reread.title, 'Les aventures 12');
});
