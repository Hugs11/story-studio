import { useState, useRef, useCallback, useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { presentCatalogueCell } from '../i18n/cataloguePresentation.js';
import { bytesCell } from '../store/catalogue/detailsRow.js';
import { KEYS, read, write, remove } from '../store/persistentSettings';
import { pathKey } from '../utils/fileUtils';
import { FILE_CHANGED_EVENT } from '../store/fileMetadataCache';
import {
  isProbeEntryCurrent,
  isProbeEntryFresh,
  partitionProbeResults,
  probeStampOf,
} from '../utils/mediaProbeCache';

const CACHE_PREFIX = KEYS.MEDIA_METADATA_PREFIX;

function readCache(path) {
  const data = read(CACHE_PREFIX + pathKey(path), { parse: JSON.parse });
  if (!data) return null;
  if (!isProbeEntryFresh(data)) {
    remove(CACHE_PREFIX + pathKey(path));
    return null;
  }
  return data;
}

function writeCache(meta, stamp) {
  write(
    CACHE_PREFIX + pathKey(meta.path),
    { ...meta, stamp: stamp ?? undefined, ts: Date.now() },
    { serialize: JSON.stringify },
  );
}

// Empreintes courantes d'un lot de chemins, relevées par le moteur (les
// capacités du plugin fs n'autorisent pas `stat`). Une clé absente = illisible.
async function readStamps(paths) {
  const stamps = new Map();
  try {
    const rows = await invoke('media_file_stamps', { paths });
    for (const row of rows) stamps.set(pathKey(row.path), probeStampOf(row));
  } catch {
    // Sans empreinte, seule la durée de vie du cache protège.
  }
  return stamps;
}

export function fmtSize(bytes) {
  return bytes ? presentCatalogueCell(bytesCell(bytes)) : '—';
}

export function fmtHz(hz) {
  if (!hz) return '';
  return hz >= 1000 ? `${(Math.round(hz / 100) / 10)} kHz` : `${hz} Hz`;
}

export function useMediaMetadata() {
  const [meta, setMeta] = useState(new Map());
  const pendingRef = useRef(new Set());
  const inFlightRef = useRef(new Set());
  const timerRef = useRef(null);

  const invalidatedRef = useRef(new Set());
  const validationRef = useRef(new Map());
  const validationTimerRef = useRef(null);
  const flushRef = useRef(null);

  const queueProbe = useCallback((path) => {
    pendingRef.current.add(path);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => flushRef.current?.(), 300);
  }, []);

  const flushBatch = useCallback(async () => {
    const toProbe = [...pendingRef.current].filter((p) => !inFlightRef.current.has(pathKey(p)));
    pendingRef.current.clear();
    if (!toProbe.length) return;

    toProbe.forEach((p) => inFlightRef.current.add(pathKey(p)));
    let stale = [];
    try {
      const results = await invoke('probe_media_files', { paths: toProbe });
      // Un fichier signalé modifié pendant le vol : son résultat est périmé,
      // ni affiché ni mis en cache, et le fichier est resondé.
      const split = partitionProbeResults(results, invalidatedRef.current, pathKey);
      stale = split.stale;
      for (const r of stale) invalidatedRef.current.delete(pathKey(r.path));
      setMeta((prev) => {
        const next = new Map(prev);
        for (const r of split.fresh) {
          writeCache(r, probeStampOf(r));
          next.set(pathKey(r.path), r);
        }
        return next;
      });
    } catch {
      // Probe errors are non-fatal — columns show "—"
    } finally {
      toProbe.forEach((p) => {
        inFlightRef.current.delete(pathKey(p));
        invalidatedRef.current.delete(pathKey(p));
      });
    }
    for (const r of stale) queueProbe(r.path);
  }, [queueProbe]);

  useEffect(() => { flushRef.current = flushBatch; }, [flushBatch]);

  // Valide en un appel les entrées de cache affichées depuis le dernier lot :
  // celles dont le fichier a changé sont écartées puis resondées.
  const validateCached = useCallback(async () => {
    const batch = [...validationRef.current.values()];
    validationRef.current.clear();
    if (!batch.length) return;
    const stamps = await readStamps(batch.map((b) => b.path));
    const outdated = batch.filter((b) => !isProbeEntryCurrent(b.cached, stamps.get(pathKey(b.path)) ?? null));
    if (!outdated.length) return;
    setMeta((prev) => {
      const next = new Map(prev);
      for (const b of outdated) {
        remove(CACHE_PREFIX + pathKey(b.path));
        if (next.get(pathKey(b.path)) === b.cached) next.delete(pathKey(b.path));
      }
      return next;
    });
    for (const b of outdated) queueProbe(b.path);
  }, [queueProbe]);

  const markForProbe = useCallback((path) => {
    const key = pathKey(path);
    if (inFlightRef.current.has(key)) return;

    const cached = readCache(path);
    if (cached) {
      setMeta((prev) => {
        if (prev.has(key)) return prev;
        const next = new Map(prev);
        next.set(key, cached);
        return next;
      });
      // La valeur en cache s'affiche tout de suite ; la validation part en lot.
      validationRef.current.set(key, { path, cached });
      clearTimeout(validationTimerRef.current);
      validationTimerRef.current = setTimeout(() => { void validateCached(); }, 100);
      return;
    }

    queueProbe(path);
  }, [queueProbe, validateCached]);

  // Un fichier réécrit sous le même chemin (édition audio, remplacement) rend
  // sa sonde périmée : on la jette et on resonde ce qui était affiché.
  useEffect(() => {
    function handleFileChanged(event) {
      const changed = event?.detail?.path;
      if (!changed) return;
      const key = pathKey(changed);
      // Aucune décision ne dépend de l'état affiché ou des sondes en vol : on
      // jette toujours la valeur connue et on resonde.
      remove(CACHE_PREFIX + key);
      validationRef.current.delete(key);
      setMeta((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
      // En vol : le lot en cours rendra un résultat périmé, écarté à son arrivée.
      if (inFlightRef.current.has(key)) invalidatedRef.current.add(key);
      queueProbe(changed);
    }
    window.addEventListener(FILE_CHANGED_EVENT, handleFileChanged);
    return () => {
      window.removeEventListener(FILE_CHANGED_EVENT, handleFileChanged);
      clearTimeout(timerRef.current);
      clearTimeout(validationTimerRef.current);
    };
  }, [queueProbe]);

  const getMeta = useCallback((path) => {
    return meta.get(pathKey(path)) ?? null;
  }, [meta]);

  return { getMeta, markForProbe };
}
