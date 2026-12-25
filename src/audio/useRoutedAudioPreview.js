import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoutedAudioPlayer } from './transportRouting.js';

// Écoute simple d'un fichier. La libération reste attendable après une fin ou une erreur,
// jusqu'à ce que le moteur ait effectivement fermé le fichier.
// `error` : dernier échec de lecture (code Rust du moteur ou rejet IPC), que la surface présente
// par `presentUserMessage` et journalise ; effacé au geste suivant et au changement de fichier.
export function useRoutedAudioPreview(usage, path, { rewindOnPause = false } = {}) {
  const audioRef = useRef(null);
  const releasingRef = useRef(null);
  const requestRef = useRef(0);
  // Lecteur dont le `play()` est en vol (prise, ouverture du fichier) : `paused` reste vrai
  // jusqu'à la réponse du moteur, un second clic doit pourtant arrêter.
  const startingRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState(null);

  const release = useCallback(() => {
    requestRef.current += 1;
    startingRef.current = null;
    const audio = audioRef.current;
    audioRef.current = null;
    setPlaying(false);
    if (!audio) return releasingRef.current;
    audio.onplay = audio.onpause = audio.onended = audio.onerror = null;
    const releasing = Promise.resolve(audio.destroy()).catch(() => {});
    releasingRef.current = releasing;
    void releasing.finally(() => {
      if (releasingRef.current === releasing) releasingRef.current = null;
    });
    return releasing;
  }, []);

  useEffect(() => {
    setPlaying(false);
    setError(null);
    return () => { void release(); };
  }, [path, release]);

  function fail(audio, cause) {
    if (audioRef.current !== audio) return;
    setError(cause ?? null);
    void release();
  }

  async function toggle(range) {
    if (!path) return;
    setError(null);
    const current = audioRef.current;
    if (current && (!current.paused || startingRef.current === current)) {
      // Arrêt, y compris pendant l'ouverture : le lecteur annule le `play()` encore en vol.
      if (rewindOnPause) {
        await release();
        return;
      }
      startingRef.current = null;
      requestRef.current += 1;
      try {
        await current.pause();
      } catch (cause) {
        fail(current, cause);
      }
      return;
    }
    const request = ++requestRef.current;
    // Un clic pendant le déchargement attend le fichier ; une fermeture annule ce clic.
    if (releasingRef.current) await releasingRef.current;
    if (request !== requestRef.current) return;
    const audio = audioRef.current ?? createRoutedAudioPlayer(usage, { path });
    audioRef.current = audio;
    audio.onplay = () => setPlaying(true);
    audio.onpause = () => {
      setPlaying(false);
      // La file propose Arrêter : le prochain clic repart du début, y compris après éviction.
      // L'agrégateur propose Pause et garde sa position.
      // Libération différée d'un tour : un échec émet `pause` juste avant `error`, qui doit
      // encore trouver son gestionnaire.
      if (rewindOnPause) queueMicrotask(() => { if (audioRef.current === audio) void release(); });
    };
    audio.onended = () => { void release(); };
    // Le lecteur natif signale ses échecs (fichier illisible, sortie absente) par `error`, une fois.
    audio.onerror = (event) => fail(audio, event?.error ?? audio.error);
    startingRef.current = audio;
    try {
      if (range) await audio.playRange(...range);
      else await audio.play();
    } catch (cause) {
      fail(audio, cause);
    } finally {
      if (startingRef.current === audio) startingRef.current = null;
    }
  }

  return { playing, toggle: () => toggle(), playRange: (from, to) => toggle([from, to]), release, error };
}
