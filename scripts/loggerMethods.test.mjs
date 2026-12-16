import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = new URL('../src/', import.meta.url);

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(jsx?|mjs)$/.test(name) ? [path] : [];
  });
}

test('chaque logger.<méthode> appelé dans src/ existe dans le logger (un appel inconnu plante après un geste réussi)', () => {
  const loggerSource = readFileSync(new URL('utils/logger.js', SRC), 'utf8');
  const block = loggerSource.match(/export const logger = \{([\s\S]*?)\n\};/);
  assert.ok(block, 'objet logger introuvable');
  const defined = new Set([...block[1].matchAll(/^\s*(\w+):/gm)].map((m) => m[1]));
  const used = new Map();
  for (const file of sources(SRC.pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
    for (const [, method] of readFileSync(file, 'utf8').matchAll(/\blogger\.(\w+)\(/g)) {
      if (!used.has(method)) used.set(method, file);
    }
  }
  for (const [method, file] of used) {
    assert.ok(defined.has(method), `logger.${method} est appelé (${file}) mais n'existe pas`);
  }
});
