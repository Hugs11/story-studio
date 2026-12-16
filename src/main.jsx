import React from "react";
import ReactDOM from "react-dom/client";
import { I18nextProvider } from 'react-i18next';
import i18n, { initializeI18n } from './i18n';
import { loadLanguage } from './i18n/language';
import { admitEditorStartup } from './store/startupAdmission.js';
import { runSettingsMigrations } from "./store/persistentSettings";

// Admission precedes language persistence, migrations and editor module effects.
async function start() {
// Banc acoustique : `vite serve` avec VITE_AUDIO_PROBE=1 seulement ; constante fausse (branche supprimée) en build.
if (import.meta.env.DEV && import.meta.env.VITE_AUDIO_PROBE === '1') {
  const { runAudioProbe } = await import('./bench/audioProbe.js');
  runAudioProbe();
  return;
}
if (!await admitEditorStartup()) return;
const { default: App } = await import('./App');

// La détection précède toute migration.
initializeI18n(loadLanguage());

runSettingsMigrations();

// Chromium peut faire passer l'élément encore focus après un clic en
// `:focus-visible` dès la première touche pressée. Le contour apparaît alors
// sur l'ancien clic, sans suivre la sélection applicative. On réserve les
// anneaux de focus au parcours clavier réellement commencé avec Tab.
document.addEventListener('keydown', event => {
  if (event.key === 'Tab') {
    document.documentElement.setAttribute('data-keyboard-navigation', 'true');
  }
}, true);

document.addEventListener('pointerdown', () => {
  document.documentElement.removeAttribute('data-keyboard-navigation');
}, true);

// WebView2 doit autoriser le signal Ctrl+wheel pour exposer le pincement du
// trackpad au diagramme. On neutralise ici son action native afin qu'il ne
// zoome jamais l'interface entière ; le viewport du diagramme le consomme.
window.addEventListener('wheel', event => {
  if (event.ctrlKey) event.preventDefault();
}, { passive: false, capture: true });

// Désactiver le menu contextuel du navigateur (sauf dans les champs de texte)
document.addEventListener('contextmenu', e => {
  if (!e.target.matches('input, textarea')) e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <I18nextProvider i18n={i18n}>
      <App />
    </I18nextProvider>
  </React.StrictMode>,
);

}

void start();
