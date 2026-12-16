// Statistique du banc apparié : intervalle à 95 % des écarts appariés et verdict.
// Fonctions pures : aucune horloge, aucun processus.

// Quantile bilatéral à 95 % de la loi de Student, pour 1 à 30 degrés de liberté (au-delà : 1,96).
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131,
  2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];

export const MIN_PAIRS = 10;
export const MAX_PAIRS = 30;
export const RELATIVE_THRESHOLD = 1.03; // +3 % par consommateur
export const SHORT_TITLE_ABSOLUTE_MS = 20; // +20 ms pour le titre court
export const MEMORY_LIMIT_MB = 64; // +64 Mo sur le pic de mémoire

export function tQuantile(degrees) {
  if (degrees < 1) return Infinity;
  return degrees <= T95.length ? T95[degrees - 1] : 1.96;
}

// Moyenne et intervalle à 95 % d'une série d'écarts.
export function interval(values) {
  const n = values.length;
  if (n < 2) return { n, mean: values[0] ?? NaN, low: -Infinity, high: Infinity };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (n - 1);
  const half = tQuantile(n - 1) * Math.sqrt(variance / n);
  return { n, mean, low: mean - half, high: mean + half };
}

// Paires `{a, b}` en millisecondes (A = référence, B = binaire modifié). Intervalle sur le logarithme du rapport b/a.
export function logRatioInterval(pairs) {
  const logs = pairs.map(({ a, b }) => Math.log(b / a));
  const result = interval(logs);
  return { ...result, ratio: Math.exp(result.mean), ratioLow: Math.exp(result.low), ratioHigh: Math.exp(result.high) };
}

export function differenceInterval(pairs) {
  return interval(pairs.map(({ a, b }) => b - a));
}

// Verdict d'une série. `absoluteMs` (titre court) : seuil en millisecondes sur l'écart moyen ; sinon rapport.
// 'passé' : la borne haute reste sous le seuil ; 'régression' : la borne basse le dépasse ; sinon 'indécis'.
export function verdict(pairs, { relative = RELATIVE_THRESHOLD, absoluteMs } = {}) {
  if (pairs.length < 2) return { verdict: 'indécis', n: pairs.length, extend: true };
  let stats;
  let high;
  let low;
  let threshold;
  if (absoluteMs !== undefined) {
    stats = differenceInterval(pairs);
    [low, high, threshold] = [stats.low, stats.high, absoluteMs];
  } else {
    stats = logRatioInterval(pairs);
    [low, high, threshold] = [stats.low, stats.high, Math.log(relative)];
  }
  const label = high < threshold ? 'passé' : low > threshold ? 'régression' : 'indécis';
  return { verdict: label, n: pairs.length, ...stats, threshold, extend: label === 'indécis' && pairs.length < MAX_PAIRS };
}

// Pic de mémoire : paires `{a, b}` en Mo (A = référence, B = binaire modifié) ; l'écart des pics doit rester sous `limitMb`.
export function memoryVerdict(pairs, { limitMb = MEMORY_LIMIT_MB } = {}) {
  if (pairs.length < 2) return { verdict: 'indécis', n: pairs.length };
  const stats = differenceInterval(pairs);
  const label = stats.high < limitMb ? 'passé' : stats.low > limitMb ? 'régression' : 'indécis';
  return { verdict: label, n: pairs.length, ...stats, limit: limitMb };
}

// Essai ancien/ancien : l'intervalle doit tenir dans ±seuil, sinon la machine n'est pas au repos.
export function noiseVerdict(pairs, { relative = RELATIVE_THRESHOLD, absoluteMs } = {}) {
  if (pairs.length < 2) return { quiet: false, n: pairs.length, extend: true };
  const stats = absoluteMs !== undefined ? differenceInterval(pairs) : logRatioInterval(pairs);
  const limit = absoluteMs !== undefined ? absoluteMs : Math.log(relative);
  const quiet = stats.high < limit && stats.low > -limit;
  return { quiet, n: pairs.length, ...stats, limit, extend: !quiet && pairs.length < MAX_PAIRS };
}

// Ordre ABBA : la paire d'indice pair passe A puis B, la suivante B puis A.
export function pairOrder(index) {
  return index % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
}

// Joue des paires jusqu'à décision : au moins `min`, au plus `max`, prolongées tant que le verdict est indécis.
// `measure(order, index)` rend `{ a, b }` pour la paire. `decide` rend `{ extend }`.
export async function runPairs(measure, decide, { min = MIN_PAIRS, max = MAX_PAIRS, onPair = () => {} } = {}) {
  const pairs = [];
  let result;
  for (let index = 0; index < max; index += 1) {
    pairs.push(await measure(pairOrder(index), index));
    result = decide(pairs);
    await onPair(pairs, result);
    if (pairs.length < min) continue;
    if (!result.extend) break;
  }
  return { pairs, result: result ?? decide(pairs) };
}
