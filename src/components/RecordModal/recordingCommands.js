// Commandes de la capture micro native, vues de la modale d'enregistrement.
import { invoke, Channel } from '@tauri-apps/api/core';

/**
 * Nom définitif du fichier : caractères interdits remplacés, extension `.flac` (le moteur
 * natif écrit toujours du FLAC), nom de secours si le champ est vide.
 */
export function takeFileName(rawName, now = Date.now()) {
  const safeName = String(rawName ?? '').trim().replace(/[<>:"/\\|?*\[\]+]/g, '_') || `rec_${now}`;
  return /\.flac$/i.test(safeName) ? safeName : `${safeName}.flac`;
}

/** Démarre la prise ; `onEvent` reçoit la progression et l'interruption éventuelle. */
export async function startTake(outputArguments, onEvent) {
  const channel = new Channel();
  channel.onmessage = onEvent;
  return invoke('microphone_start', { ...outputArguments, onEvent: channel });
}

/** Arrête la prise : le FLAC est publié sous un nom provisoire et renvoyé pour l'aperçu. */
export function stopTake() {
  return invoke('microphone_stop');
}

/** Met la prise en pause ou la reprend : le son qui arrive en pause n'est pas gardé. */
export function setTakePaused(paused) {
  return invoke('microphone_set_paused', { paused });
}

/** Abandonne la prise en cours ou en attente de nom ; ne lève jamais (fermeture, démontage). */
export function cancelTake() {
  return invoke('microphone_cancel').catch(() => {});
}

/** Donne son nom à la prise en attente, sans écraser ; renvoie le chemin réel. */
export function commitTake(fileName) {
  return invoke('microphone_commit', { fileName });
}

/** Vérifie l'accès au micro avant le décompte (invite du système à la première utilisation). */
export function prepareTake() {
  return invoke('microphone_prepare');
}
