// fadeFirstBlock (workshop.mjs:60-69) clique le fondu par défaut :
// src-tauri/src/services/audio_workshop/gestures/fades.rs:7,28-35 : 1 s.
// src-tauri/src/services/audio_workshop/profile.rs:132-139 :
// gain linéaire en amplitude, de 0 à 1.
export const F10_FADE_SEC = 1;

export function f10PackDurationChecks(measured, validated) {
  // silence.rs:18-25,261-273 : seuil RMS adaptatif =
  // clamp(P5 + min(8 dB, 0,4 × (P75 - P5)), -55, -36), fenêtres de
  // 1024 échantillons et attaque soutenue de 60 ms. Le début faible du
  // fondu peut donc être rogné avant l'ajout des bords (183-205).
  // Le seuil dépend du signal et du gain : convertir exactement ce seuil
  // en durée serait fragile. Borne de repli : FLAC moins le fondu entier,
  // sans tolérance supplémentaire en bas pour refuser tout B plus court.
  // src/config/audioProcessing.js:4 : bords par défaut = 0,4 s.
  return {
    leading: measured.leading >= 0.35 && measured.leading <= 0.45,
    trailing: measured.trailing >= 0.35 && measured.trailing <= 0.45,
    content: measured.content >= validated.duration - F10_FADE_SEC
      && measured.content <= validated.duration + 0.05,
  };
}
