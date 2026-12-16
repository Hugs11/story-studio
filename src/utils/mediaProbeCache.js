// Validité d'une entrée du cache de sonde média (durée, taille, codec).
//
// L'entrée porte l'empreinte du fichier (taille + date de modification) relevée
// juste avant la sonde. Elle reste valable tant que l'empreinte courante est
// identique ; sans empreinte lisible (`stat` indisponible), seule la durée de
// vie bornée protège contre une donnée périmée.

export const PROBE_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;

// Empreinte `{ size, mtimeMs }` relevée côté Rust (résultat de sonde ou
// `media_file_stamps`, champs `size_bytes` / `mtime_ms`), ou null si l'un des
// deux champs manque : une empreinte partielle ne prouve rien.
export function probeStampOf(raw) {
  const size = raw?.size_bytes;
  const mtimeMs = raw?.mtime_ms;
  if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
  return { size, mtimeMs };
}

export function isProbeEntryFresh(entry, now = Date.now(), ttlMs = PROBE_CACHE_TTL_MS) {
  return !!entry && now - (entry.ts ?? 0) <= ttlMs;
}

// `stamp` est l'empreinte courante du fichier, ou null si elle est illisible.
export function isProbeEntryCurrent(entry, stamp, now = Date.now(), ttlMs = PROBE_CACHE_TTL_MS) {
  if (!isProbeEntryFresh(entry, now, ttlMs)) return false;
  if (!stamp) return true;
  const known = entry.stamp;
  return !!known && known.size === stamp.size && known.mtimeMs === stamp.mtimeMs;
}

// Sépare les résultats d'un lot de sonde : ceux dont le fichier a été signalé
// modifié pendant le vol sont périmés (à ne ni publier ni mettre en cache, mais
// à resonder). `keyOf` normalise un chemin ; `invalidatedKeys` est un Set.
export function partitionProbeResults(results, invalidatedKeys, keyOf) {
  const fresh = [];
  const stale = [];
  for (const result of results) {
    (invalidatedKeys.has(keyOf(result.path)) ? stale : fresh).push(result);
  }
  return { fresh, stale };
}
