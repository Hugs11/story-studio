// Client IPC du transport audio natif (commandes `audio_output_*` et événement
// `audio-output-state`). Contrat : moteur `audio_output/transport.rs`.
//
// - Un jeton (UUID) est généré par le geste, avant tout `await`, par l'appelant ; il ne sert qu'à une
//   prise (`claim`). Ce module garantit l'ordre : **une seule prise en vol par page**, les suivantes
//   sont chaînées derrière et ne partent que si leur jeton est encore le courant de leur champ.
// - L'abonnement à l'événement précède le premier `claim`.
// - `applied:false`, `superseded:true` et `state = null` sont des annulations ordinaires.
// - Aucun `claim` ni `unload` au chargement de la page : le moteur coupe lui-même la prise d'une
//   page qui se recharge.
import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { presentUserMessage } from '../i18n/userMessage.js';

export const AUDIO_STATE_EVENT = 'audio-output-state';
// Un survol répété ne rappelle pas le moteur plus d'une fois par ce délai (le moteur relâche un flux
// resté sans lecture 30 s : le délai reste bien en dessous).
export const WARM_THROTTLE_MS = 10_000;

/** Texte présentable d'une erreur du moteur (`UserMessage` d'un événement ou d'un rejet IPC). */
export function describeAudioError(error) {
  return presentUserMessage(error).message;
}

function newToken() {
  return globalThis.crypto.randomUUID();
}

/**
 * @param {object} [deps] `invoke`, `listen`, `newToken` : injectables (tests).
 */
export function createNativeTransport({ invoke = tauriInvoke, listen = tauriListen, makeToken = newToken, now = Date.now } = {}) {
  /** jeton -> abonné `{ onEvent(event), onEvicted(evicted) }` */
  const subscribers = new Map();
  let subscription = null;
  let claimQueue = Promise.resolve();
  let lastWarmAt = null;
  const sent = new Set();

  function dispatch(event) {
    if (!event || typeof event !== 'object') return;
    const evicted = event.evicted;
    if (evicted && typeof evicted.loadId === 'string') {
      subscribers.get(evicted.loadId)?.onEvicted?.(evicted);
    }
    if (typeof event.loadId === 'string') subscribers.get(event.loadId)?.onEvent?.(event);
  }

  function ensureSubscribed() {
    if (!subscription) {
      subscription = Promise.resolve(listen(AUDIO_STATE_EVENT, (message) => dispatch(message?.payload ?? message)))
        .catch((error) => {
          subscription = null;
          throw error;
        });
    }
    return subscription;
  }

  return {
    newToken: makeToken,

    // Disk operations must release paused sessions too, and propagate unload errors.
    releaseAll() {
      const run = async () => {
        for (const token of [...sent]) {
          subscribers.get(token)?.onEvicted?.({ loadId: token });
          // onEvicted forgets the token locally. Retain it until unload succeeds,
          // so a failed unload is retried before another disk attempt.
          sent.add(token);
          await invoke('audio_output_unload', { loadId: token });
          sent.delete(token);
        }
      };
      const result = claimQueue.then(run, run);
      claimQueue = result.then(() => undefined, () => undefined);
      return result;
    },

    /** Abonne le champ à son jeton ; rend la fonction de retrait. */
    register(token, subscriber) {
      subscribers.set(token, subscriber);
      return () => {
        if (subscribers.get(token) === subscriber) subscribers.delete(token);
      };
    },

    /**
     * Prise au geste. Chaînée derrière toute prise en vol. `isCurrent()` est vérifié au moment de
     * l'envoi : si le champ a changé de jeton entre-temps, rien n'est envoyé (`{ skipped: true }`).
     * Rejette si l'abonnement ou la commande échoue.
     */
    claim(token, isCurrent = () => true) {
      const run = async () => {
        if (!isCurrent()) return { skipped: true };
        await ensureSubscribed();
        if (!isCurrent()) return { skipped: true };
        sent.add(token);
        const reply = await invoke('audio_output_claim', { loadId: token });
        return { skipped: false, applied: reply?.applied !== false, revision: reply?.revision ?? 0 };
      };
      const result = claimQueue.then(run, run);
      claimQueue = result.then(() => undefined, () => undefined);
      return result;
    },

    /** Décharge la prise du jeton, derrière toute prise en vol, seulement si son `claim` est parti. */
    release(token) {
      const run = async () => {
        if (!sent.has(token)) return;
        sent.delete(token);
        try {
          await invoke('audio_output_unload', { loadId: token });
        } catch {
          // Décharge au démontage : une erreur n'a personne à qui s'adresser.
        }
      };
      const result = claimQueue.then(run, run);
      claimQueue = result.then(() => undefined, () => undefined);
      return result;
    },

    /**
     * Préouvre la sortie (survol / focus du bouton ▶) pour que le premier Play ne paie pas l'ouverture
     * du périphérique. Sans prise, sans abonnement ; un échec n'est pas montré (le Play dira l'erreur).
     */
    warm() {
      const at = now();
      if (lastWarmAt !== null && at - lastWarmAt < WARM_THROTTLE_MS) return Promise.resolve();
      lastWarmAt = at;
      return Promise.resolve()
        .then(() => invoke('audio_output_warm'))
        .then(() => undefined, () => undefined);
    },

    openFile: (loadId, path) => invoke('audio_output_open_file', { loadId, path }),
    openEntry: (loadId, entry) => invoke('audio_output_open_entry', { loadId, ...entry }),
    // Recette de l'atelier : `recipe` (JSON de la recette) et `sources` (`{ <sourceId>: <chemin> }`),
    // à l'identique des commandes `audio_workshop_*`.
    openRecipe: (loadId, recipe, sources) => invoke('audio_output_open_recipe', { loadId, recipe, sources }),
    updateRecipe: (loadId, recipe, sources) => invoke('audio_output_update_recipe', { loadId, recipe, sources }),
    // Navette : `direction` 'forward' | 'reverse', `rate` 1, 2, 4 ou 8, depuis `fromFrame` ou la position courante.
    shuttle: (loadId, direction, rate, fromFrame) => invoke(
      'audio_output_shuttle',
      fromFrame == null ? { loadId, direction, rate } : { loadId, direction, rate, fromFrame },
    ),
    // Joue `[fromFrame, toFrame)` puis passe en pause à `fromFrame` ('start') ou `toFrame` ('end').
    playRange: (loadId, fromFrame, toFrame, returnTo) => invoke('audio_output_play_range', { loadId, fromFrame, toFrame, returnTo }),
    play: (loadId, fromFrame) => invoke('audio_output_play', fromFrame == null ? { loadId } : { loadId, fromFrame }),
    pause: (loadId) => invoke('audio_output_pause', { loadId }),
    seek: (loadId, frame) => invoke('audio_output_seek', { loadId, frame }),
    stop: (loadId) => invoke('audio_output_stop', { loadId }),
    state: (loadId) => invoke('audio_output_state', { loadId }),
    forget(token) {
      sent.delete(token);
    },
  };
}

let sharedTransport = null;

export function getNativeTransport() {
  sharedTransport ??= createNativeTransport();
  return sharedTransport;
}
