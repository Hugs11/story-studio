import { createContext, useCallback, useState } from 'react';

export const AudioDialogContext = createContext(null);

// Both inspectors can unmount while playback changes the selection.
export function AudioFieldDialogs({ children, projectEpoch }) {
  const [dialog, setDialog] = useState(null);
  const show = useCallback(content => setDialog(content && { projectEpoch, content }), [projectEpoch]);
  return (
    <AudioDialogContext.Provider value={show}>
      {children}
      {dialog?.projectEpoch === projectEpoch && dialog?.content}
    </AudioDialogContext.Provider>
  );
}
