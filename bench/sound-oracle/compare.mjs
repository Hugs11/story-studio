// Comparaison de deux captures de l'oracle des sons : écarts attendus du changement, défauts, écarts attendus absents.
//
//   node bench/sound-oracle/compare.mjs <référence> <capture> [--lot <nom>] [--expectations <fichier>] [--out <fichier>]
//
// `<référence>` et `<capture>` sont des dossiers `capture/` (un `<route>.jsonl` par route). Les écarts attendus se lisent
// dans `<référence>/../ecarts-attendus/<lot>.json` : `{ "ecarts": [{ "input", "route", "field", "settings", "role" }] }`.
// `input` accepte un `*` final ; `field` est un chemin pointé (préfixe) ou `*`. Code de sortie 1 s'il y a un défaut
// ou un écart attendu qui n'apparaît pas.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const recordKey = record => [record.input, record.route, record.settings, record.role].join('|');

export function readJsonl(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); } catch (error) { throw new Error(`${file} ligne ${index + 1} : ${error.message}`); }
  });
}

// Tous les enregistrements d'un dossier de capture, par clé.
export function loadCapture(dir) {
  const records = new Map();
  if (!existsSync(dir)) return records;
  for (const name of readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort()) {
    for (const record of readJsonl(join(dir, name))) records.set(recordKey(record), record);
  }
  return records;
}

// La ligne de statistiques de ffmpeg (`speed=37.2x elapsed=0:00:00.01`) varie d'un lancement à l'autre sans rien dire
// du son, comme l'adresse mémoire que ffmpeg imprime après le nom d'un composant (`[mp3 @ 0x13a6164a0]`), tirée au
// hasard à chaque processus sous macOS : ces valeurs sont neutralisées avant la comparaison d'un texte d'erreur. Le nom
// du composant reste comparé.
export function neutralizeToolStats(text) {
  return typeof text === 'string'
    ? text.replace(/\b(elapsed|speed)=\S+/g, '$1=<t>').replace(/ @ 0x[0-9a-fA-F]+\]/g, ' @ <adresse>]')
    : text;
}

// Chemins pointés -> valeur sérialisée. Les membres se rangent par chemin d'archive, pas par rang.
export function flatten(record) {
  const out = new Map();
  const walk = (value, path) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}.${index}`));
    } else if (value && typeof value === 'object') {
      const keys = Object.keys(value);
      for (const key of keys) walk(value[key], `${path}.${key}`);
    } else out.set(path, JSON.stringify(neutralizeToolStats(value)));
  };
  for (const [key, value] of Object.entries(record)) {
    if (key === 'members') {
      const rows = value ?? [];
      for (const member of rows) walk({ sha256: member.sha256, size: member.size }, `members.${member.path}`);
    } else walk(value, key);
  }
  return out;
}

export function diffRecords(reference, capture) {
  const a = flatten(reference);
  const b = flatten(capture);
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  return paths.filter(path => a.get(path) !== b.get(path));
}

export function loadExpectations(file) {
  if (!file || !existsSync(file)) return [];
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(data) ? data : data.ecarts ?? [];
}

function same(pattern, value) {
  if (pattern === undefined || pattern === '*') return true;
  return pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : pattern === value;
}

export function expects(expectation, record, path) {
  if (!same(expectation.input, record.input) || !same(expectation.route, record.route)) return false;
  if (!same(expectation.settings, record.settings) || !same(expectation.role, record.role)) return false;
  const field = expectation.field;
  if (field === undefined || field === '*') return true;
  return path === field || path.startsWith(`${field}.`);
}

function bump(table, route, family, kind) {
  const entry = ((table[route] ??= {})[family] ??= { records: 0, identical: 0, attendu: 0, defaut: 0 });
  entry[kind] += 1;
}

// Compare deux captures. `expectations` : liste d'écarts attendus du changement.
export function compareCaptures(reference, capture, expectations = []) {
  const summary = {};
  const expected = [];
  const defects = [];
  const used = new Set();
  const consider = (record, path, detail, cap) => {
    const match = expectations.findIndex(e => expects(e, record, path) && (!e.addedNoticeCode || (() => {
      const match = /^notices\.(\d+)\./.exec(path);
      const index = match ? Number(match[1]) : -1;
      return index >= (record.notices ?? []).length && cap?.notices?.[index]?.code === e.addedNoticeCode;
    })()));
    if (match >= 0) { used.add(match); expected.push({ key: recordKey(record), path, ...detail }); return true; }
    defects.push({ key: recordKey(record), path, ...detail });
    return false;
  };
  for (const [key, ref] of reference) {
    const cap = capture.get(key);
    if (!cap) {
      const attendu = consider(ref, '<absent>', { cote: 'capture' });
      bump(summary, ref.route, ref.family, 'records');
      bump(summary, ref.route, ref.family, attendu ? 'attendu' : 'defaut');
      continue;
    }
    bump(summary, ref.route, ref.family, 'records');
    const paths = diffRecords(ref, cap);
    if (!paths.length) { bump(summary, ref.route, ref.family, 'identical'); continue; }
    let allExpected = true;
    for (const path of paths) {
      if (!consider(ref, path, { reference: flatten(ref).get(path), capture: flatten(cap).get(path) }, cap)) allExpected = false;
    }
    bump(summary, ref.route, ref.family, allExpected ? 'attendu' : 'defaut');
  }
  for (const [key, cap] of capture) {
    if (reference.has(key)) continue;
    const attendu = consider(cap, '<absent>', { cote: 'reference' });
    bump(summary, cap.route, cap.family, 'records');
    bump(summary, cap.route, cap.family, attendu ? 'attendu' : 'defaut');
  }
  // Une règle `facultatif` peut ne jamais se produire (écart permis, non exigé) ; toute autre règle doit apparaître.
  const missingExpected = expectations.filter((e, index) => !used.has(index) && !e.facultatif);
  return {
    identical: !expected.length && !defects.length && !missingExpected.length,
    ok: !defects.length && !missingExpected.length,
    summary, expected, defects, missingExpected,
    counts: { reference: reference.size, capture: capture.size, expected: expected.length, defects: defects.length, missingExpected: missingExpected.length },
  };
}

export function compareDirectories(referenceDir, captureDir, { lot, expectationsFile, out } = {}) {
  const file = expectationsFile ?? (lot ? join(dirname(referenceDir), 'ecarts-attendus', `${lot}.json`) : undefined);
  const result = compareCaptures(loadCapture(referenceDir), loadCapture(captureDir), loadExpectations(file));
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ lot: lot ?? null, referenceDir, captureDir, ...result }, null, 2));
  }
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const option = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
  const [referenceDir, captureDir] = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  if (!referenceDir || !captureDir) {
    console.error('usage : compare.mjs <référence> <capture> [--lot <nom>] [--expectations f] [--out f]');
    process.exit(64);
  }
  const lot = option('lot');
  const out = option('out') ?? join(dirname(referenceDir), 'compare', `${lot ?? 'libre'}-${basename(dirname(captureDir))}.json`);
  const result = compareDirectories(referenceDir, captureDir, { lot, expectationsFile: option('expectations'), out });
  console.log(JSON.stringify({ ok: result.ok, counts: result.counts, summary: result.summary }, null, 2));
  for (const defect of result.defects.slice(0, 20)) console.log('défaut', defect.key, defect.path);
  for (const miss of result.missingExpected.slice(0, 20)) console.log('attendu absent', JSON.stringify(miss));
  process.exit(result.ok ? 0 : 1);
}
