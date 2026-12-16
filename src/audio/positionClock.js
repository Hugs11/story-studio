// Horloge de position du transport audio natif.
//
// `interpolate` est le portage exact de `interpolate` (`audio_output/mod.rs`) : même arithmétique
// entière, mêmes arrondis (vers le bas), mêmes bornes ; la fixture commune
// `scripts/fixtures/audio-anchor-interpolation.json` est lue par les deux côtés. BigInt évite toute
// perte au-delà de 2^53 dans les produits intermédiaires.
//
// `PositionClock` fait la correspondance entre l'horloge du moteur (`nowNs` de chaque état) et
// `performance.now()` : l'état est daté à sa réception, et chaque nouvel état recale la
// correspondance (pas de dérive cumulée sur une lecture longue).

export const TIMELINE_RATE = 44_100;

const NS_PER_SECOND = 1_000_000_000n;

function deviceFrames(ns, deviceRate) {
  return (ns * BigInt(deviceRate)) / NS_PER_SECOND;
}

function scale(frames, to, from) {
  return (frames * BigInt(to)) / BigInt(Math.max(from, 1));
}

/**
 * Position de la ligne de temps (trames à 44,1 kHz) à l'instant `nowNs` du moteur, extrapolée de
 * l'ancre dans les deux sens et bornée par le début de la génération et les trames disponibles.
 * `anchor` : `{ positionFrames, presentationNs, generationStartFrames, availableUntilFrames,
 * direction?, rate? }`. Sans `direction` ni `rate` : en avant, ×1. En navette (`rate` = 1, 2, 4 ou
 * 8) une trame du pilote vaut `rate` trames de la ligne de temps ; en arrière la position descend
 * depuis l'ancre, bornée en haut par le début de la génération et en bas par les trames disponibles.
 */
export function interpolate(anchor, nowNs, deviceRate) {
  const now = BigInt(Math.trunc(nowNs));
  const presentation = BigInt(Math.trunc(anchor.presentationNs));
  const position = BigInt(Math.trunc(anchor.positionFrames));
  const start = BigInt(Math.trunc(anchor.generationStartFrames));
  const available = BigInt(Math.trunc(anchor.availableUntilFrames));
  const rate = Math.trunc(deviceRate);
  const speed = Math.max(1, Math.trunc(anchor.rate ?? 1));
  const moved = (ns) => scale(deviceFrames(ns, rate), TIMELINE_RATE * speed, rate);
  const reverse = anchor.direction === 'reverse';
  // Après l'instant de présentation la position avance dans le sens de la lecture, avant lui elle
  // recule d'autant.
  const forward = now >= presentation;
  const delta = forward ? moved(now - presentation) : moved(presentation - now);
  const rising = reverse !== forward;
  let result;
  if (rising) result = position + delta;
  else result = position > delta ? position - delta : 0n;
  if (reverse) {
    const lower = available < start ? available : start;
    if (result < lower) result = lower;
    if (result > start) result = start;
  } else {
    const upper = available > start ? available : start;
    if (result < start) result = start;
    if (result > upper) result = upper;
  }
  return Number(result);
}

function shuttleMotion(shuttle) {
  if (!shuttle) return { sign: 1, speed: 1 };
  return { sign: shuttle.direction === 'reverse' ? -1 : 1, speed: Math.max(1, Math.trunc(shuttle.rate) || 1) };
}

/**
 * Position courante d'un son natif, en trames de la ligne de temps.
 *
 * - `update(state, receivedMs)` : un état du moteur reçu à `receivedMs` (`performance.now()`).
 * - `pin(frames, atMs, running)` : position locale après un geste (saut), en attendant l'état
 *   suivant du moteur.
 * - `frames(nowMs)` : position à l'instant `nowMs`.
 */
export class PositionClock {
  constructor() {
    this.reset();
  }

  reset(frames = 0) {
    this._local = { frames, atMs: 0, running: false, sign: 1, speed: 1 };
    this._engine = null;
    this._rate = TIMELINE_RATE;
  }

  update(state, receivedMs) {
    this._rate = state.timelineRate || TIMELINE_RATE;
    const playing = state.status === 'playing';
    if (playing && state.anchor && state.deviceRate) {
      this._engine = {
        anchor: state.anchor,
        nowNs: state.nowNs,
        receivedMs,
        deviceRate: state.deviceRate,
      };
    } else {
      this._engine = null;
    }
    const motion = shuttleMotion(state.shuttle);
    this._local = { frames: state.positionFrames, atMs: receivedMs, running: playing && !this._engine, ...motion };
  }

  /** `shuttle` : `{ direction, rate }` d'une navette en cours (sinon lecture en avant ×1). */
  pin(frames, atMs, running, shuttle = null) {
    this._engine = null;
    this._local = { frames, atMs, running, ...shuttleMotion(shuttle) };
  }

  frames(nowMs) {
    if (this._engine) {
      const { anchor, nowNs, receivedMs, deviceRate } = this._engine;
      const elapsedMs = Math.max(0, nowMs - receivedMs);
      const engineNs = Math.max(0, nowNs + elapsedMs * 1e6);
      // `availableUntilFrames` est ce que le moteur avait livré quand il a envoyé l'état (~5 par seconde,
      // `journal.rs` POSITION_PERIOD). Il continue de livrer entre deux états : borner par cette valeur figée
      // arrêtait l'aiguille quelques millisecondes après chaque état, puis la faisait sauter au suivant
      // (9 sauts sur 2,7 s). La borne avance donc du temps écoulé depuis la réception, dans le sens de la
      // lecture ; l'état suivant recale tout. `interpolate` (partagée avec Rust par la fixture) ne change pas.
      const { speed } = shuttleMotion(anchor);
      const delivered = Math.floor(elapsedMs * (this._rate || TIMELINE_RATE) * speed / 1000);
      const reverse = anchor.direction === 'reverse';
      const available = Math.max(0, anchor.availableUntilFrames + (reverse ? -delivered : delivered));
      return interpolate({ ...anchor, availableUntilFrames: available }, engineNs, deviceRate);
    }
    const { frames, atMs, running, sign, speed } = this._local;
    if (!running) return frames;
    const moved = Math.floor(Math.max(0, nowMs - atMs) * this._rate * speed / 1000);
    return Math.max(0, frames + sign * moved);
  }
}
