import { useEffect, useSyncExternalStore } from 'react';
import { initialFilterState, filterStateReducer } from '../store/catalogue/filterState.js';

// Session lifetime exceeds CatalogueScreen's mounting lifetime. The editing
// flow must reuse this hook when returning to the catalogue; no storage write occurs here.
let session = initialFilterState();
const listeners = new Set();
const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
const snapshot = () => session;
function dispatch(action) {
  session = filterStateReducer(session, action);
  for (const listener of listeners) listener();
}
export function useCatalogueFilters({ tags, revision } = {}) {
  const state = useSyncExternalStore(subscribe, snapshot, snapshot);
  const selected = state.filters.tags;
  const items = revision != null && tags?.revision === revision && !tags.error ? tags.items : null;
  useEffect(() => {
    if (!selected.ids.length || !items) return;
    const available = new Set(items.map(tag => tag.id));
    const ids = selected.ids.filter(id => available.has(id));
    if (ids.length !== selected.ids.length && session.filters.tags === selected) {
      dispatch({ type: 'set', family: 'tags', value: { ...selected, ids } });
    }
  }, [selected, items]);
  return { state, dispatch };
}
