import { invokeAudioSource } from './audioSourceRequest.js';

// Frontière des pics de forme d'onde : la commande Rust `audio_waveform_peaks`
// décode le fichier (ffmpeg) et renvoie un min/max par fenêtre de 20 ms, dans un
// tampon binaire. Rien n'est décodé dans la WebView pour dessiner.
//
// Format (little-endian) : en-tête de 28 octets — magie "SSPK", version u32,
// fréquence u32, échantillons par fenêtre u32, échantillons au total u64,
// nombre de fenêtres u32 — puis, par fenêtre, un couple (min, max) d'i16.

const HEADER_BYTES = 28;
const MAGIC = 'SSPK';
const VERSION = 1;
const SAMPLE_SCALE = 32768;

function toArrayBuffer(raw) {
  if (raw instanceof ArrayBuffer) return raw;
  if (ArrayBuffer.isView(raw)) {
    return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
  throw new TypeError('audio peaks: unexpected payload');
}

/**
 * Décode le tampon de la commande.
 * @returns {{ sampleRate: number, windowSamples: number, totalSamples: number,
 *   duration: number, windowSeconds: number, count: number, windows: Int16Array }}
 *   `windows` alterne min et max (entiers 16 bits bruts).
 */
export function parseAudioPeaks(raw) {
  const buffer = toArrayBuffer(raw);
  if (buffer.byteLength < HEADER_BYTES) throw new RangeError('audio peaks: truncated header');
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== MAGIC || view.getUint32(4, true) !== VERSION) {
    throw new RangeError('audio peaks: unknown format');
  }
  const sampleRate = view.getUint32(8, true);
  const windowSamples = view.getUint32(12, true);
  const totalSamples = Number(view.getBigUint64(16, true));
  const count = view.getUint32(24, true);
  if (buffer.byteLength !== HEADER_BYTES + count * 4 || !sampleRate || !windowSamples) {
    throw new RangeError('audio peaks: inconsistent size');
  }
  const windows = new Int16Array(count * 2);
  for (let i = 0; i < windows.length; i += 1) {
    windows[i] = view.getInt16(HEADER_BYTES + i * 2, true);
  }
  return {
    sampleRate,
    windowSamples,
    totalSamples,
    duration: totalSamples / sampleRate,
    windowSeconds: windowSamples / sampleRate,
    count,
    windows,
  };
}

/**
 * Amplitude crête (0..1) de chaque fenêtre, une valeur par fenêtre : le canal
 * que WaveSurfer dessine (il trace le maximum de la valeur absolue par pixel,
 * donc le zoom ne fait que regrouper ou étirer ces fenêtres).
 */
export function peaksToChannel(peaks) {
  const channel = new Float32Array(peaks.count);
  for (let i = 0; i < peaks.count; i += 1) {
    const low = Math.abs(peaks.windows[i * 2]);
    const high = Math.abs(peaks.windows[i * 2 + 1]);
    channel[i] = Math.min(1, Math.max(low, high) / SAMPLE_SCALE);
  }
  return channel;
}

/**
 * @param {{ invoke?: Function }} bridge injectable pour les tests
 */
export function createAudioPeaksApi(bridge = {}) {
  return {
    /**
     * Pics d'un fichier audio (chemin absolu). Rejette avec `AbortError` si le
     * signal est abandonné ; le calcul Rust, mutualisé et mis en cache,
     * continue pour les autres demandes ; le dernier abandon arrête le décodeur.
     */
    async loadAudioPeaks(path, { signal } = {}) {
      signal?.throwIfAborted();
      const invoke = bridge.invoke ?? (await import('@tauri-apps/api/core')).invoke;
      signal?.throwIfAborted();
      const raw = await invokeAudioSource(invoke, 'audio_waveform_peaks', { path }, { signal });
      signal?.throwIfAborted();
      return parseAudioPeaks(raw);
    },
  };
}

export const { loadAudioPeaks } = createAudioPeaksApi();
