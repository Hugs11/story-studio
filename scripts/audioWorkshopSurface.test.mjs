import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import react from '@vitejs/plugin-react';
import { createServer } from './viteTestServer.mjs';

// Surface SSR de l'atelier (patron `i18nMediaSurface.test.mjs`) : FR, EN, IT et pseudo, sans fuite de
// clé ni texte hors catalogue. Les infobulles (rendues au survol) sont exposées en attribut `title`.
const noop = () => {};
const AUTHOR_ITEM = { id: 'a', path: '/w/_AUTHOR_a.mp3', name: '_AUTHOR_a.mp3', kind: 'audio', exists: true, durationSecs: 181 };

function server() {
  return createServer({ configFile: false, plugins: [{ name: 'workshop-fixtures', enforce: 'pre', transform(code, id) {
    if (id.endsWith('/common/Tooltip.jsx')) return 'import { createElement } from "react"; export function Tooltip({ text, children }) { return createElement("span", { "data-tip": "" }, children, createElement("i", { title: "tip" }, text)); }';
    return code;
  } }, react()], optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
}

async function surfaces(s) {
  const { initializeI18n } = await s.ssrLoadModule('/src/i18n/index.js');
  const runtime = initializeI18n('fr');
  const { AudioWorkshop } = await s.ssrLoadModule('/src/components/AudioWorkshop/AudioWorkshop.jsx');
  const { MediaExplorerActions } = await s.ssrLoadModule('/src/components/MediaExplorer/MediaExplorerActions.jsx');
  const { SourcePanel } = await s.ssrLoadModule('/src/components/AudioWorkshop/SourcePanel.jsx');
  const { DiscardDialog } = await s.ssrLoadModule('/src/components/AudioWorkshop/DiscardDialog.jsx');
  const { ExtractNameDialog } = await s.ssrLoadModule('/src/components/AudioWorkshop/ExtractNameDialog.jsx');
  const { resolveSourceRange } = await s.ssrLoadModule('/src/components/AudioWorkshop/workshopRecipe.js');
  const peaks = { sampleRate: 44100, windowSamples: 882, totalSamples: 44100, duration: 1, windowSeconds: 0.02, count: 2, windows: Int16Array.from([-10, 10, -20, 20]) };
  const transport = { playing: false, time: 12.5, duration: 181, error: null, listening: false, seek: noop, playPause: noop, listenRange: noop, pause: noop, warm: noop };
  const panel = {
    name: '_AUTHOR_a.mp3', path: '/w/_AUTHOR_a.mp3', contextName: null, duration: 181, peaks, peaksError: false,
    view: { zoom: 1, anchor: null }, onViewChange: noop, markIn: null, markOut: null,
    range: resolveSourceRange({ markIn: null, markOut: null, length: 181 * 44100 }), transport,
    extract: { status: 'ready', busy: false }, onMarkIn: noop, onMarkOut: noop, onGoStart: noop, onAskExtract: noop,
  };
  const marked = { ...panel, markIn: 12, markOut: 45, range: resolveSourceRange({ markIn: 12, markOut: 45, length: 181 * 44100 }) };
  const scenarios = [
    [AudioWorkshop, { item: AUTHOR_ITEM, onClose: noop }],
    [AudioWorkshop, { item: AUTHOR_ITEM, contextRequest: { storyNames: ['_AUTHOR_S1_'] }, onClose: noop }],
    [AudioWorkshop, { item: AUTHOR_ITEM, contextRequest: { storyNames: [''] }, onClose: noop }],
    [SourcePanel, panel],
    [SourcePanel, marked],
    [SourcePanel, { ...marked, contextName: '_AUTHOR_S1_', transport: { ...transport, playing: true, listening: true } }],
    [SourcePanel, { ...panel, peaks: null, peaksError: true, extract: { status: 'failed', busy: false }, transport: { ...transport, error: { key: 'workshop:refusal.generic' } } }],
    [SourcePanel, { ...panel, peaks: null, extract: { status: 'pending', busy: false } }],
    [SourcePanel, { ...marked, extract: { status: 'ready', busy: true } }],
    [SourcePanel, { ...panel, markIn: 50, markOut: 20, range: resolveSourceRange({ markIn: 50, markOut: 20, length: 181 * 44100 }) }],
    [ExtractNameDialog, { sentence: '_AUTHOR_ phrase de la plage', defaultName: '_AUTHOR_a — extrait', onCancel: noop, onConfirm: noop }],
    // Navette : arrière ×2 sur la source exacte, avant ×4, avant ×1 (sans indicateur), J avant la source exacte.
    [SourcePanel, { ...panel, transport: { ...transport, playing: true, listen: 'exact', shuttle: { direction: 'reverse', rate: 2 } } }],
    [SourcePanel, { ...panel, transport: { ...transport, playing: true, listen: 'exact', shuttle: { direction: 'forward', rate: 4 } } }],
    [SourcePanel, { ...panel, transport: { ...transport, playing: true, listen: 'exact', shuttle: { direction: 'forward', rate: 1 } } }],
    [SourcePanel, { ...panel, transport: { ...transport, listen: 'direct', reversePreparing: true } }],
    // Origine champ : source vide avec invite, montage rempli par la recette, question de fermeture.
    [AudioWorkshop, { field: { file: '/w/_AUTHOR_a.mp3', onPick: noop, origin: { kind: 'recit', name: '_AUTHOR_S1_' } }, onClose: noop }],
    [AudioWorkshop, { field: { file: '/w/_AUTHOR_a.mp3', onPick: noop, origin: { kind: 'selection', name: '_AUTHOR_S1_' } }, onClose: noop }],
    [AudioWorkshop, { field: { file: '/w/_AUTHOR_a.mp3', onPick: noop, origin: { kind: 'other', name: '_AUTHOR_S1_' } }, onClose: noop }],
    [SourcePanel, { ...panel, empty: true, peaks: null }],
    [DiscardDialog, { onContinue: noop, onDiscard: noop }],
    [AudioWorkshop, { onClose: noop }],
    [MediaExplorerActions, { view: 'grid', activeFilters: new Set(['audio']), onNewMontage: noop }],
    [MediaExplorerActions, { view: 'grid', activeFilters: new Set(['image']), onNewMontage: noop }],
  ];
  const render = () => scenarios.map(([Component, props]) => renderToStaticMarkup(
    React.createElement(I18nextProvider, { i18n: runtime }, React.createElement(Component, props))));
  return { runtime, render };
}

function assertPseudoSurface(html, label) {
  assert.doesNotMatch(html, /(?:workshop|media):[a-zA-Z]+\.|\[object Object\]/, label);
  const values = [...html.matchAll(/>([^<>]+)</g)].map((match) => match[1]);
  values.push(...[...html.matchAll(/(?:title|aria-label|placeholder|alt)="([^"]+)"/g)].map((match) => match[1]));
  for (const raw of values) {
    const value = raw.replaceAll('&#x27;', '\'').replaceAll('&amp;', '&').replaceAll('&quot;', '"');
    // Données d'auteur, glyphes, durées et nombres : ni traduits ni pseudo-traduits.
    if (!/\p{L}{2,}/u.test(value) || value.includes('_AUTHOR_') || /^(?:tip|\{|\}|[0-9.:→ ()+-]+)$/.test(value)) continue;
    assert.ok(value.includes('[') || value.includes(']') || /[ëïü]/u.test(value), `${label} hors catalogue : ${value}`);
  }
}

test('atelier : surface FR, puis EN/IT/pseudo sans fuite de clé ni texte hors catalogue', async () => {
  const s = await server();
  try {
    const { runtime, render } = await surfaces(s);
    const french = render();
    french.forEach((html, index) => {
      assert.doesNotMatch(html, /workshop:|media:|\[object Object\]/, `fr scénario ${index}`);
      assert.doesNotMatch(html, /audio-splitter/, `fr scénario ${index}`);
    });
    // Textes de la maquette : en-tête, mention de l'histoire, barre, information de plage.
    assert.match(french[0], /Atelier audio/);
    assert.match(french[0], /Source/);
    // Temps au format de la maquette (m:ss, m:ss,d) : attente changée volontairement par le portage.
    assert.match(french[0], /Son entier \(3:01\)/);
    assert.match(french[0], /Créer un extrait/);
    assert.match(french[0], /Écouter la plage/);
    assert.doesNotMatch(french[0], /Depuis l’histoire/);
    assert.match(french[1], /Depuis l’histoire « _AUTHOR_S1_ » — l’histoire ne sera pas modifiée/);
    assert.match(french[2], /Depuis l’histoire « [^»]+ » — l’histoire ne sera pas modifiée/);
    assert.match(french[4], /Entrée 0:12,0 → Sortie 0:45,0 \(0:33\)/);
    assert.match(french[6], /role="alert"/);
    assert.match(french[9], /La sortie doit venir après l’entrée/);
    assert.match(french[10], /_AUTHOR_ phrase de la plage/);
    // Indicateur de navette : région polie toujours présente, texte seulement hors avant ×1 ; marque de l'écoute.
    assert.match(french[11], /aria-live="polite"[^>]*><span class="aw-shuttle">Arrière ×2</);
    assert.match(french[12], /<span class="aw-shuttle">Avant ×4</);
    assert.doesNotMatch(french[13], /aw-shuttle"/);
    assert.match(french[13], /aria-live="polite"/);
    assert.match(french[14], /<span class="aw-shuttle">Préparation de la lecture arrière…</);
    // Origine champ : source vide avec invite, destination du montage, gouttière des pistes, question de fermeture.
    assert.match(french[15], /aucun son ouvert/);
    assert.match(french[15], /Double-cliquez un son de la médiathèque pour l’ouvrir ici/);
    assert.match(french[15], /Remplace le récit de « _AUTHOR_S1_ »/);
    assert.match(french[15], /Pistes/);
    assert.match(french[15], /Valider/);
    assert.doesNotMatch(french[15], /Restaurer l’original/);
    assert.match(french[16], /Remplace l’audio de sélection de « _AUTHOR_S1_ »/);
    assert.match(french[17], /Remplace le son de « _AUTHOR_S1_ »/);
    assert.match(french[18], /Double-cliquez un son/);
    assert.match(french[19], /Les changements ne sont pas validés, ils seront perdus/);
    assert.match(french[19], /Fermer quand même/);
    assert.match(french[20], /zone src-sec[^\"]* empty/);
    assert.match(french[20], /Double-cliquez un son/);
    assert.match(french[20], /rien posé/);
    assert.match(french[20], /class="nmin"[^>]*value="Montage \d{4}-\d{2}-\d{2} \d{2}h\d{2}"/);
    assert.match(french[20], /<button[^>]*disabled=""[^>]*>Enregistrer comme nouveau son<\/button>/);
    assert.match(french[21], /aria-label="Nouveau montage"/);
    assert.match(french[21], /Créer un montage sans son de départ/);
    for (const markup of [french[21], french[22]]) {
      assert.match(markup, /aria-label="Nouveau montage"/);
      assert.match(markup, /data-media-tool="record"/);
      assert.match(markup, /data-media-tool="generate-tts"/);
    }
    assert.match(french[11], /data-listen="exact"/);
    assert.match(french[14], /data-listen="direct"/);
    assert.doesNotMatch(french[3], /aw-shuttle"/);
    for (const language of ['en', 'it', 'pseudo']) {
      await runtime.changeLanguage(language);
      render().forEach((html, index) => {
        assert.doesNotMatch(html, /workshop:|media:|\[object Object\]/, `${language} scénario ${index}`);
        if (language === 'pseudo') assertPseudoSurface(html, `scénario ${index}`);
        else assert.notEqual(html, french[index], `${language} scénario ${index} identique au FR`);
      });
    }
    await runtime.changeLanguage('fr');
    // L'épreuve détecte un texte resté hors catalogue (mutation en mémoire).
    assert.throws(() => assertPseudoSurface('<i title="tip">Créer un extrait</i>', 'mutation'), /hors catalogue : Créer un extrait/);
  } finally { await s.close(); }
});

test('atelier ouvert : imports et colonnes sont disponibles dans les deux positions du panneau', async () => {
  const s = await server();
  try {
    const { initializeI18n } = await s.ssrLoadModule('/src/i18n/index.js');
    initializeI18n('fr');
    const { ProjectContext } = await s.ssrLoadModule('/src/store/ProjectContext.js');
    const { WorkshopMediaPanel } = await s.ssrLoadModule('/src/components/AudioWorkshop/WorkshopMediaPanel.jsx');
    for (const dock of ['bottom', 'right']) {
      const html = renderToStaticMarkup(React.createElement(ProjectContext.Provider, {
        value: { onImportMedia: noop, onImportMediaFolder: noop },
      }, React.createElement(WorkshopMediaPanel, { items: [], open: true, dock })));
      for (const label of ['Importer des fichiers', 'Importer un dossier', 'Colonnes visibles']) {
        const button = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
        assert.ok(button, `${dock} : ${label}`);
        assert.doesNotMatch(button, /disabled/, `${dock} : ${label} disponible`);
      }
    }
  } finally { await s.close(); }
});
