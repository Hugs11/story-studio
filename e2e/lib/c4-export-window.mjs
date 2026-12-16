// Le refus peut se produire avant tout apply_advanced_gesture : une lecture
// IPC lancée APRÈS la touche E sert donc de borne supérieure du geste.
export function exportWindowEvidence(ipc, { keyStartedAt, markerIndex }) {
  const start = ipc.findIndex(entry => entry.cmd === 'export_advanced_pack');
  const end = ipc.findIndex((entry, index) => index > start && (
    entry.cmd === 'catalogue_record_generation'
    || (entry.cmd === 'audio_output_notify' && entry.body?.notification === 'done')
  ));
  const marker = ipc[markerIndex];
  const observed = start >= 0 && end > start && markerIndex > start && markerIndex < end
    && marker?.cmd === 'read_advanced_graph_view'
    && ipc[start].at <= keyStartedAt && keyStartedAt <= marker.at
    && marker.at < ipc[end].at;
  return { observed, exportStart: ipc[start] ?? null, exportEnd: ipc[end] ?? null,
    keyStartedAt, marker: marker ?? null,
    reason: observed ? 'geste borné par les IPC de l’export' : 'fenêtre non observée' };
}
