// Contrôle de couverture d'une capture : une route entièrement refusée ne doit jamais passer inaperçue.
//
// Le contrôle de format (`checkCaptureFormat`) ne regarde que la forme des lignes. Celui-ci regarde ce qu'elles disent :
//   1. tout refus doit être attendu (fichier versionné `refus-attendus.json`) ; un refus non listé, ou un refus de
//      précondition du harnais (`ORACLE_PRECONDITION_REFUSED`), est un échec ;
//   2. par route, famille et rôle, au moins un enregistrement `ok`, sauf si tous les enregistrements du groupe sont des
//      refus attendus (le rôle `pair` n'existe que pour des refus voulus) ;
//   3. une famille déclarée au manifeste (témoin, corpus, projet, pack) doit avoir des enregistrements dans chaque route
//      qui la traite ; chaque projet et chaque pack donnés, un enregistrement par route qui le traite.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonl } from './compare.mjs';

export const PRECONDITION_CODE = 'ORACLE_PRECONDITION_REFUSED';
export const EXPECTED_REFUSALS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'refus-attendus.json');

// Ce que chaque route traite, comme `routes::applies` côté Rust (`kind` du manifeste).
const ACCEPTS = {
  menus: ['sound', 'project'], simple: ['sound', 'project'], graphe: ['sound'], agregat: ['sound'],
  'envoi-catalogue': ['sound', 'pack'], 'envoi-projet': ['sound', 'project'], pastille: ['sound'], verificateur: ['sound', 'pack'],
};
const KIND_OF_FAMILY = { temoin: 'sound', corpus: 'sound', projet: 'project', pack: 'pack' };
// Un projet enregistré n'est traité que par la route de son type (menus ou Simplifié) : les projets donnés sont des
// projets par menus, la route `simple` n'en produit aucun enregistrement.
const NO_RECORD_BY_DESIGN = new Set(['simple|projet']);

export function loadExpectedRefusals(file = EXPECTED_REFUSALS_FILE) {
  return JSON.parse(readFileSync(file, 'utf8')).regles;
}

const extensionOf = id => (/\.([A-Za-z0-9]+)$/.exec(id)?.[1] ?? '').toLowerCase();

// Une règle vise une route, des entrées (identifiants exacts ou extensions), des rôles facultatifs et des codes.
export function matchRule(rule, record) {
  if (rule.route !== record.route) return false;
  if (rule.roles && !rule.roles.includes(record.role)) return false;
  if (!rule.codes.includes(record.refusal?.code)) return false;
  const byId = rule.inputs?.includes(record.input);
  const byExtension = rule.extensions?.includes(extensionOf(record.input)) && record.family === (rule.family ?? record.family);
  return Boolean(byId || byExtension);
}

export function isExpectedRefusal(rules, record) {
  return record.refusal?.code !== PRECONDITION_CODE && rules.some(rule => matchRule(rule, record));
}

export function readCapture(dir) {
  return ['menus', 'simple', 'graphe', 'agregat', 'envoi-catalogue', 'envoi-projet', 'pastille', 'verificateur']
    .flatMap(route => { try { return readJsonl(join(dir, `${route}.jsonl`)); } catch { return []; } });
}

// `routes` : les routes capturées ; `inputs` : le manifeste des entrées ; `records` : les enregistrements.
// `presence: false` (fumée) : la présence des familles et des entrées données n'est pas exigée, la fumée ne capture que
// quelques témoins ; refus attendus et « au moins un ok » par route, famille et rôle présents restent contrôlés.
export function checkCoverage({ records, inputs, routes, rules, presence = true }) {
  const problems = [];
  const unexpected = records.filter(r => r.outcome === 'refused' && !isExpectedRefusal(rules, r));
  const grouped = new Map();
  for (const r of unexpected) {
    const key = `${r.route} ${r.refusal?.code}`;
    const entry = grouped.get(key) ?? { count: 0, example: `${r.input} (${r.role})` };
    entry.count += 1;
    grouped.set(key, entry);
  }
  for (const [key, { count, example }] of grouped) problems.push(`refus non attendu : ${key} x${count}, par exemple ${example}`);

  const groups = new Map();
  for (const r of records) {
    const key = `${r.route}|${r.family}|${r.role}`;
    const g = groups.get(key) ?? { ok: 0, refused: 0, expected: 0 };
    if (r.outcome === 'ok') g.ok += 1; else { g.refused += 1; if (isExpectedRefusal(rules, r)) g.expected += 1; }
    groups.set(key, g);
  }
  for (const [key, g] of groups) {
    if (g.ok === 0 && g.expected !== g.refused) problems.push(`aucun enregistrement « ok » : route|famille|rôle ${key} (${g.refused} refus)`);
  }

  const seen = new Set(records.map(r => `${r.route}|${r.family}`));
  const seenInput = new Set(records.map(r => `${r.route}|${r.input}`));
  for (const route of presence ? routes : []) {
    for (const family of new Set(inputs.map(i => i.family))) {
      if (!ACCEPTS[route]?.includes(KIND_OF_FAMILY[family])) continue;
      if (NO_RECORD_BY_DESIGN.has(`${route}|${family}`)) continue;
      if (!seen.has(`${route}|${family}`)) problems.push(`famille déclarée sans enregistrement : ${family} dans ${route}`);
    }
    for (const input of inputs.filter(i => ['projet', 'pack'].includes(i.family))) {
      if (!ACCEPTS[route]?.includes(KIND_OF_FAMILY[input.family]) || NO_RECORD_BY_DESIGN.has(`${route}|${input.family}`)) continue;
      if (!seenInput.has(`${route}|${input.id}`)) problems.push(`entrée donnée sans enregistrement : ${input.id} dans ${route}`);
    }
  }
  return { problems, unexpected: unexpected.length };
}

// Verdict d'un répertoire de capture.
export function coverageOf(dir, inputs, routes, rules = loadExpectedRefusals(), { presence = true } = {}) {
  const records = readCapture(dir).filter(r => routes.includes(r.route));
  return checkCoverage({ records, inputs, routes, rules, presence });
}
