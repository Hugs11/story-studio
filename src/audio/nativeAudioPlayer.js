// Lecteur du transport audio natif : même sous-ensemble que `SharedAudioPlayer`
// (`currentTime` lecture / écriture, `duration`, `paused`, `ended`, `play()`, `pause()`, `destroy()`,
// événements `loadedmetadata`, `durationchange`, `timeupdate` (une fois par image), `play`, `pause`,
// `ended`, `error`) plus `loadstart` à l'envoi de `open_file` et le drapeau `loading`.
//
// Contrat client du moteur (`audio_output/transport.rs`) :
// - la prise naît au geste : jeton UUID noté AVANT tout `await`, une seule prise en vol par page
//   (file du transport), aucune commande envoyée si le jeton n'est plus le courant du champ ;
// - événements : révision déjà vue ignorée, jeton étranger ignoré, éviction `evicted.loadId` = repos ;
// - `applied:false`, `superseded:true`, `state = null` : annulation ordinaire, jamais d'erreur ;
// - erreur : `event.error` affichée une fois, jamais `state.error` (diagnostic) ; un rejet IPC
//   porteur d'un message est aussi remonté une fois, par l'événement `error` (`play()` ne rejette pas) ;
// - `interrupted` : pause, position gardée ; reprise par `play()` ;
// - durée provisoire : le curseur et les sauts sont bornés à la durée connue.
//
// Source : un chemin, `{ entry: { zip, asset } }`, `{ entry: { consultation, media } }`
// ou `{ recipe, sources }` (recette de l'atelier,
// durée exacte d'emblée). Gestes propres à la recette : `updateRecipe(recipe, sources)` remplace la
// recette de la prise sans rechargement visible (statut et position gardés), `shuttle(direction, rate)`
// lit en continu en avant ou en arrière à ×1, ×2, ×4 ou ×8, `playRange(fromSec, toSec, { returnTo })`
// joue une plage puis passe en pause. `shuttleState` (`{ direction, rate } | null`, événement
// `shuttlechange`) suit la navette annoncée par le moteur. Le cycle des vitesses (J/K/L) est de
// l'interface, pas d'ici.
//
// Les gestes d'un champ partent dans l'ordre (file propre au lecteur). Tant qu'un geste attend sa
// réponse, les événements du jeton sont retenus puis appliqués dans l'ordre des révisions, ceux
// antérieurs à la révision de la réponse étant écartés : un événement en retard ne défait pas un geste.
import { PositionClock, TIMELINE_RATE } from './positionClock.js';
import { getNativeTransport } from './nativeTransport.js';
import { playbackArbiter } from './playbackArbiter.js';

const defaultNow = () => globalThis.performance.now();

// Une source `{ recipe, sources }` (recette de l'atelier) ; tout autre argument est un chemin.
const SHUTTLE_RATES = [1, 2, 4, 8];

// Vitesse bornée à la plus proche de ×1, ×2, ×4, ×8 (le moteur refuse toute autre valeur).
function shuttleRate(rate) {
  const value = Number(rate);
  if (!Number.isFinite(value)) return 1;
  return SHUTTLE_RATES.reduce((best, step) => (Math.abs(step - value) < Math.abs(best - value) ? step : best), 1);
}

function recipeSourceOf(source) {
  if (source && typeof source === 'object' && source.recipe) {
    return { recipe: source.recipe, sources: source.sources ?? {} };
  }
  return null;
}

export class NativeAudioPlayer extends EventTarget {
  constructor(source, {
    transport = getNativeTransport(),
    arbiter = playbackArbiter,
    now = defaultNow,
    raf = (callback) => globalThis.requestAnimationFrame(callback),
    caf = (handle) => globalThis.cancelAnimationFrame(handle),
    durationSeconds = null,
  } = {}) {
    super();
    this._recipeSource = recipeSourceOf(source);
    this._entrySource = source?.entry ?? null;
    // Ce que le moteur a reçu en dernier pour la prise (ouverture ou mise à jour) : une mise à jour
    // identique n'est pas renvoyée.
    this._engineSource = null;
    this.path = this._recipeSource || this._entrySource ? '' : String(source || '');
    this.transportKind = 'native';
    this.preload = 'none';
    this.ended = false;
    this.error = null;
    this.onloadedmetadata = null;
    this.ondurationchange = null;
    this.ontimeupdate = null;
    this.onplay = null;
    this.onpause = null;
    this.onended = null;
    this.onerror = null;
    this.onloadstart = null;
    this.onshuttlechange = null;
    this._shuttle = null;
    this._transport = transport;
    this._arbiter = arbiter;
    this._now = now;
    this._raf = raf;
    this._caf = caf;
    this._clock = new PositionClock();
    this._destroyed = false;
    this._playing = false;
    this._loading = false;
    this._playRequested = false;
    this._status = 'stopped';
    this._tick = null;
    this._token = null;
    this._unregister = null;
    this._sessionPromise = null;
    this._sessionReady = false;
    this._playSent = false;
    this._rev = 0;
    this._floor = 0;
    this._gesture = 0;
    this._inflight = 0;
    this._held = [];
    this._serial = Promise.resolve();
    this._pendingFrames = null;
    this._rate = TIMELINE_RATE;
    this._durationFrames = durationSeconds > 0 ? Math.round(durationSeconds * TIMELINE_RATE) : 0;
    this._durationExact = false;
    this._metadataSent = false;
  }

  // -- propriétés ---------------------------------------------------------

  get src() {
    return this.path;
  }

  get currentSrc() {
    return this.path;
  }

  get paused() {
    return !this._playing;
  }

  get loading() {
    return this._loading;
  }

  get duration() {
    return this._durationFrames > 0 ? this._durationFrames / this._rate : Number.NaN;
  }

  /** Navette annoncée par le moteur : `{ direction: 'forward' | 'reverse', rate }`, ou `null`. */
  get shuttleState() {
    return this._shuttle;
  }

  get durationExact() {
    return this._durationExact;
  }

  get currentTime() {
    let frames = this._clock.frames(this._now());
    if (this._durationFrames > 0) frames = Math.min(frames, this._durationFrames);
    return frames / this._rate;
  }

  set currentTime(value) {
    if (this._destroyed) return;
    this._gesture += 1;
    this.ended = false;
    let frame = Math.max(0, Math.round((Number(value) || 0) * this._rate));
    if (this._durationFrames > 0) frame = Math.min(frame, this._durationFrames);
    this._clock.pin(frame, this._now(), this._playing);
    this._emit('timeupdate');
    const token = this._token;
    // Prise ouverte : le saut part toujours, dans la file du lecteur (derrière un `play` déjà parti), quel
    // que soit `_status` : celui-ci peut rester périmé ('stopped') tant que la file, sans cesse occupée,
    // écarte les états du moteur ; un saut seulement gardé en local serait alors défait par l'état suivant
    // du moteur, qui ignore ce saut. Le moteur accepte un saut dans tout statut (arrêt, fin, interruption,
    // ouverture en cours) et le Play suivant part de la position sautée. Sans prise, le saut attend le Play.
    if (token && this._sessionReady) {
      // Le saut envoyé remplace un départ resté en attente (Play annulé après une fin, qui posait 0).
      this._pendingFrames = null;
      this._enqueue(token, async () => {
        if (this._token !== token) return;
        const reply = await this._transport.seek(token, frame);
        this._noteReply(token, reply);
      });
    } else {
      this._pendingFrames = frame;
    }
  }

  load() {}

  // -- gestes -------------------------------------------------------------

  play() {
    if (this._destroyed) return Promise.resolve();
    if (this._playing && this._playRequested) return Promise.resolve();
    const gesture = ++this._gesture;
    this._playRequested = true;
    if (this.ended) {
      this.ended = false;
      this._pendingFrames = 0;
    }
    this._arbiter.noteStarted(this);
    // Le jeton naît ici, avant tout `await` (contrat : le dernier geste gagne).
    if (!this._token) this._beginToken(this._transport.newToken());
    const token = this._token;
    const wait = this._arbiter.beforePlay(this);
    return this._enqueue(token, async () => {
      if (wait) await wait;
      if (!this._wants(token)) return this._cancelUnwanted(token);
      if (!await this._ensureSession(token)) return;
      if (!this._wants(token) || this._playing) return;
      const from = this._pendingFrames;
      this._pendingFrames = null;
      this._playSent = true;
      const reply = await this._transport.play(token, from);
      if (this._token !== token) return;
      if (reply?.applied === false) return this._dropLease(token);
      this._noteReply(token, reply);
      if (!this._playRequested || gesture !== this._gesture) return;
      this._status = 'playing';
      this._clock.pin(from ?? this._clock.frames(this._now()), this._now(), true);
      this._setPlaying();
    });
  }

  pause() {
    this._gesture += 1;
    this._playRequested = false;
    this._arbiter.noteStopped(this);
    const token = this._token;
    this._setPaused();
    this._setShuttle(null);
    if (!token || !this._playSent) return Promise.resolve();
    return this._enqueue(token, async () => {
      if (this._token !== token) return;
      const reply = await this._transport.pause(token);
      this._playSent = false;
      this._noteReply(token, reply);
    });
  }

  /**
   * Remplace la recette lue (geste de montage) sans rechargement visible : statut, position et
   * navette sont gardés par le moteur, la durée suit par l'événement d'état. Sans prise ouverte, la
   * recette est seulement retenue pour la prochaine ouverture. Un refus (source modifiée…) est montré
   * une fois par l'événement `error`, sans arrêter la lecture : l'ancienne recette continue.
   */
  updateRecipe(recipe, sources) {
    if (this._destroyed) return Promise.resolve();
    const next = { recipe, sources: sources ?? {} };
    const previous = this._recipeSource;
    const previousEngine = this._engineSource;
    this._recipeSource = next;
    const token = this._token;
    if (!token) return Promise.resolve();
    return this._enqueue(token, async () => {
      // Rafale (glisser) : seule la dernière recette demandée part ; les intermédiaires sont périmées.
      if (this._token !== token || !this._sessionReady || this._recipeSource !== next || this._engineSource === next) return;
      try {
        this._engineSource = next;
        const reply = await this._transport.updateRecipe(token, next.recipe, next.sources);
        this._noteReply(token, reply);
      } catch (error) {
        // Recette refusée : l'ancienne continue côté moteur, et elle reste celle d'une réouverture.
        if (this._recipeSource === next) this._recipeSource = previous;
        if (this._engineSource === next) this._engineSource = previousEngine;
        if (this._token === token) this._notifyError(error);
      }
    });
  }

  /** Lecture continue au sens (`'forward'` | `'reverse'`) et à la vitesse (1, 2, 4 ou 8) donnés. */
  shuttle(direction, rate) {
    const motion = { direction: direction === 'reverse' ? 'reverse' : 'forward', rate: shuttleRate(rate) };
    return this._runGesture((token, from) => this._transport.shuttle(token, motion.direction, motion.rate, from), motion);
  }

  /** Joue `[fromSec, toSec)` puis passe en pause à `fromSec` (`returnTo: 'start'`) ou `toSec` (`'end'`). */
  playRange(fromSec, toSec, { returnTo = 'start' } = {}) {
    const from = Math.max(0, Math.round((Number(fromSec) || 0) * this._rate));
    const to = Math.round((Number(toSec) || 0) * this._rate);
    if (to <= from) return Promise.resolve();
    const toFrame = () => (this._durationFrames > 0 ? Math.min(to, this._durationFrames) : to);
    return this._runGesture((token) => {
      if (toFrame() <= from) return undefined;
      return this._transport.playRange(token, from, toFrame(), returnTo === 'end' ? 'end' : 'start');
    }, null, from, { declinedIsIdle: true });
  }

  // Geste qui fait du son (navette, plage) : même contrat que `play()` (jeton né ici, arbitre avant le
  // son, file du lecteur). `send` rend la réponse du moteur, ou `undefined` si rien n'est à jouer.
  // `declinedIsIdle` (plage) : un `applied:false` est un refus du geste (plage hors du son), pas une
  // prise perdue : retour au repos en gardant la prise ; une prise réellement perdue se voit au geste suivant.
  _runGesture(send, motion, startFrame = null, { declinedIsIdle = false } = {}) {
    if (this._destroyed) return Promise.resolve();
    const gesture = ++this._gesture;
    this._playRequested = true;
    this._arbiter.noteStarted(this);
    if (!this._token) this._beginToken(this._transport.newToken());
    const token = this._token;
    const wait = this._arbiter.beforePlay(this);
    return this._enqueue(token, async () => {
      if (wait) await wait;
      if (gesture !== this._gesture) return;
      if (!this._wants(token)) return this._cancelUnwanted(token);
      if (!await this._ensureSession(token)) return;
      if (gesture !== this._gesture) return;
      if (!this._wants(token)) return;
      const from = this._pendingFrames;
      this._pendingFrames = null;
      this._playSent = true;
      const reply = await send(token, from);
      if (this._token !== token) return;
      // Même dépassée, la réponse relève le plancher : ses événements retenus ne doivent pas
      // rétablir l'ancienne pré-écoute avant le prochain geste dans la file.
      this._noteReply(token, reply);
      if (gesture !== this._gesture) return;
      if (reply === undefined) return this._resetIdle();
      if (reply?.applied === false) return declinedIsIdle ? this._resetIdle() : this._dropLease(token);
      if (!this._playRequested) return;
      this._status = 'playing';
      this._clock.pin(startFrame ?? from ?? this._clock.frames(this._now()), this._now(), true, motion);
      this._setShuttle(motion);
      this._setPlaying();
    });
  }

  /**
   * Libère le lecteur. La promesse rendue se résout quand le moteur a déchargé la prise (décodeur
   * tué) : l'appelant qui renomme ou supprime ensuite le fichier lu l'attend.
   */
  destroy() {
    if (this._destroyed) return Promise.resolve();
    this._destroyed = true;
    this._playRequested = false;
    this._playing = false;
    this._shuttle = null;
    this._stopTick();
    this._arbiter.noteStopped(this);
    const token = this._token;
    this._token = null;
    this._unregister?.();
    this._unregister = null;
    this._held = [];
    return token ? this._transport.release(token) : Promise.resolve();
  }

  // -- jeton, prise, ouverture -------------------------------------------

  _beginToken(token) {
    this._token = token;
    this._rev = 0;
    this._floor = 0;
    this._held = [];
    this._sessionPromise = null;
    this._sessionReady = false;
    this._playSent = false;
    this._unregister = this._transport.register(token, {
      onEvent: (event) => this._onEvent(token, event),
      onEvicted: (evicted) => this._onEvicted(token, evicted),
    });
  }

  _wants(token) {
    return this._token === token && this._playRequested && !this._destroyed;
  }

  // Le jeton n'a servi à aucune commande : le champ le lâche (un prochain geste en prendra un neuf).
  _cancelUnwanted(token) {
    if (this._token !== token || this._sessionReady) return;
    this._forgetToken(token, { release: false });
  }

  _forgetToken(token, { release }) {
    if (this._token === token) {
      this._token = null;
      this._unregister?.();
      this._unregister = null;
      this._sessionPromise = null;
      this._sessionReady = false;
      this._playSent = false;
      this._held = [];
    }
    if (release) this._transport.release(token);
    else this._transport.forget(token);
  }

  // Prise perdue sans erreur (geste `applied:false`) : retour au repos, position gardée.
  _dropLease(token) {
    if (this._token !== token) return;
    this._pendingFrames ??= this._clock.frames(this._now());
    this._forgetToken(token, { release: false });
    this._playRequested = false;
    this._arbiter.noteStopped(this);
    this._setPaused();
    this._setShuttle(null);
  }

  // Retour au repos après une annulation ordinaire : le lecteur sort de l'arbitre.
  _resetIdle() {
    this._playRequested = false;
    this._arbiter.noteStopped(this);
    this._setPaused();
    this._setShuttle(null);
  }

  _ensureSession(token) {
    this._sessionPromise ??= this._establish(token);
    return this._sessionPromise;
  }

  async _establish(token) {
    this._inflight += 1;
    try {
      const claimed = await this._transport.claim(token, () => this._wants(token));
      if (claimed.skipped || claimed.applied === false || this._token !== token) {
        const ours = this._token === token;
        this._cancelUnwanted(token);
        if (ours && !claimed.skipped) this._resetIdle();
        return false;
      }
      this._floor = Math.max(this._floor, claimed.revision);
      if (!this._wants(token)) {
        this._forgetToken(token, { release: true });
        return false;
      }
      this._loading = true;
      this._emit('loadstart');
      const source = this._recipeSource;
      this._engineSource = source;
      const opened = source
        ? await this._transport.openRecipe(token, source.recipe, source.sources)
        : this._entrySource
          ? await this._transport.openEntry(token, this._entrySource)
          : await this._transport.openFile(token, this.path);
      this._loading = false;
      if (this._token !== token || opened?.superseded) {
        if (this._token === token) {
          this._forgetToken(token, { release: false });
          this._resetIdle();
        }
        return false;
      }
      this._floor = Math.max(this._floor, opened.revision ?? 0);
      this._sessionReady = true;
      this._setDuration(opened.durationFrames, opened.durationExact);
      return true;
    } catch (error) {
      this._loading = false;
      if (this._token === token) {
        this._forgetToken(token, { release: true });
        this._fail(error);
      }
      return false;
    } finally {
      this._inflight -= 1;
      if (!this._inflight) this._flushHeld();
    }
  }

  // File d'ordre propre au champ : play / pause / seek partent dans l'ordre des gestes.
  _enqueue(token, task) {
    // Le geste est « en vol » dès l'appel : un événement en retard ne passe pas avant lui.
    this._inflight += 1;
    const run = async () => {
      try {
        await task();
      } catch (error) {
        if (this._token === token) this._fail(error);
      } finally {
        this._inflight -= 1;
        if (!this._inflight) this._flushHeld();
      }
    };
    const result = this._serial.then(run, run);
    this._serial = result;
    return result;
  }

  _noteReply(token, reply) {
    if (this._token !== token || !reply) return;
    if (Number.isFinite(reply.revision)) this._floor = Math.max(this._floor, reply.revision);
  }

  // -- événements du moteur ------------------------------------------------

  _onEvent(token, event) {
    if (this._token !== token || event.loadId !== token) return;
    if (this._inflight > 0) {
      this._held.push({ event, receivedMs: this._now() });
      return;
    }
    this._apply(event, this._now());
  }

  _flushHeld() {
    if (!this._held.length) return;
    const held = this._held.sort((a, b) => a.event.revision - b.event.revision);
    this._held = [];
    for (const { event, receivedMs } of held) {
      if (this._token === null || event.loadId !== this._token) continue;
      this._apply(event, receivedMs);
    }
  }

  _apply(event, receivedMs) {
    const revision = Number(event.revision);
    if (!Number.isFinite(revision) || revision <= this._rev || revision < this._floor) return;
    this._rev = revision;
    if (event.state) this._acceptState(event.state, receivedMs);
    if (event.error) this._fail(event.error);
  }

  _acceptState(state, receivedMs = this._now()) {
    this._rate = state.timelineRate || this._rate;
    this._clock.update(state, receivedMs);
    this._status = state.status;
    this._setDuration(state.durationFrames, state.durationExact);
    switch (state.status) {
      case 'playing':
        this._setShuttle(state.shuttle ?? null);
        this._setPlaying();
        break;
      case 'ended':
        this._setEnded();
        break;
      case 'paused':
      case 'interrupted':
      case 'stopped':
        this._playRequested = false;
        this._playSent = false;
        this._arbiter.noteStopped(this);
        this._setShuttle(null);
        if (this._playing) this._setPaused();
        else this._emit('timeupdate');
        break;
      default:
        break;
    }
  }

  _onEvicted(token, evicted) {
    if (this._token !== token) return;
    const frames = Number.isFinite(evicted.positionFrames) ? evicted.positionFrames : this._clock.frames(this._now());
    this._forgetToken(token, { release: false });
    this._pendingFrames = frames;
    this._playRequested = false;
    this._arbiter.noteStopped(this);
    this._clock.pin(frames, this._now(), false);
    this._setShuttle(null);
    if (this._playing) {
      this._playing = false;
      this._stopTick();
      this._emit('timeupdate');
      this._emit('pause');
    } else {
      this._emit('timeupdate');
    }
  }

  // -- état local ---------------------------------------------------------

  _setDuration(durationFrames, exact) {
    if (!Number.isFinite(durationFrames)) return;
    const changed = durationFrames !== this._durationFrames;
    this._durationFrames = durationFrames;
    this._durationExact = Boolean(exact);
    if (!this._metadataSent && durationFrames > 0) {
      this._metadataSent = true;
      this._emit('loadedmetadata');
      this._emit('durationchange');
    } else if (changed) {
      this._emit('durationchange');
    }
  }

  _setShuttle(next) {
    const value = next ? { direction: next.direction, rate: next.rate } : null;
    const same = (this._shuttle === null && value === null)
      || (this._shuttle && value && this._shuttle.direction === value.direction && this._shuttle.rate === value.rate);
    if (same) return;
    this._shuttle = value;
    this._emit('shuttlechange');
  }

  _setPlaying() {
    if (this._playing || this._destroyed) return;
    this._playing = true;
    this.ended = false;
    this._startTick();
    this._emit('play');
  }

  _setPaused() {
    if (!this._playing) return;
    this._playing = false;
    this._stopTick();
    this._clock.pin(this._clock.frames(this._now()), this._now(), false);
    this._emit('timeupdate');
    this._emit('pause');
  }

  _setEnded() {
    this._setShuttle(null);
    if (this.ended) return;
    this.ended = true;
    this._playing = false;
    this._playRequested = false;
    this._playSent = false;
    this._stopTick();
    this._arbiter.noteStopped(this);
    this._emit('timeupdate');
    this._emit('ended');
  }

  _fail(error) {
    this._playRequested = false;
    this._playSent = false;
    this._arbiter.noteStopped(this);
    this._setPaused();
    this._setShuttle(null);
    this._notifyError(error);
  }

  // Erreur montrée une fois, sans toucher à l'état de lecture.
  _notifyError(error) {
    this.error = error;
    const event = new Event('error');
    event.error = error;
    this.dispatchEvent(event);
    this.onerror?.(event);
  }

  _emit(type) {
    const event = new Event(type);
    this.dispatchEvent(event);
    this[`on${type}`]?.(event);
  }

  _startTick() {
    this._stopTick();
    const loop = () => {
      if (!this._playing) return;
      this._emit('timeupdate');
      this._tick = this._raf(loop);
    };
    this._tick = this._raf(loop);
  }

  _stopTick() {
    if (this._tick !== null) this._caf(this._tick);
    this._tick = null;
  }
}

export function createNativeAudioPlayer(source, options) {
  return new NativeAudioPlayer(source, options);
}
