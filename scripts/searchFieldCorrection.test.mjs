import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'espree';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SEARCH_INPUT_PROPS } from '../src/components/common/searchInputProps.js';

const components = fileURLToPath(new URL('../src/', import.meta.url));

// File and value expression of every search field of the app.
const SEARCH_FIELDS = [
  'components/AdvancedWorkspace/NodePicker.jsx query',
  'components/AudioWorkshop/WorkshopMediaPanel.jsx query',
  'components/Catalogue/CatalogueToolbar.jsx view.query',
  'components/MediaExplorer/MediaExplorerImpl.jsx query',
  'components/MissingMediaRelink/MissingMediaRelinkModal.jsx query',
  'components/Pictograms/PictogramLibrary.jsx query',
  'components/PodcastImport/PodcastImportFunnel.jsx query',
  'components/PodcastImport/PodcastImportFunnel.jsx search.value',
  'components/PodcastImport/PodcastImportModal.jsx query',
  'components/PodcastImport/PodcastImportModal.jsx search.value',
  'components/StorySettingsModal/KeyboardShortcutsModal.jsx query',
  'components/TreePanel/TreeSearchBar.jsx searchTerm',
  'components/YoutubeImport/YoutubeImportFunnel.jsx query',
  'components/common/AssociatePopover.jsx query',
  'components/diagram/diagram/DiagramSearch.jsx term',
];

function inputs(source) {
  const found = [];
  (function visit(node) {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'JSXOpeningElement' && node.name.name === 'input') found.push(node);
    Object.values(node).forEach((child) => { if (child && typeof child === 'object') visit(child); });
  })(parse(source, { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true }, range: true }));
  return found.map(({ attributes }) => {
    const attribute = (name) => attributes.find((item) => item.name?.name === name)?.value;
    const value = attribute('value')?.expression;
    return {
      value: value ? source.slice(...value.range) : '',
      type: attribute('type')?.value,
      shared: attributes.some((item) => item.type === 'JSXSpreadAttribute' && item.argument.name === 'SEARCH_INPUT_PROPS'),
      overrides: attributes.map((item) => item.name?.name).filter((name) => name in SEARCH_INPUT_PROPS),
    };
  });
}

const allInputs = readdirSync(components, { recursive: true }).filter((file) => file.endsWith('.jsx')).flatMap((file) => (
  inputs(readFileSync(`${components}${file}`, 'utf8'))
    .map((input) => ({ ...input, id: `${file.replaceAll('\\', '/')} ${input.value}` }))
));

test('the shared search attributes reach the DOM', () => {
  const html = renderToStaticMarkup(createElement('input', SEARCH_INPUT_PROPS)).toLowerCase();
  assert.match(html, /autocorrect="off"/);
  assert.match(html, /spellcheck="false"/);
  assert.match(html, /autocomplete="off"/);
});

for (const id of SEARCH_FIELDS) {
  test(`system text correction is off: ${id}`, () => {
    const matches = allInputs.filter((input) => input.id === id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].shared, true);
    assert.deepEqual(matches[0].overrides, []);
  });
}

test('only the listed search fields use the shared attributes, and none is missing', () => {
  const searches = allInputs.filter((input) => input.shared || input.type === 'search'
    || /(^|\.)(query|term|searchTerm)$|^search\./.test(input.value));
  assert.deepEqual(searches.map((input) => input.id).sort(), [...SEARCH_FIELDS].sort());
});
