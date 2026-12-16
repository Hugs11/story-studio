// Page de sonde acoustique WebAudio (banc uniquement, jamais dans une build normale).
//
// Chargée par `main.jsx` seulement sous `vite serve` avec `VITE_AUDIO_PROBE=1`, dans l'application de
// profil banc compilée avec la fonctionnalité `audio-probe`. Elle joue avec le transport réel de
// l'application (`createAudioPlayer`, `installAudioContextUnlock` de `src/bench/audioPlayer.js`) ;
// le moteur (Rust) tient le déroulé, la capture au micro et la datation : cette page exécute ses
// ordres et relève `performance.now()` juste avant le geste. Méthode : `acoustic_probe/webview.rs`.
import { invoke } from '@tauri-apps/api/core';
import { createAudioPlayer, installAudioContextUnlock } from './audioPlayer.js';

const SOURCE_RATE = 44_100;
const SILENCE_S = 10;
const LENGTH_S = 40;
const TONE_HZ = 1_000;
const SYNC_EXCHANGES = 8;

// Source identique à celle du moteur natif : 10 s de silence puis un ton de 1 kHz, mono 44,1 kHz.
export function toneWav(amplitude) {
  const frames = SOURCE_RATE * LENGTH_S;
  const bytes = new ArrayBuffer(44 + frames * 2);
  const view = new DataView(bytes);
  const text = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, SOURCE_RATE, true); view.setUint32(28, SOURCE_RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, frames * 2, true);
  const silence = SILENCE_S * SOURCE_RATE;
  for (let n = silence; n < frames; n++) {
    const sample = Math.sin(n * TONE_HZ * 2 * Math.PI / SOURCE_RATE) * amplitude;
    view.setInt16(44 + n * 2, Math.round(sample * 32767), true);
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Encadrements d'horloges : [t0, instant du moteur (100 ns), t1] ; le moteur retient le plus court.
async function syncExchanges() {
  const samples = [];
  for (let i = 0; i < SYNC_EXCHANGES; i++) {
    const t0 = performance.now();
    const q = await invoke('audio_probe_clock');
    samples.push([t0, q, performance.now()]);
  }
  return samples;
}

// Plus petit pas non nul de `performance.now()` sur 30 ms : ≈ 0,1 ms sous WebView2, ≈ 1 ms sous WebKitGTK
// (résolution réduite du moteur web). Le moteur l'ajoute à l'incertitude de datation de chaque geste.
export function timerResolutionMs(clock = () => performance.now(), spanMs = 30) {
  let last = clock();
  const end = last + spanMs;
  let smallest = Infinity;
  for (let now = last; now < end;) {
    now = clock();
    if (now > last) {
      smallest = Math.min(smallest, now - last);
      last = now;
    }
  }
  return Number.isFinite(smallest) ? smallest : 0;
}

function pageState(player) {
  const context = player?.backend?.audioContext;
  return context
    ? { state: context.state, sampleRate: context.sampleRate, baseLatency: context.baseLatency ?? null, outputLatency: context.outputLatency ?? null }
    : null;
}

function createSession() {
  let player = null;
  let url = null;
  const requirePlayer = () => {
    if (!player) throw new Error('aucun son chargé');
    return player;
  };
  const operations = {
    async load({ amplitude }) {
      operations.unload();
      url = URL.createObjectURL(toneWav(amplitude));
      player = createAudioPlayer();
      const loaded = new Promise((resolve) => player.addEventListener('loadedmetadata', resolve, { once: true }));
      player.src = url;
      await Promise.race([loaded, sleep(20_000).then(() => { throw new Error('décodage du son trop long'); })]);
      return { page: pageState(player) };
    },
    // Ouvre la chaîne comme le ferait un premier Play, sur le silence du début du fichier.
    async prime() {
      const current = requirePlayer();
      current.currentTime = 0;
      // Un contexte que le moteur web ne réveille pas (WebKitGTK sans geste) laisse `resume()` en attente :
      // le motif est rendu ici plutôt qu'au bout du délai général de la sonde.
      const notRunning = () => new Error('contexte audio suspendu : lancer en cliquant sur « Démarrer la mesure » (pas de démarrage automatique)');
      await Promise.race([current.play(), sleep(8_000).then(() => { throw notRunning(); })]);
      await sleep(300);
      current.pause();
      const page = pageState(current);
      if (page?.state !== 'running') throw new Error(`contexte audio « ${page?.state} » : cliquer dans la fenêtre avant de lancer`);
      return { page: { ...page, timerResolutionMs: timerResolutionMs() } };
    },
    async position({ seconds }) {
      const current = requirePlayer();
      current.pause();
      current.currentTime = seconds;
      return {};
    },
    async start_quiet({ seconds }) {
      const current = requirePlayer();
      current.pause();
      current.currentTime = seconds;
      await current.play();
      return {};
    },
    async play() {
      const current = requirePlayer();
      const sync = await syncExchanges();
      const perf = performance.now();
      const started = current.play();
      await started;
      return { perf, sync };
    },
    async stop() {
      const current = requirePlayer();
      const sync = await syncExchanges();
      const perf = performance.now();
      current.pause();
      return { perf, sync };
    },
    async stop_quiet() {
      requirePlayer().pause();
      return {};
    },
    unload() {
      player?.destroy();
      if (url) URL.revokeObjectURL(url);
      player = null;
      url = null;
      return {};
    },
  };
  return operations;
}

function showStatus(text) {
  const node = document.getElementById('audio-probe-status');
  if (node) node.textContent = text;
}

async function drive(waitMs = 0) {
  const session = createSession();
  // Laisse retomber le démarrage de l'application (serveur de développement, fenêtre) avant de mesurer.
  const settle = Math.max(5_000, waitMs);
  showStatus(`Préparation (${Math.round(settle / 1000)} s, ne touche à rien)…`);
  await sleep(settle);
  showStatus('Vérification des périphériques…');
  const devices = await invoke('audio_probe_begin');
  if (!devices.ok) throw new Error(devices.reason);
  showStatus(`Mesure en cours sur « ${devices.outputDevice} » (capture : ${devices.inputDevice}). Ne touche à rien.`);
  let report = null;
  let order;
  for (;;) {
    order = await invoke('audio_probe_next', { report });
    if (order.op === 'done') break;
    try {
      const run = session[order.op];
      if (!run) throw new Error(`ordre inconnu : ${order.op}`);
      report = { ok: true, ...(await run(order)) };
    } catch (error) {
      report = { ok: false, error: String(error?.message ?? error) };
    }
  }
  showStatus(order.reason ? `Mesure interrompue : ${order.reason}` : 'Mesure terminée : la fenêtre se ferme.');
}

export function runAudioProbe() {
  // Le même réveil du contexte audio que l'application (geste de l'utilisateur).
  installAudioContextUnlock(globalThis);
  const root = document.getElementById('root');
  root.style.cssText = 'font: 16px sans-serif; padding: 32px; color: #222; background: #fff; min-height: 100vh';
  const title = document.createElement('h1');
  title.textContent = 'Sonde acoustique WebAudio (banc)';
  const status = document.createElement('p');
  status.id = 'audio-probe-status';
  const button = document.createElement('button');
  button.textContent = 'Démarrer la mesure';
  button.style.cssText = 'font-size: 20px; padding: 12px 24px';
  root.append(title, status, button);
  // Après la compilation de `tauri dev` : laisser la machine se calmer avant le premier essai, avec ou sans clic.
  const settleMs = Number(import.meta.env.VITE_AUDIO_PROBE_SETTLE_MS ?? 0) || 0;
  const start = (waitMs) => {
    button.remove();
    drive(waitMs).catch((error) => showStatus(`REFUS : ${error?.message ?? error}`));
  };
  // Le clic réveille le contexte audio (WebKitGTK exige un geste) ; `VITE_AUDIO_PROBE_AUTOSTART=1` l'évite si le moteur web l'autorise.
  button.addEventListener('click', () => start(settleMs));
  invoke('audio_probe_clock').then(() => {
    if (import.meta.env.VITE_AUDIO_PROBE_AUTOSTART !== '1') return;
    showStatus(`Démarrage automatique dans ${Math.round(settleMs / 1000)} s (machine au repos)…`);
    setTimeout(() => start(0), settleMs);
  }, () => {});
}
