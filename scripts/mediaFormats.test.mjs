import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIO_EXTENSIONS,
  AUDIO_EXTENSION_SUFFIX,
  fileExtension,
  isAudioExtension,
  isAudioPath,
  stripAudioExtension,
} from '../src/utils/mediaFormats.js';
import { MIME } from '../src/utils/mimeTypes.js';
import { mediaKindFromPath } from '../src/store/missingMediaRelink.js';
import { classifyOsDroppedFiles } from '../src/store/projectHelpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const REQUIRED = [
  'mp3', 'wav', 'flac', 'ogg', 'opus', 'm4a', 'aac', 'webm',
  'wma', 'm4b', 'mp4', 'mov', '3gp', 'amr', 'aiff', 'aif', 'oga',
];

function rustAudioExtensions() {
  const source = readFileSync(join(ROOT, 'src-tauri/src/support/media_formats.rs'), 'utf8');
  const match = source.match(/pub\(crate\) const AUDIO_EXTENSIONS: &\[&str\] =\s*&\[([^\]]*)\]/);
  assert.ok(match, 'liste Rust introuvable');
  return [...match[1].matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]);
}

test('la liste JS est identique à la liste Rust, dans le même ordre', () => {
  assert.deepEqual([...AUDIO_EXTENSIONS], rustAudioExtensions());
});

test('la table MIME Rust de lecture est identique à MIME côté JS', () => {
  const source = readFileSync(join(ROOT, 'src-tauri/src/support/media_formats.rs'), 'utf8');
  const body = source.split('pub(crate) fn audio_mime_for_extension')[1].split('\n}\n')[0];
  const rust = new Map([...body.matchAll(/"([a-z0-9| "]+)" => Some\("(audio\/[a-z0-9.+-]+)"\)/g)]
    .flatMap((m) => [...m[1].matchAll(/"?([a-z0-9]+)"?/g)].map((e) => [e[1], m[2]])));
  for (const ext of AUDIO_EXTENSIONS) assert.equal(rust.get(ext), MIME[ext], ext);
});

test('la liste commune couvre les formats requis', () => {
  for (const ext of REQUIRED) assert.ok(AUDIO_EXTENSIONS.includes(ext), ext);
});

test('chaque format est reconnu par le prédicat, quels que soient la casse et le point', () => {
  for (const ext of AUDIO_EXTENSIONS) {
    assert.equal(isAudioExtension(ext), true, ext);
    assert.equal(isAudioExtension(`.${ext.toUpperCase()}`), true, ext);
    assert.equal(isAudioPath(`/a/b/Voix.${ext.toUpperCase()}`), true, ext);
    assert.equal(isAudioPath(`C:\\x\\voix.${ext}`), true, ext);
  }
  for (const other of ['png', 'zip', '7z', 'txt', '']) assert.equal(isAudioExtension(other), false, other);
  assert.equal(isAudioPath('/a/b/sans-extension'), false);
  assert.equal(fileExtension('/a.b/c'), '');
});

test('chaque endroit qui classe un chemin accepte toute la liste commune', () => {
  const paths = AUDIO_EXTENSIONS.map((ext) => `/tmp/voix.${ext}`);
  for (const path of paths) assert.equal(mediaKindFromPath(path), 'audio', path);
  const dropped = classifyOsDroppedFiles([...paths, '/tmp/image.png', '/tmp/pack.zip']);
  assert.deepEqual(dropped.audio, paths);
  assert.deepEqual(dropped.images, ['/tmp/image.png']);
  assert.deepEqual(dropped.archives, ['/tmp/pack.zip']);
});

test('chaque format a un type MIME audio pour la lecture', () => {
  for (const ext of AUDIO_EXTENSIONS) {
    assert.match(MIME[ext] ?? '', /^audio\//, ext);
  }
});

test('le retrait d’extension couvre toute la liste', () => {
  for (const ext of AUDIO_EXTENSIONS) {
    assert.equal(stripAudioExtension(`voix.${ext}`), 'voix', ext);
    assert.equal(stripAudioExtension(`Voix.${ext.toUpperCase()}`), 'Voix', ext);
  }
  assert.equal(stripAudioExtension('voix.txt'), 'voix.txt');
  assert.ok(AUDIO_EXTENSION_SUFFIX.test('a.opus'));
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'locales') continue;
      walk(full, out);
    } else if (/\.(js|jsx)$/.test(name) && !/\.test\./.test(name)) {
      out.push(full);
    }
  }
  return out;
}

test('aucun fichier de src/ ne redéfinit sa propre liste d’extensions audio', () => {
  const allowed = new Set([
    join('src', 'utils', 'mediaFormats.js'),
    join('src', 'utils', 'mimeTypes.js'),
  ]);
  // Une liste locale = au moins trois extensions audio citées entre guillemets sur une même ligne
  // ou dans une même alternation d'expression régulière.
  const quoted = /['"](?:mp3|wav|flac|ogg|opus|m4a|aac|webm|wma|m4b|mp4|mov|3gp|amr|aiff|aif|oga)['"]/g;
  const alternation = /\((?:mp3|wav|flac|ogg|opus|m4a|aac|webm|wma|m4b|mp4|mov|3gp|amr|aiff|aif|oga)(?:\|(?:mp3|wav|flac|ogg|opus|m4a|aac|webm|wma|m4b|mp4|mov|3gp|amr|aiff|aif|oga))+\)/;
  const offenders = [];
  for (const file of walk(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file).split(sep).join(sep);
    if (allowed.has(rel)) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if ((line.match(quoted) ?? []).length >= 3 || alternation.test(line)) {
        offenders.push(`${rel}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});

test('aucun fichier Rust (hors liste commune) ne redéfinit une liste d’extensions audio', () => {
  const allowed = new Set([
    join('src-tauri', 'src', 'support', 'media_formats.rs'),
    // Sélecteur d'encodeurs : formats ÉCRITS, pas lus.
    join('src-tauri', 'src', 'services', 'project_files', 'audio', 'edit', 'ffmpeg.rs'),
  ]);
  const quoted = /"(?:mp3|wav|flac|ogg|opus|m4a|aac|webm|wma|m4b|mp4|mov|3gp|amr|aiff|aif|oga)"/g;
  const offenders = [];
  const walkRs = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walkRs(full);
        continue;
      }
      if (!name.endsWith('.rs') || /tests?\.rs$|_tests\.rs$/.test(name)) continue;
      const rel = relative(ROOT, full);
      // Moteur de génération : zone à part, hors de ce lot.
      if (allowed.has(rel) || rel.includes(`${sep}native_pack${sep}`)) continue;
      if (rel.includes(`${sep}tests${sep}`)) continue;
      const lines = readFileSync(full, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if ((line.match(quoted) ?? []).length >= 3) {
          offenders.push(`${rel}:${index + 1}`);
          return;
        }
        // Une table « une extension par ligne » : au moins quatre extensions audio
        // distinctes dans une fenêtre de douze lignes.
        const window = lines.slice(index, index + 12).join('\n');
        const distinct = new Set(window.match(quoted) ?? []);
        if (distinct.size >= 4 && quoted.test(line)) offenders.push(`${rel}:${index + 1}`);
        quoted.lastIndex = 0;
      });
    }
  };
  walkRs(join(ROOT, 'src-tauri', 'src'));
  assert.deepEqual(offenders, []);
});
