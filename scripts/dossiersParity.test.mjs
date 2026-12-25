// Test de parité JS<->Rust des noms de dossiers écrits des deux côtés :
// - workspace : `src/store/workspaceDirs.js` <-> `PROJECT_CATEGORIES` (`project_storage.rs`)
//   (et sa copie JS `PROJECT_MEDIA_CATEGORIES`, `projectStorage.js`) et `SESSION_WORKSPACE_DIRS` (`temp.rs`), qui porte aussi `exports` et `sauvegardes` ;
// - temporaires : `src/utils/tempDirs.js` <-> constantes de même nom de `temp.rs`.
//
// Les listes sont lues dans les sources : une liste introuvable ou d'une autre forme est un
// échec, jamais une comparaison vide. Quand on renomme ou ajoute un dossier : le faire des DEUX
// côtés (et penser aux projets déjà enregistrés sous l'ancien nom).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_JS = 'src/store/workspaceDirs.js';
const STORAGE_JS = 'src/store/projectStorage.js';
const TEMP_JS = 'src/utils/tempDirs.js';
const STORAGE_RS = 'src-tauri/src/services/project_files/project_storage.rs';
const TEMP_RS = 'src-tauri/src/support/temp.rs';

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function matchOne(file, pattern, what) {
  const found = [...read(file).matchAll(pattern)];
  assert.equal(found.length, 1, `${what} : une définition attendue dans ${file}, ${found.length} trouvée(s)`);
  return found[0][1];
}

// `const NOM = 'valeur';` d'un module JS, exportées ou non.
function jsStrings(file) {
  const entries = [...read(file).matchAll(/^(?:export )?const ([A-Z][A-Z_]*) = '([^']*)';$/gm)]
    .map(([, name, value]) => [name, value]);
  assert.ok(entries.length > 0, `aucune constante de dossier trouvée dans ${file}`);
  return new Map(entries);
}

// `export const NOM = Object.freeze([A, B]);` résolu en noms de dossiers.
function jsList(file, name, strings) {
  const body = matchOne(file, new RegExp(`^export const ${name} = Object\\.freeze\\(\\[([^\\]]*)\\]\\);$`, 'gm'), name);
  const items = body.split(',').map((item) => item.trim()).filter(Boolean);
  assert.ok(items.length > 0, `${name} est vide dans ${file}`);
  return items.map((item) => {
    assert.ok(strings.has(item), `${name} : « ${item} » n'est pas une constante de dossier de ${file}`);
    return strings.get(item);
  });
}

// Contenu d'une liste de littéraux : tout élément commenté ou écrit autrement est un échec.
function literals(body, quote, what) {
  const items = [...body.matchAll(new RegExp(`${quote}([^${quote}]*)${quote}`, 'g'))].map(([, value]) => value);
  const canonical = items.map((value) => `${quote}${value}${quote}`).join(',');
  assert.equal(body.replace(/\s/g, '').replace(/,$/, ''), canonical, `${what} : liste de littéraux attendue`);
  assert.ok(items.length > 0, `${what} est vide`);
  return items;
}

// `const NOM: [&str; N] = ["a", "b"];`
function rustList(file, name) {
  const body = matchOne(file, new RegExp(`const ${name}: \\[&str; \\d+\\] = \\[([^\\]]*)\\];`, 'g'), name);
  return literals(body, '"', `${name} (${file})`);
}

const rustString = (file, name) => (
  matchOne(file, new RegExp(`\\bconst ${name}: &str = "([^"]*)";`, 'g'), name)
);

const sorted = (values) => [...values].sort();

test('parité : dossiers de médias d\'un projet (workspaceDirs.js <-> PROJECT_CATEGORIES)', () => {
  const strings = jsStrings(WORKSPACE_JS);
  assert.ok(strings.has('EXPORTS'), `EXPORTS introuvable dans ${WORKSPACE_JS}`);
  // `exports` est géré par l'application mais n'est pas une catégorie de médias.
  const managed = jsList(WORKSPACE_JS, 'MANAGED_PROJECT_DIRS', strings);
  assert.ok(managed.includes(strings.get('EXPORTS')), 'EXPORTS absent de MANAGED_PROJECT_DIRS');
  const js = managed.filter((dir) => dir !== strings.get('EXPORTS'));
  const rust = sorted(rustList(STORAGE_RS, 'PROJECT_CATEGORIES'));
  assert.deepEqual(sorted(js), rust);
  // Même liste, écrite une seconde fois côté JS (en littéraux) pour le rangement par projet.
  const body = matchOne(STORAGE_JS, /^export const PROJECT_MEDIA_CATEGORIES = Object\.freeze\(\[([^\]]*)\]\);$/gm, 'PROJECT_MEDIA_CATEGORIES');
  assert.deepEqual(sorted(literals(body, "'", 'PROJECT_MEDIA_CATEGORIES')), rust);
});

test('parité : dossiers du workspace (workspaceDirs.js <-> SESSION_WORKSPACE_DIRS)', () => {
  const strings = jsStrings(WORKSPACE_JS);
  // Sous-dossier de `sauvegardes`, pas un dossier de premier niveau.
  assert.ok(strings.delete('VERSIONS_SECURITE'), `VERSIONS_SECURITE introuvable dans ${WORKSPACE_JS}`);
  assert.deepEqual(sorted(strings.values()), sorted(rustList(TEMP_RS, 'SESSION_WORKSPACE_DIRS')));
});

test('parité : dossiers temporaires (tempDirs.js <-> temp.rs)', () => {
  const strings = jsStrings(TEMP_JS);
  for (const name of ['TEMP_IMAGES_DIR', 'LEGACY_TEMP_IMAGES_DIR']) {
    assert.ok(strings.has(name), `${name} introuvable dans ${TEMP_JS}`);
  }
  for (const [name, value] of strings) {
    assert.equal(value, rustString(TEMP_RS, name), name);
  }
});
