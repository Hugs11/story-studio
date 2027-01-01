import { useRef } from 'react';

export function useBackdropClick(onClose) {
  const pressedOnBackdrop = useRef(false);
  return {
    onMouseDown(event) {
      pressedOnBackdrop.current = event.target === event.currentTarget;
    },
    onClick(event) {
      if (pressedOnBackdrop.current && event.target === event.currentTarget) onClose?.(event);
    },
  };
}
