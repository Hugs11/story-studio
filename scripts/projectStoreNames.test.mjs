import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeImportedEntries, sanitizeImportedName } from '../src/store/importedNames.js';

test('sanitizeImportedName can preserve hyphens for audio-derived story names', () => {
  assert.equal(
    sanitizeImportedName('chapitre-01-la-foret', '', { preserveHyphens: true }),
    'chapitre-01-la-foret',
  );
});

test('sanitizeImportedName keeps legacy import behavior by default', () => {
  assert.equal(sanitizeImportedName('chapitre-01_la-foret'), 'chapitre 01 la foret');
});

test('sanitizeImportedEntries increments duplicate names across an extracted tree', () => {
  const entries = sanitizeImportedEntries([
    {
      id: 'menu-1',
      type: 'menu',
      name: 'Stage title',
      children: [
        { id: 'story-1', type: 'story', name: 'Stage title' },
        { id: 'story-2', type: 'story', name: 'Stage title 2' },
      ],
    },
    { id: 'story-3', type: 'story', name: 'Stage title' },
  ]);

  assert.deepEqual(
    [
      entries[0].name,
      entries[0].children[0].name,
      entries[0].children[1].name,
      entries[1].name,
    ],
    ['Stage title', 'Stage title 3', 'Stage title 2', 'Stage title 4'],
  );
});

test('sanitizeImportedEntries keeps numbering generic Stage names across folders and stories', () => {
  const entries = sanitizeImportedEntries([
    {
      id: 'menu-1',
      type: 'menu',
      name: 'Stage',
      children: [
        { id: 'story-1', type: 'story', name: 'Stage' },
        {
          id: 'menu-2',
          type: 'menu',
          name: 'Stage',
          children: [{ id: 'story-2', type: 'story', name: 'Stage' }],
        },
      ],
    },
  ]);

  assert.deepEqual(
    [
      entries[0].name,
      entries[0].children[0].name,
      entries[0].children[1].name,
      entries[0].children[1].children[0].name,
    ],
    ['Stage', 'Stage 2', 'Stage 3', 'Stage 4'],
  );
});

test('keep punctuation in pack entries', () => {
  const title = 'Peut-être : ici/là ? 🐺';
  const [menu] = sanitizeImportedEntries([{
    type: 'menu', name: 'Arc-en-ciel', children: [{ type: 'story', name: '  Peut-être :\t ici/là ? 🐺\x01' }],
  }]);
  assert.equal(menu.name, 'Arc-en-ciel');
  assert.equal(menu.children[0].name, title);
});

test('collapse underscores alongside whitespace in pack entries', () => {
  const [story] = sanitizeImportedEntries([{ type: 'story', name: 'Arc-en-ciel_ __du_soir' }]);
  assert.equal(story.name, 'Arc-en-ciel du soir');
});
