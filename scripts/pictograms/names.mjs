#!/usr/bin/env node
// Prépare les noms visibles et les mots de recherche des pictogrammes à partir des annotations
// Unicode CLDR (fr, en, it ; fichiers `annotations/` puis `annotationsDerived/`).
//
// Sorties, toutes dérivées du manifeste `src/pictograms/manifest.json` :
// - `src/locales/{fr,en,it}/pictograms.json` : `name.<clé>` → nom court CLDR (`type="tts"`), tel quel ;
// - `src/locales/_meta/pictograms.json` : contexte et statut par clé, statuts relus conservés ;
// - `src/locales/_generated/pictograms.json` : registre de la famille `pictograms:name.` lu par
//   `scripts/check-i18n.mjs`, avec les clés dont le nom CLDR est identique au français ;
// - `src/pictograms/keywords/{fr,en,it}.json` : mots-clés CLDR par clé, pour la recherche seulement.
//
// Usage : node scripts/pictograms/names.mjs --cldr <dossier common de CLDR> --cldr-version <n>
//         [--verifier]
// `--verifier` recalcule tout sans écrire et échoue sur la moindre différence.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceHash } from '../check-i18n.mjs';

export const LANGUAGES = ['fr', 'en', 'it'];
const EXTRA_KEYWORDS = { fr: { '1f3f0': ['château fort'] } };
export const FAMILY = 'pictograms:name.';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const GROUP_LABELS = {
  'smileys-emotion': 'émotions',
  'people-body': 'personnes et gestes',
  'animals-nature': 'animaux et nature',
  'food-drink': 'aliments et boissons',
  'travel-places': 'voyages et lieux',
  activities: 'activités',
  objects: 'objets',
  symbols: 'symboles',
  flags: 'drapeaux',
};
const REVIEWED = new Set(['human', 'ai-reviewed']);
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function unescapeXml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name) => {
    if (name[0] === '#') return String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name] ?? match;
  });
}

// Lit un fichier d'annotations CLDR ; renvoie Map cp → { tts, keywords }.
export function parseAnnotations(xml) {
  const result = new Map();
  for (const match of xml.matchAll(/<annotation\s+cp="([^"]+)"(\s+type="tts")?\s*>([^<]*)<\/annotation>/g)) {
    const cp = unescapeXml(match[1]);
    const value = unescapeXml(match[3]).trim();
    const entry = result.get(cp) ?? {};
    if (match[2]) entry.tts = value;
    else entry.keywords = value.split('|').map((word) => word.trim()).filter(Boolean);
    result.set(cp, entry);
  }
  return result;
}

export function sequenceOf(key) {
  return key.split('-').map((point) => String.fromCodePoint(parseInt(point, 16))).join('');
}

// CLDR retire U+FE0F de ses attributs cp ; la clé du catalogue le conserve.
export function cldrLookup(key) {
  return sequenceOf(key).replaceAll('\ufe0f', '');
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function stable(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sortedObject(entries) {
  return Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function buildOutputs({ manifest, annotations, cldrVersion, previousMeta = {} }) {
  const keys = Object.keys(manifest.pictogrammes).sort();
  const names = Object.fromEntries(LANGUAGES.map((language) => [language, []]));
  const keywords = Object.fromEntries(LANGUAGES.map((language) => [language, []]));
  const missing = [];
  for (const key of keys) {
    const cp = cldrLookup(key);
    for (const language of LANGUAGES) {
      const { base, derived } = annotations[language];
      const entry = base.get(cp) ?? derived.get(cp);
      if (!entry?.tts) { missing.push(`${language}:${key}`); continue; }
      names[language].push([`name.${key}`, entry.tts]);
      const extra = EXTRA_KEYWORDS[language]?.[key] ?? [];
      keywords[language].push([key, [...new Set([...(entry.keywords ?? []), ...extra])]]);
    }
  }
  const catalogues = Object.fromEntries(LANGUAGES.map((language) => [language, sortedObject(names[language])]));
  const meta = {};
  const sameAsSource = { en: [], it: [] };
  for (const key of keys) {
    const id = `name.${key}`;
    const source = catalogues.fr[id];
    if (source === undefined) continue;
    const codepoints = key.split('-').map((point) => `U+${point.toUpperCase()}`).join(' ');
    const entry = {
      context: `Nom d’un pictogramme de la bibliothèque, affiché sous le dessin (${GROUP_LABELS[manifest.pictogrammes[key].groupe]}, ${codepoints}). Annotation Unicode CLDR ${cldrVersion}, reprise telle quelle.`,
    };
    for (const language of ['en', 'it']) {
      if (catalogues[language][id] === undefined) continue;
      const hash = sourceHash(source);
      const previous = previousMeta[id]?.[language];
      const status = previous && previous.sourceHash === hash && REVIEWED.has(previous.status) ? previous.status : 'human';
      entry[language] = { status, sourceHash: hash };
      if (catalogues[language][id] === source) sameAsSource[language].push(id);
    }
    meta[id] = entry;
  }
  const registry = {
    format: 1,
    family: FAMILY,
    source: { project: 'Unicode CLDR', version: String(cldrVersion), files: 'common/annotations, common/annotationsDerived', languages: LANGUAGES },
    manifest: { revision: manifest.source.revision, count: keys.length },
    keys,
    sameAsSource,
  };
  return {
    missing,
    files: {
      ...Object.fromEntries(LANGUAGES.map((language) => [`src/locales/${language}/pictograms.json`, stable(catalogues[language])])),
      'src/locales/_meta/pictograms.json': stable(meta),
      'src/locales/_generated/pictograms.json': stable(registry),
      ...Object.fromEntries(LANGUAGES.map((language) => [`src/pictograms/keywords/${language}.json`, stable(sortedObject(keywords[language]))])),
    },
  };
}

function loadAnnotations(cldr) {
  const annotations = {};
  for (const language of LANGUAGES) {
    annotations[language] = {
      base: parseAnnotations(readFileSync(resolve(cldr, 'annotations', `${language}.xml`), 'utf8')),
      derived: parseAnnotations(readFileSync(resolve(cldr, 'annotationsDerived', `${language}.xml`), 'utf8')),
    };
  }
  return annotations;
}

function main(argv) {
  const args = { verifier: false };
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    if (name === '--verifier') args.verifier = true;
    else if (name === '--cldr') args.cldr = argv[++index];
    else if (name === '--cldr-version') args.cldrVersion = argv[++index];
    else throw new Error(`argument inconnu : ${name}`);
  }
  if (!args.cldr || !/^\d+(\.\d+)*$/.test(args.cldrVersion ?? '')) throw new Error('--cldr <dossier common> et --cldr-version <n> sont obligatoires');
  const manifest = readJson(resolve(ROOT, 'src/pictograms/manifest.json'));
  const metaPath = resolve(ROOT, 'src/locales/_meta/pictograms.json');
  const previousMeta = existsSync(metaPath) ? readJson(metaPath) : {};
  const { missing, files } = buildOutputs({ manifest, annotations: loadAnnotations(args.cldr), cldrVersion: args.cldrVersion, previousMeta });
  if (missing.length) {
    process.stderr.write(`Noms CLDR absents (${missing.length}) : ${missing.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }
  const differences = [];
  for (const [relativePath, text] of Object.entries(files)) {
    const path = resolve(ROOT, relativePath);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (current === text) continue;
    differences.push(relativePath);
    if (!args.verifier) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, text);
      renameSync(`${path}.tmp`, path);
    }
  }
  process.stdout.write(`${JSON.stringify({ mode: args.verifier ? 'verification' : 'generation', count: Object.keys(manifest.pictogrammes).length, changed: differences })}\n`);
  if (args.verifier && differences.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
