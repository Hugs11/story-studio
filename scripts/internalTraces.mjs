// Internal traces that must never reach the public repository: personal paths,
// agent names, working vocabulary. Shared by the tracked-files test and by the
// local check that runs before a push.
// Patterns are split into fragments so this definition does not match itself.
const patterns = [
  ['décision', ' Hu', 'gs'].join(''),
  ['orches', 'trateur'].join(''),
  String.fromCodePoint(0x1f64b),
  ['H10', 'b'].join(''),
  ['super', 'boki'].join(''),
];
const forbidden = new RegExp(patterns.join('|'), 'iu');
// Personal paths and local working folders (case ignored).
const localPaths = [
  ['/home/', 'hugs'].join(''),
  ['/Users/', 'hugs'].join(''),
  ['C:\\\\{1,2}Users\\\\{1,2}', 'hugs'].join(''),
  ['ss-', 'tmp'].join(''),
];
// Agent names, whole words with their capital: "contrastRatio" does not count.
// "Opus" (audio codec) and "Fable" (story) have a common meaning here: not checked.
const agentNames = [
  ['As', 'tra'], ['Co', 'dex'], ['Son', 'net'], ['Cla', 'ude'], ['Anthro', 'pic'],
].map((parts) => parts.join(''));
// Working vocabulary: named decision maker, batch or work numbers, internal documents.
const internalWork = [
  ['\\bHu', 'gs\\b'],
  ['contre', '-revue'],
  ['\\bnº ?\\d+, ', 'lot'],
  ['\\blots? ', 'L\\d'],
  ['manifeste ', 'L\\d'],
  ['(?://|\\*|#)\\s*', 'L\\d[a-c]?\\b *[:,]'],
  ['\\bHAND', 'OFF\\b'],
  ['\\bSUI', 'VI\\.md'],
  ['Docu', 'mentation/'],
].map((parts) => parts.join(''));
const forbiddenPath = new RegExp(localPaths.join('|'), 'iu');
const forbiddenAgent = new RegExp(`\\b(?:${agentNames.join('|')})\\b`, 'u');
const forbiddenWork = new RegExp(internalWork.join('|'), 'u');

// These two comments belong to a historical source used as an equivalence
// oracle. Only these exact texts are tolerated in that fixture.
const historicalFixture = 'scripts/fixtures/tree-diagram-fr-base-sources.json';
const historicalComments = [
  '// Extraite de TreePanel.jsx pour reduire la surface du composant ' + patterns[1] + '.',
  "// Extrait de FullDiagramTree.jsx pour reduire la surface de l'" + patterns[1] + '.',
];

export function lineHasInternalTrace(line) {
  return forbidden.test(line) || forbiddenPath.test(line) || forbiddenAgent.test(line) || forbiddenWork.test(line);
}

// Vendored tools and third-party licence texts are not ours to rewrite.
export function isExemptFromTraceCheck(path) {
  return path.startsWith(['Docu', 'mentation/'].join('')) || path.startsWith('src-tauri/tools/')
    || /(?:^|\/)(?:licenses?|notices?)(?:\/|[._-]|$)/i.test(path)
    || /(?:^|\/)THIRD_PARTY_[^/]+/i.test(path);
}

export function withoutToleratedTraces(path, content) {
  if (path !== historicalFixture) return content;
  let result = content;
  for (const comment of historicalComments) result = result.replace(comment, '');
  return result;
}
