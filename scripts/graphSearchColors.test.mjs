import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import './chromeBench.mjs';
import { runner } from './reactHookDriver.mjs';
import { openNotebook, closeNotebook } from './chromeBenchJsx.mjs';
import { sampleView } from './advancedViewFixtures.mjs';
import { buildGraphIndex } from '../src/store/advancedGraphView/graphViewModel.js';

const doubles = new Map([
  ['react-i18next', 'export const useTranslation = () => ({ i18n: { resolvedLanguage: "fr" } }), Trans = null;'],
]);
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/GraphSearchPanel.jsx') && doubles.has(specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(doubles.get(specifier)), shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const { default: GraphSearchPanel } = await import('../src/components/AdvancedGraphCanvas/GraphSearchPanel.jsx');

test('graph search drops only missing colors', () => {
  const view = sampleView();
  const entries = buildGraphIndex(view).entries;
  let search = () => ({ results: entries, total: entries.length });
  const panel = runner(() => GraphSearchPanel({ search, counts: view.counts, searchActive: true }));
  function render() {
    openNotebook();
    panel.render();
    panel.flush();
    return closeNotebook().find(({ props }) => props.onToggleColor).props;
  }
  const red = '#e24b4a';
  const blue = '#3d9be9';
  entries[0].node.personalColor = red;
  entries[1].node.personalColor = blue;
  const bar = render();
  bar.onToggleColor(red);
  bar.onToggleColor(blue);
  assert.deepEqual(render().selectedColors, new Set([red, blue]));
  for (const [i, remaining] of [[0, [blue]], [1, []]]) {
    entries[i].node.personalColor = null;
    search = () => ({ results: entries, total: entries.length });
    render();
    assert.deepEqual(render().selectedColors, new Set(remaining));
  }
});
