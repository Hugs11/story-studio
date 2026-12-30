// Clipboard partagé entre TreePanel et le diagramme complet.
// Singleton module-level : pas de prop-drilling, pas de Context.
const sharedClipboard = { current: null };

export function relocateSharedEntries(relocate) {
  const clip = sharedClipboard.current;
  if (!clip?.entries?.length) return;
  const project = { rootEntries: clip.entries };
  const moved = relocate(project);
  if (moved !== project) sharedClipboard.current = { ...clip, entries: moved.rootEntries };
}

export function useSharedClipboard() {
  return sharedClipboard;
}
