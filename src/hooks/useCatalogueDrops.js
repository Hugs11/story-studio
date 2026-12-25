import { useCallback, useEffect, useRef, useState } from 'react';
import { cardTitle } from '../store/catalogue/entryModel.js';
import { dropGauge, dropIndex, sendPositions, sendRefusal } from '../store/catalogue/luniiSend.js';
import { dropTargetOf, sendRowKey } from '../store/catalogue/luniiDndTargets.js';
import { managedWorkspace } from '../store/catalogue/managedWorkspace.js';
import { basename } from '../utils/fileUtils.js';
import { dropElementAt, inModal } from '../utils/osDropTarget.js';
import { readPathKinds } from '../utils/packFolder.js';
import { subscribeFolderDrops } from './useFileDialog.js';

const PACK = /\.(zip|7z)$/i;
const UNREADABLE = 'CATALOG_PACK_READ_FAILED';

/** What a native drop holds. Without `kinds` (no engine answer), the extension decides. */
export function sortDrop(paths, kinds) {
  const folders = paths.filter(path => (kinds ? kinds.get(path) === 'folder' : !PACK.test(path)));
  const packs = paths.filter(path => PACK.test(path) && !folders.includes(path));
  return { folders, packs, others: paths.filter(path => !folders.includes(path) && !packs.includes(path)) };
}

/**
 * The single native drop listener of the catalogue screen. Folders become
 * sources (`addFolders`); pack files are added one after the other, then their
 * cards are shown (`landing`) and, dropped on a Lunii, sent through
 * `lunii.send.sendCards` like dragged cards. `over` is the panel's drop
 * invitation, `notice` the message to show. Packs are ignored under a modal.
 */
export function useCatalogueDrops({ api, cards, revision, loadError = null, refresh, addFolders, lunii, onNotice, onError,
  subscribe = subscribeFolderDrops, kindsOf = readPathKinds, elementAt = dropElementAt, workspace = managedWorkspace }) {
  const [notice, setNotice] = useState(null);
  const [over, setOver] = useState(null);
  const [pending, setPending] = useState(null);
  const [landing, setLanding] = useState(null);
  const latest = useRef({});
  latest.current = { api, refresh, addFolders, lunii, onNotice, onError, kindsOf, elementAt, workspace };
  const stopped = useRef(false);
  const queue = useRef(Promise.resolve());
  const hovering = useRef(0);
  const landed = useRef(null);

  const addPacks = useCallback(async (paths, hit) => {
    const added = [], present = [], refused = [];
    let reached = 0, failure = null;
    // Chaque pack déposé est ajouté, même si l'écran se ferme entre-temps ; seuls l'affichage et l'envoi s'arrêtent.
    for (const path of paths) {
      setNotice({ phase: 'adding', name: basename(path) });
      try {
        const result = await latest.current.api.addPack({ path, workspaceDir: await latest.current.workspace() });
        (result.alreadyPresent ? present : added).push(...result.ficheIds);
        reached = Math.max(reached, result.catalogueRevision);
      } catch (error) {
        if (error?.code === UNREADABLE) refused.push(basename(path));
        else failure ??= error;
      }
    }
    if (stopped.current) return;
    if (failure) latest.current.onError?.(failure);
    const ids = [...new Set([...added, ...present])];
    if (!ids.length) { setNotice(refused.length ? { phase: 'done', added: [], present: [], refused } : null); return; }
    // The next drop waits until these cards are on screen.
    await new Promise(resolve => {
      landed.current = resolve;
      setPending({ ids, added: new Set(added), refused, revision: reached, hit, resolve });
      void latest.current.refresh?.();
    });
  }, []);

  useEffect(() => {
    if (!pending || (!loadError && !(revision >= pending.revision))) return;
    const { ids, added, refused, hit, resolve } = pending;
    setPending(null);
    const shown = ids.map(id => cards.find(card => card.id === id)).filter(Boolean);
    const titles = list => list.map(card => cardTitle(card));
    setNotice(shown.length || refused.length ? { phase: 'done', refused, added: titles(shown.filter(card => added.has(card.id))), present: titles(shown.filter(card => !added.has(card.id))) } : null);
    if (shown.length) setLanding({ ids: shown.map(card => card.id) });
    const device = hit?.deviceId ? latest.current.lunii.luniiDevices.find(item => item.id === hit.deviceId) : null;
    if (device && shown.length) {
      if (hit.kind === 'tab') latest.current.lunii.store.selectDevice(device.id);
      void latest.current.lunii.send.sendCards(device.id, shown.map(card => card.id), current => dropIndex(current, sendRowKey(hit)));
    }
    resolve();
  }, [pending, cards, revision, loadError]);

  const drop = useCallback(async (paths, point) => {
    setOver(null);
    hovering.current = 0;
    const element = point ? latest.current.elementAt(point) : null;
    const hit = dropTargetOf(element);
    const { folders, packs, others } = sortDrop(paths, await latest.current.kindsOf(paths));
    if (stopped.current) return;
    if (folders.length) void latest.current.addFolders(folders);
    if (point && (!element || inModal(element))) return;
    if (others.length) latest.current.onNotice?.({ key: 'catalogue:drop.accepted.message', params: {} });
    if (packs.length) queue.current = queue.current.then(() => addPacks(packs, hit));
  }, [addPacks]);

  const hover = useCallback((point, paths) => {
    // Only the first event of a drag names the files.
    if (paths) hovering.current = paths.filter(path => PACK.test(path)).length;
    const hit = point && hovering.current ? dropTargetOf(latest.current.elementAt(point)) : null;
    const device = hit?.deviceId ? latest.current.lunii.luniiDevices.find(item => item.id === hit.deviceId) : null;
    if (!device || sendRefusal(device)) { setOver(null); return; }
    const count = hovering.current, rowKey = sendRowKey(hit), index = dropIndex(device, rowKey);
    setOver(previous => (previous?.deviceId === device.id && previous.index === index && previous.count === count ? previous
      : { deviceId: device.id, index, rowKey, count, position: sendPositions(device, index, 1)[0], gauge: dropGauge(device, { bytes: 0, unknown: count }) }));
  }, []);

  useEffect(() => {
    stopped.current = false;
    let released = false;
    let release;
    void subscribe((paths, point) => { if (!released) void drop(paths, point); }, (point, paths) => { if (!released) hover(point, paths); })
      .then(stop => { if (released) stop(); else release = stop; })
      .catch(() => { /* Pas de dépôt natif dans l'aperçu web. */ });
    return () => { released = true; stopped.current = true; landed.current?.(); release?.(); };
  }, [subscribe, drop, hover]);

  return { over, landing, notice, dismiss: useCallback(() => setNotice(null), []) };
}
