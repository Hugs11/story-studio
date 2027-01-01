import { useState } from 'react';
import { flushSync } from 'react-dom';

const NUMBER_PREFERENCE = 'data-number-preference';

// Closing the dialog can unmount the field before the persistence effect runs.
export function commitFocusedNumberPreference() {
  const field = globalThis.document?.activeElement;
  if (field?.hasAttribute?.(NUMBER_PREFERENCE)) flushSync(() => field.blur());
}

export function useNumberPreference(value, commit) {
  const [draft, setDraft] = useState(null);
  return {
    [NUMBER_PREFERENCE]: '',
    value: draft ?? value,
    onChange: event => {
      const raw = event.currentTarget.value;
      // Native steppers emit a plain input event, typing and deletion emit InputEvent.
      if (event.nativeEvent.type === 'input' && !('inputType' in event.nativeEvent) && raw !== '') {
        setDraft(null);
        commit(raw);
      } else {
        setDraft(raw);
      }
    },
    onBlur: event => {
      // An emptied field keeps the previous value.
      if (draft !== null && event.currentTarget.value) commit(event.currentTarget.value);
      setDraft(null);
    },
    onKeyDown: event => {
      if (event.key === 'Enter') event.currentTarget.blur();
    },
  };
}
