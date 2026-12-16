// Le journal contient les requêtes IPC : une lecture postérieure au dernier
// geste est le signal observable que son résultat est repris par la vue.
export async function waitGraphImportSettled(page, events) {
  const deadline = Date.now() + 30_000;
  const button = page.getByRole('button', { name: /Créer un Écran/i }).first();
  let lastGesture = null;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    const journal = events.ipc();
    const gestures = journal.filter(entry => entry.cmd === 'apply_advanced_gesture');
    const latest = gestures.at(-1);
    if (latest !== lastGesture) {
      lastGesture = latest;
      quietSince = Date.now();
    }
    const layouts = ['apply-view-layout', 'apply-layout-to-authoring'];
    const layoutsSeen = layouts.every(name => gestures.some(entry => entry.body?.gesture?.gesture === name));
    const readAfter = latest && journal.some(entry => entry.cmd === 'read_advanced_graph_view' && entry.at > latest.at);
    // eslint-disable-next-line no-await-in-loop
    const enabled = await button.isVisible() && !await button.isDisabled();
    if (layoutsSeen && readAfter && enabled && Date.now() - quietSince >= 1000) return;
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(Math.max(1, Math.min(250, deadline - Date.now())));
  }
  throw new Error('Import graphe non stabilisé après 30 s : bouton Créer un Écran, deux rangements, lecture postérieure et seconde sans geste requis.');
}
