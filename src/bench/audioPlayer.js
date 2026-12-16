// Copie historique reservee a la sonde acoustique.
import WebAudioPlayer from './webaudio/webaudio.js';
import { importPresentationError } from '../i18n/importPresentation.js';
import { KIND_WEBAUDIO, playbackArbiter } from '../audio/playbackArbiter.js';

const PLAYBACK_TICK_MS = 100;
const LOAD_TIMEOUT_MS = 30_000;

let sharedAudioContext = null;

function getAudioContext() {
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') return sharedAudioContext;
  const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AudioContextClass) throw importPresentationError('media:player.webAudio.unavailable', {}, { code: 'AUDIO_PLAYER_WEB_AUDIO_UNAVAILABLE' });
  sharedAudioContext = new AudioContextClass();
  return sharedAudioContext;
}

async function resumeAudioContext(context) {
  if (context?.state === 'suspended') await context.resume();
}

const AUDIO_UNLOCK_EVENTS = ['pointerdown', 'keydown'];

/**
 * Réveille le contexte audio partagé pendant le geste même de l'utilisateur.
 *
 * Un AudioContext créé hors d'un geste naît en pause, et le moteur web
 * (WebKitGTK notamment) n'honore `resume()` que pendant un geste : sinon la
 * promesse reste en attente, sans erreur. Un premier aperçu dont le fichier
 * met du temps à arriver restait donc muet jusqu'au geste suivant qui
 * relançait le son. Chaque appui réveille le contexte s'il dort (il peut
 * aussi être suspendu par le système après une mise en veille).
 */
export function installAudioContextUnlock(target = globalThis, getContext = getAudioContext) {
  if (!target?.addEventListener) return () => {};
  const unlock = () => {
    try {
      const context = getContext();
      if (context?.state === 'suspended') context.resume()?.catch?.(() => {});
    } catch {
      // WebAudio indisponible : le lecteur le signalera à sa première utilisation.
    }
  };
  const options = { capture: true, passive: true };
  for (const type of AUDIO_UNLOCK_EVENTS) target.addEventListener(type, unlock, options);
  return () => {
    for (const type of AUDIO_UNLOCK_EVENTS) target.removeEventListener(type, unlock, options);
  };
}

function createWaveSurferWebAudioBackend() {
  return new WebAudioPlayer(getAudioContext());
}

/**
 * Lecteur sans interface basé sur le même backend WebAudio que WaveSurfer.
 *
 * L’adaptateur expose le sous-ensemble de HTMLAudioElement déjà consommé par
 * l’application, afin que les contrôles existants restent indépendants du
 * moteur de décodage.
 */
export class SharedAudioPlayer extends EventTarget {
  constructor(src = '', {
    createBackend = createWaveSurferWebAudioBackend,
    loadTimeoutMs = LOAD_TIMEOUT_MS,
    revokeSourceOnDestroy = false,
  } = {}) {
    super();
    this.backend = createBackend();
    this.loadTimeoutMs = loadTimeoutMs;
    this.revokeSourceOnDestroy = revokeSourceOnDestroy;
    this.ended = false;
    this.transportKind = KIND_WEBAUDIO;
    this.preload = 'auto';
    this.onloadedmetadata = null;
    this.ondurationchange = null;
    this.ontimeupdate = null;
    this.onplay = null;
    this.onpause = null;
    this.onended = null;
    this.onerror = null;
    this._src = '';
    this._loadGeneration = 0;
    this._loadTimer = null;
    this._tickTimer = null;
    this._playRequested = false;
    this._playbackActive = false;
    this._readyPromise = Promise.resolve();
    this._unsubscribe = [
      this.backend.addEventListener('loadedmetadata', () => this._handleLoaded()),
      this.backend.addEventListener('play', () => this._handlePlay()),
      this.backend.addEventListener('pause', () => this._handlePause()),
      this.backend.addEventListener('seeking', () => this._emit('timeupdate')),
      this.backend.addEventListener('timeupdate', () => this._emit('timeupdate')),
      this.backend.addEventListener('ended', () => this._handleEnded()),
    ];
    if (src) this.src = src;
  }

  _emit(type) {
    const event = new Event(type);
    this.dispatchEvent(event);
    this[`on${type}`]?.(event);
  }

  _handleLoaded() {
    clearTimeout(this._loadTimer);
    this._loadTimer = null;
    this._resolveReady?.();
    this._readyPromise = Promise.resolve();
    this._resolveReady = null;
    this._rejectReady = null;
    this._emit('loadedmetadata');
    this._emit('durationchange');
  }

  _handlePlay() {
    playbackArbiter.noteStarted(this);
    this._playbackActive = true;
    this.ended = false;
    this._startTicking();
    this._emit('play');
  }

  _handlePause() {
    playbackArbiter.noteStopped(this);
    this._stopTicking();
    this._emit('timeupdate');
    this._emit('pause');
  }

  _handleEnded() {
    if (!this._playbackActive || this.ended) return;
    this._playbackActive = false;
    playbackArbiter.noteStopped(this);
    this.ended = true;
    this._playRequested = false;
    this._stopTicking();
    this._emit('timeupdate');
    this._emit('ended');
  }

  _startTicking() {
    this._stopTicking();
    this._tickTimer = globalThis.setInterval(() => {
      // WaveSurfer peut filtrer onended à durée - epsilon. Son horloge
      // continue alors d'avancer : attendre la durée exacte, sans tolérance.
      if (this._playbackActive && !this.paused && this.duration > 0
        && Number.isFinite(this.duration) && this.currentTime >= this.duration) {
        this.backend.pause();
        this._handleEnded();
      } else {
        this._emit('timeupdate');
      }
    }, PLAYBACK_TICK_MS);
  }

  _stopTicking() {
    if (this._tickTimer !== null) globalThis.clearInterval(this._tickTimer);
    this._tickTimer = null;
  }

  get src() {
    return this._src;
  }

  set src(value) {
    const next = String(value || '');
    if (next === this._src) return;
    this.pause();
    this._loadGeneration += 1;
    const generation = this._loadGeneration;
    const previousSource = this._src;
    this._src = next;
    this.ended = false;
    clearTimeout(this._loadTimer);
    this._loadTimer = null;
    this._resolveReady?.();
    this._resolveReady = null;
    this._rejectReady = null;

    if (this.revokeSourceOnDestroy && previousSource?.startsWith('blob:')) {
      URL.revokeObjectURL(previousSource);
    }
    if (!next) {
      this._readyPromise = Promise.resolve();
      this.backend.src = '';
      return;
    }

    const readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
      this._loadTimer = globalThis.setTimeout(() => {
        if (generation !== this._loadGeneration) return;
        const error = importPresentationError('media:player.decode.timeout', {}, { code: 'AUDIO_PLAYER_DECODE_TIMEOUT' });
        this._resolveReady = null;
        this._rejectReady = null;
        reject(error);
        this._emit('error');
      }, this.loadTimeoutMs);
    });
    // Les lecteurs utilisés uniquement pour obtenir la durée ne passent pas
    // par play(). Leur promesse doit néanmoins être considérée comme gérée.
    readyPromise.catch(() => {});
    this._readyPromise = readyPromise;
    this.backend.src = next;
  }

  get currentSrc() {
    return this._src;
  }

  get paused() {
    return this.backend.paused;
  }

  get currentTime() {
    return this.backend.currentTime;
  }

  set currentTime(value) {
    this.ended = false;
    this.backend.currentTime = Number(value) || 0;
  }

  get duration() {
    return this.backend.duration;
  }

  get volume() {
    return this.backend.volume;
  }

  set volume(value) {
    this.backend.volume = value;
  }

  get muted() {
    return this.backend.muted;
  }

  set muted(value) {
    this.backend.muted = value;
  }

  get playbackRate() {
    return this.backend.playbackRate;
  }

  set playbackRate(value) {
    this.backend.playbackRate = value;
  }

  load() {}

  async play() {
    this._playRequested = true;
    const generation = this._loadGeneration;
    // Un son natif en cours est arrêté, et son arrêt effectif attendu, avant de démarrer.
    const nativeStopped = playbackArbiter.beforePlay(this);
    // Actif dès la demande, avant tout await : un lecteur encore en chargement est vu par l'arbitre
    // (un champ natif qui démarre le pause, `_playRequested` retombe et rien ne sonne par-dessus).
    playbackArbiter.noteStarted(this);
    try {
      if (nativeStopped) await nativeStopped;
      await this._readyPromise;
      if (!this._playRequested || generation !== this._loadGeneration || !this._src) return;
      await resumeAudioContext(this.backend.audioContext);
      if (!this._playRequested || generation !== this._loadGeneration || !this._src) return;
      await this.backend.play();
    } catch (error) {
      if (!this._playbackActive) playbackArbiter.noteStopped(this);
      if (error?.name !== 'AbortError') throw error;
    }
  }

  pause() {
    this._playRequested = false;
    this._playbackActive = false;
    playbackArbiter.noteStopped(this);
    this._stopTicking();
    this.backend.pause();
  }

  destroy() {
    this._playRequested = false;
    this._playbackActive = false;
    playbackArbiter.noteStopped(this);
    this._loadGeneration += 1;
    clearTimeout(this._loadTimer);
    this._loadTimer = null;
    this._resolveReady?.();
    this._resolveReady = null;
    this._rejectReady = null;
    this._stopTicking();
    this._unsubscribe.forEach((unsubscribe) => unsubscribe?.());
    this._unsubscribe = [];
    this.backend.pause();
    const source = this._src;
    this._src = '';
    this.backend.src = '';
    try {
      this.backend.getGainNode().disconnect();
    } catch {
      // Le nœud peut déjà avoir été déconnecté.
    }
    if (this.revokeSourceOnDestroy && source?.startsWith('blob:')) {
      URL.revokeObjectURL(source);
    }
  }
}

export function createAudioPlayer(src, options) {
  return new SharedAudioPlayer(src, options);
}

export function disposeAudioPlayerRef(audioRef) {
  audioRef.current?.destroy?.();
  audioRef.current = null;
}
