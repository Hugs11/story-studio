import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import './tauriDiskHarness.mjs';

const { useAiGeneration } = await import('../src/hooks/useAiGeneration.js');

function storyName(text) {
  let name;
  let ai;
  const store = { addStory: (_, path, options) => { name = options.name; } };
  runner(() => { ai = useAiGeneration({ store }); }).render();
  ai.applyGeneratedAudioToTarget({ kind: 'newStory' }, 'voice.wav', { request: { text } });
  return name;
}

test('use the first nonempty voice line', () => {
  assert.equal(storyName(' \r\n  Paulo et le miel  \r\nPaulo marche.'), 'Paulo et le miel');
  assert.equal(storyName('Où est-il ?\nDans la forêt.'), 'Où est-il ?');
});

test('skip initials and numbering before the first sentence break', () => {
  assert.equal(storyName('1. M. Renard part à la pêche. Il chante.'), '1. M. Renard part à la pêche');
  assert.equal(storyName('Le loup arrive ! Vite.'), 'Le loup arrive');
});

test('clip voice titles between words', () => {
  const start = 'Le renard '.repeat(7).trim();
  assert.equal(storyName(start + ' traverse la forêt'), start);
});

test('keep the limit when a single word is too long', () => {
  assert.equal(storyName('a'.repeat(80)), 'a'.repeat(72));
  assert.equal(storyName('Il est né en 2001. Il grandit.'), 'Il est né en 2001');
});

test('ignore surrounding blank lines before sentence detection', () => {
  assert.equal(storyName('  Le loup arrive ! Vite.\n'), 'Le loup arrive');
});

test('use the first sentence of a long opening paragraph', () => {
  assert.equal(storyName('M. Renard marche. ' + 'Il avance. '.repeat(7) + '\nSuite.'), 'M. Renard marche');
});
