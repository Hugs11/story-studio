import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
const { useCatalogueView } = await import('../src/hooks/useCatalogueView.js');
const { compactTagLabel } = await import('../src/store/catalogue/filterState.js');

test('only a matching tag snapshot prunes the active filter', () => {
  let revision = null;
  let tags = { revision: null, items: [] };
  const hook = runner(() => useCatalogueView([], { revision, tags }));
  const { dispatch } = hook.render();
  hook.flush();
  dispatch({ type: 'set', family: 'tags', value: { ids: ['a', 'b'] } });
  const check = expected => {
    hook.render();
    hook.flush();
    assert.deepEqual(hook.render().filters.tags.ids, expected);
    hook.flush();
  };
  check(['a', 'b']);
  revision = 2;
  check(['a', 'b']);
  tags = { revision: 1, items: [] };
  check(['a', 'b']);
  tags = { revision: 2, items: [], error: new Error('offline') };
  check(['a', 'b']);
  tags = { revision: 2, items: [{ id: 'b', label: 'Books' }] };
  assert.equal(compactTagLabel(['a', 'b'], tags.items), 'Books');
  check(['b']);
  tags = { revision: 3, items: [] };
  check(['b']);
  revision = 3;
  check([]);
  hook.unmount();
});
