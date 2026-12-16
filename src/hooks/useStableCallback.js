import { useCallback, useLayoutEffect, useRef } from 'react';

// Rend une fonction d'identité stable qui appelle toujours la dernière version
// de `fn`. Sert à passer des gestionnaires à des composants mémoïsés sans les
// faire re-rendre à chaque rendu du parent. Une valeur absente reste absente,
// pour que les composants qui testent la présence d'un gestionnaire continuent
// de le faire.
export function useStableCallback(fn) {
  const ref = useRef(fn);
  useLayoutEffect(() => { ref.current = fn; });
  const stable = useCallback((...args) => ref.current?.(...args), []);
  return fn ? stable : fn;
}
