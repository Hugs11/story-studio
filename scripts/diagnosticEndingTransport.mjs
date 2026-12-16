// Régression C13 : les DTO et la vérification viennent du moteur parent Rust.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { buildGraphIndex } from '../src/store/advancedGraphView/graphViewModel.js';
import { resolutionsForDiagnostic } from '../src/store/advancedAuthoring/diagnosticResolutions.js';

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const view = await receive();
const explicitHome = process.argv[2] === 'explicit-home';
if (explicitHome) {
  assert.equal(view.stages.length, 2);
} else {
  assert.equal(view.stages.length, 1);
}
assert.deepEqual(view.diagnostics.map(({ code }) => code), ['OK_WITHOUT_USABLE_DESTINATION']);
const [resolution] = resolutionsForDiagnostic({
  diagnostic: view.diagnostics[0], view, index: buildGraphIndex(view),
});
assert.equal(resolution.id, 'make-ending');
process.stdout.write(`${JSON.stringify(resolution.gesture)}\n`);
const repaired = await receive();
assert.deepEqual(repaired.diagnostics, []);
if (explicitHome) {
  const [entry, target] = repaired.stages;
  assert.equal(entry.controls.ok.value, false);
  assert.equal(entry.controls.autoplay.value, false);
  assert.equal(entry.controls.home.value, true);
  assert.deepEqual(entry.homeTransition, view.stages[0].homeTransition);
  assert.equal(entry.homeTransition.presence, 'value');
  assert.equal(entry.homeTransition.resolvedStagePath, target.path);
  assert.equal(target.name.value, 'Écran 2');
} else {
  for (const control of ['ok', 'autoplay', 'home']) {
    assert.equal(repaired.stages[0].controls[control].value, false);
  }
}
