import { useEffect, useReducer, useRef, useState } from 'react';
import { emptyUndo, undoState } from '../store/catalogue/undoState.js';
import { catalogueDataApi } from '../store/catalogue/catalogueDataApi.js';
export function useCatalogueUndo(revision, onError) {
  const [notice, setNotice] = useState(null);
  const [state, dispatch] = useReducer(undoState, undefined, emptyUndo);
  const latest = useRef({ loaded: false, token: null });
  useEffect(() => {
    let active = true;
    const requestedAfter = latest.current;
    catalogueDataApi.lastUndo().then(outcome => {
      if (!active || latest.current !== requestedAfter) return;
      const token = outcome.undoToken ?? null;
      if (requestedAfter.loaded && token !== requestedAfter.token) {
        setNotice(token ? { token } : null);
      }
      latest.current = { loaded: true, token };
      dispatch({ type: 'outcome', outcome });
    }, onError);
    return () => { active = false; };
  }, [revision, onError]);
  function remember(outcome) {
    if (outcome.report?.rejected?.length) return;
    const token = outcome.undoToken ?? null;
    latest.current = { loaded: true, token };
    dispatch({ type: 'outcome', outcome });
    setNotice(token ? { token, count: outcome.affectedCardIds?.length } : null);
  }
  function done() {
    latest.current = { loaded: true, token: null };
    dispatch({ type: 'undone' });
    setNotice(null);
  }
  return { state, notice, remember, done, dismiss: () => setNotice(null), fail: error => dispatch({ type: 'error', error }) };
}
