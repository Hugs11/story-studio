// openFromField : fin = waitMontageReady ; zone champ ; fragile : libellé français et champ non partagé (S1).
// waitMontageReady : fin = onde sans note + commandes disponibles ; zone montage ; fragile : pas de statut DOM explicite.
// activateZone : fin = data-active=true ; zone demandée ; fragile : cliquer seulement l'en-tête, pas le canevas.
// openInSource : fin = nom + onde + data-listen=exact ; zone source ; fragile : noms homonymes / filtres Médias.
// setMarks : fin = marques .gd puis .piece ; zone source ; fragile : texte tronqué au dixième, ±0,05 s.
// pose : fin = recette IPC changée + durée affichée changée ; zone source ; fragile : durée identique sans compteur de blocs.
// seekMontage : fin = data-time du ZoneTransport après chaque touche ; zone montage ; fragile : raccourcis par défaut requis.
// splitAt : fin = recette IPC changée + commandes disponibles ; zone montage ; fragile : coupe intérieure à un bloc requise.
// clickBlock : fin = curseur grab puis bouton de fondu actif ; zone montage ; fragile : atSec intérieur, hors fondu/bord.
// deleteSelected : fin = recette IPC changée + commandes disponibles ; zone montage ; fragile : sélection préalable requise.
// closeNextGap : fin = I/O disponibles, clic vide puis recette IPC changée ; zone montage ; fragile : une piste, bouton seul sans selGap.
// crossfadeSelected : fin = recette IPC changée + commandes disponibles ; zone montage ; fragile : voisin gauche jointif requis.
// blockGain : fin = gain IPC demandé + commandes disponibles ; zone montage ; fragile : ligne <2 px par 3 dB à 56 px, gain inchangé sans IPC.
// validate : fin = settledGesture + atelier fermé ; zone champ ; fragile : validation partagée réservée à S2.
// closeDiscard : fin = atelier fermé après confirmation éventuelle ; zone atelier ; fragile : dialogue conditionnel.
import { timelineExtent, RULER_HEIGHT } from '../../src/components/AudioWorkshop/workshopTimeline.js';
import { levelFrame, gainAtY, snapGain, hasLevelLine } from '../../src/components/AudioWorkshop/workshopLevels.js';
import { workshop, sourcePanel, sourceWave, montagePanel, clockSeconds } from './workshop.mjs';
import { until, settledGesture } from './c10-helpers.mjs';
import { parseSharedCount } from './workshop-library.mjs';

const RATE = 44100;
const STEP = 0.05;
const FAR_STEP = 10; // AudioWorkshop.jsx : SEEK_FAR_SECONDS (Maj + flèche = seek, sans pré-écoute).
const fail = (name, detail) => { throw new Error(`${name} : ${detail}`); };

/** Groupes de touches ; cible arrondie au multiple de step le plus proche, calcul en trames. */
export function nudgePlan(fromSec, toSec, { step = STEP, farStep = FAR_STEP } = {}) {
  const unit = Math.round(step * RATE);
  const far = Math.round(farStep * RATE);
  if (!(unit > 0) || far < unit || far % unit) fail('nudgePlan', 'pas long non multiple du pas court');
  const delta = Math.round(toSec / step) * unit - Math.round(fromSec * RATE);
  if (delta % unit) fail('nudgePlan', 'départ hors grille du pas court');
  const direction = delta < 0 ? 'ArrowLeft' : 'ArrowRight';
  const distance = Math.abs(delta);
  return [
    { key: `Shift+${direction}`, count: Math.floor(distance / far) },
    { key: direction, count: (distance % far) / unit },
  ].filter(({ count }) => count > 0);
}

/** Coordonnées écran ; track est un indice à partir de zéro, hauteurs réelles des pistes. */
export function timelineGeometry({ box, scrollWidth, scrollLeft, montageSeconds, laneHeights }) {
  const pixelsPerSecond = scrollWidth / timelineExtent(montageSeconds);
  return {
    pixelsPerSecond,
    xAt: sec => box.x + sec * pixelsPerSecond - scrollLeft,
    laneTop: track => box.y + RULER_HEIGHT + laneHeights.slice(0, track).reduce((a, b) => a + b, 0),
  };
}

/** Inverse affine de gainAtY ; conserver les fractions de pixel jusqu'à page.mouse.move. */
export function gainDragY({ laneTop, laneHeight, compact, db }) {
  const frame = levelFrame({ top: laneTop, laneHeight, compact });
  const topGain = gainAtY(frame, frame.waveTop);
  const bottomGain = gainAtY(frame, frame.waveTop + frame.span);
  return frame.waveTop + frame.span * (topGain - db) / (topGain - bottomGain);
}

const button = (page, name) => montagePanel(page).getByRole('button', { name, exact: true });
const transportTime = panel => panel.locator('.zbar .tcode[data-time]');
async function readTime(panel) {
  const value = await transportTime(panel).getAttribute('data-time');
  if (value === null) fail('position atelier', 'data-time absent du transport');
  return Number(value);
}
const enabled = (page, locator, label) => until(page, label, async () => await locator.isVisible() && !await locator.isDisabled(), 60_000);

export async function waitMontageReady(page) {
  await workshop(page).waitFor({ timeout: 60_000 });
  await montagePanel(page).locator('.aw-tl-wave').waitFor({ timeout: 60_000 });
  await until(page, 'waitMontageReady : montage chargé', async () => !await montagePanel(page).locator('.aw-wave-note').count(), 60_000);
  // Actif même pour un montage vide et à quatre pistes ; contrairement à Valider ou Ajouter une piste.
  await enabled(page, button(page, 'Repère (M)'), 'waitMontageReady : commandes disponibles');
}

export async function openFromField(page, field) {
  await field.getByRole('button', { name: 'Éditer l’audio', exact: true }).click();
  await waitMontageReady(page);
}

export async function activateZone(page, zone) {
  if (!['source', 'montage'].includes(zone)) fail('activateZone', `zone inconnue ${zone}`);
  const panel = zone === 'source' ? sourcePanel(page) : montagePanel(page);
  await panel.locator('.zh .zt').click();
  await until(page, `activateZone : ${zone}`, async () => await panel.getAttribute('data-active') === 'true');
}

export async function openInSource(page, name) {
  const panel = workshop(page).locator('.wpanel');
  if (await panel.evaluate(el => el.classList.contains('closed'))) await panel.locator('.wp-tabs > button.is-active').click();
  await panel.locator('.wp-body').waitFor();
  await panel.locator('.me-list-row').filter({ has: page.getByText(name, { exact: true }) }).dblclick();
  await until(page, `openInSource : en-tête ${name}`, async () => await sourcePanel(page).locator('.zh .zn').evaluate((el, expected) => el.firstChild?.textContent === expected, name));
  await sourceWave(page).waitFor({ timeout: 60_000 });
  await until(page, `openInSource : écoute exacte ${name}`, async () => await sourcePanel(page).getAttribute('data-listen') === 'exact', 120_000);
}

async function moveFrom(page, panel, fromSec, toSec, label) {
  let expected = fromSec;
  for (const { key, count } of nudgePlan(fromSec, toSec)) {
    const delta = (key.includes('Left') ? -1 : 1) * (key.startsWith('Shift') ? FAR_STEP : STEP);
    for (let i = 0; i < count; i++) {
      expected = Math.round((expected + delta) * RATE) / RATE;
      await page.keyboard.press(key);
      await until(page, `${label} : position ${expected}`, async () => Math.abs(await readTime(panel) - expected) <= 1 / RATE);
    }
  }
  const actual = await readTime(panel);
  if (Math.abs(actual - toSec) > STEP + 1e-9) fail(label, `position ${actual}, attendue ${toSec} (±0,05 s)`);
  return actual;
}

async function goStart(page, panel) {
  await page.keyboard.press('Home');
  await until(page, 'Début : position zéro', async () => await readTime(panel) === 0);
}

export async function setMarks(page, inSec, outSec) {
  await activateZone(page, 'source');
  const panel = sourcePanel(page);
  await goStart(page, panel);
  await moveFrom(page, panel, 0, inSec, 'setMarks entrée');
  await page.keyboard.press('i');
  // SourcePanel n'expose aucun data-* pour les marques. Le data-time du transport
  // suit la pré-écoute des flèches et ses retours natifs, pas la marque mémorisée par I/O.
  await until(page, 'setMarks : entrée affichée ±0,05 s', async () => Math.abs(clockSeconds(await panel.locator('.zgut .gd').nth(0).innerText())[0] - inSec) <= STEP + 1e-9);
  // La tête peut avoir changé depuis I : repartir d'une origine connue pour O.
  await goStart(page, panel);
  await moveFrom(page, panel, 0, outSec, 'setMarks sortie');
  await page.keyboard.press('o');
  await until(page, 'setMarks : sortie affichée ±0,05 s', async () => Math.abs(clockSeconds(await panel.locator('.zgut .gd').nth(1).innerText())[0] - outSec) <= STEP + 1e-9);
  await until(page, 'setMarks : plage .piece ±0,05 s', async () => {
    const [a, b] = clockSeconds(await panel.locator('.piece').innerText());
    return Math.abs(a - inSec) <= STEP + 1e-9 && Math.abs(b - outSec) <= STEP + 1e-9;
  });
}

// Observation passive de l'IPC produit, armée avant le geste ; aucune invocation ni mutation du store par le helper.
async function changedRecipe(page, label, action) {
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/audio_workshop_apply_gesture') && r.request().postDataJSON()?.gesture?.kind !== 'crossfadeMax', { timeout: 60_000 })
      .catch(() => fail(label, 'aucune réponse IPC de mutation (sélection, geste sans effet ou refus à vérifier)')),
    settledGesture(page, action),
  ]);
  const before = response.request().postDataJSON().recipe;
  const { recipe } = await response.json();
  if (!response.ok() || !recipe || JSON.stringify(before) === JSON.stringify(recipe)) fail(label, 'recette IPC absente, refusée ou inchangée');
  await waitMontageReady(page);
  return { before, recipe };
}

export async function pose(page, kind) {
  if (!['E', 'W', 'D'].includes(kind)) fail('pose', `touche inconnue ${kind}`);
  await activateZone(page, 'source');
  const duration = montagePanel(page).locator('.zh .tcode');
  const before = await duration.innerText();
  await changedRecipe(page, `pose ${kind}`, () => page.keyboard.press(kind.toLowerCase()));
  await until(page, `pose ${kind} : durée affichée changée (sans compteur DOM de blocs)`, async () => await duration.innerText() !== before);
}

export async function seekMontage(page, sec) {
  await activateZone(page, 'montage');
  await goStart(page, montagePanel(page));
  await moveFrom(page, montagePanel(page), 0, sec, 'seekMontage');
}

export async function splitAt(page, sec) {
  // La dernière pose sélectionne son bloc (C dans B1). S ne coupe que la
  // sélection si elle existe : viser d'abord le corps du bloc sous la coupe.
  await clickBlock(page, { track: 0, atSec: sec });
  await seekMontage(page, sec);
  await changedRecipe(page, 'splitAt', () => page.keyboard.press('s'));
}

async function fieldGeometry(page, track, atSec) {
  const panel = montagePanel(page);
  const wave = panel.locator('.aw-tl-wave');
  const box = await wave.boundingBox();
  const { scrollWidth, scrollLeft } = await wave.evaluate(el => ({ scrollWidth: el.scrollWidth, scrollLeft: el.scrollLeft }));
  const rows = await panel.locator('.tl-gut .th').evaluateAll(els => els.map(el => ({ top: parseFloat(el.style.top), height: parseFloat(el.style.height), compact: !el.querySelector('.th-rz') })));
  const row = rows[track];
  if (!row) fail('géométrie', `piste absente ${track} (indice zéro)`);
  const montageSeconds = clockSeconds(await panel.locator('.zh .tcode').innerText())[0] ?? 0;
  const geometry = timelineGeometry({ box, scrollWidth, scrollLeft, montageSeconds, laneHeights: rows.map(r => r.height) });
  const x = geometry.xAt(atSec);
  const laneTop = box.y + row.top; // style.top inclut le défilement vertical réel des pistes.
  if (x <= box.x || x >= box.x + box.width || laneTop < box.y + RULER_HEIGHT || laneTop + row.height > box.y + box.height) fail('géométrie', 'cible hors fenêtre ; zoomer/défiler avant le geste');
  return { wave, x, laneTop, laneHeight: row.height, compact: row.compact };
}

async function cursorAt(page, wave, x, y) {
  await page.mouse.move(x, y);
  // Laisser React publier le hit-test de ce pointermove avant de relire son curseur.
  return wave.evaluate(el => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.style.cursor)))));
}

export async function clickBlock(page, { track, atSec }) {
  await activateZone(page, 'montage');
  const g = await fieldGeometry(page, track, atSec);
  const frame = levelFrame({ top: g.laneTop, laneHeight: g.laneHeight, compact: g.compact });
  const middle = frame.waveTop + frame.span / 2;
  for (const y of [middle, middle + 8, middle - 8]) {
    if (await cursorAt(page, g.wave, g.x, y) !== 'grab') continue;
    await page.mouse.click(g.x, y);
    await enabled(page, button(page, 'Fondu d’entrée'), 'clickBlock : bloc sélectionné');
    return;
  }
  fail('clickBlock', 'aucun corps de bloc hors ligne de gain à cette position');
}

export async function deleteSelected(page) {
  await activateZone(page, 'montage');
  await changedRecipe(page, 'deleteSelected', () => page.keyboard.press('Delete'));
}

export async function closeNextGap(page) {
  await activateZone(page, 'montage');
  if (await montagePanel(page).locator('.tl-gut .th').count() !== 1) fail('closeNextGap', 'plusieurs pistes : le vide global et le vide local ne sont pas équivalents');
  await montagePanel(page).locator('.zh button.warn').click();
  // gotoNextGap pose seulement I/O. remove() ignore ces marques : sélectionner aussi le vide local par le canevas.
  await enabled(page, montagePanel(page).locator('.aw-cut-btn'), 'closeNextGap : plage du vide sélectionnée');
  const start = await readTime(montagePanel(page));
  // Maj+O rejoint la marque de sortie sans la modifier ; data-time reste précis en trames.
  await page.keyboard.press('Shift+o');
  await until(page, 'closeNextGap : position sur la sortie du vide', async () => await readTime(montagePanel(page)) > start);
  const stop = await readTime(montagePanel(page));
  const atSec = (start + stop) / 2;
  const g = await fieldGeometry(page, 0, atSec);
  const y = g.laneTop + g.laneHeight / 2;
  if (await cursorAt(page, g.wave, g.x, y) !== 'pointer') fail('closeNextGap', 'vide non atteignable dans la fenêtre');
  await page.mouse.click(g.x, y);
  await deleteSelected(page);
}

export async function crossfadeSelected(page) {
  await activateZone(page, 'montage');
  const target = button(page, 'Fondu enchaîné');
  await enabled(page, target, 'crossfadeSelected : voisin gauche jointif');
  // useWorkshopEditing interroge crossfadeMax avant toute mutation. Sans
  // marge source (notamment in=0), il notifie le refus sans envoyer de geste.
  // Observer les deux réponses dès le clic, sinon changedRecipe attendrait
  // 60 s une mutation que le produit ne lancera jamais.
  const responses = [];
  const observe = response => {
    if (response.url().endsWith('/audio_workshop_apply_gesture')) responses.push(response);
  };
  page.on('response', observe);
  try {
    await settledGesture(page, () => target.click());
    for (const response of responses) {
      const request = response.request().postDataJSON();
      const result = await response.json();
      if (request.gesture?.kind === 'crossfadeMax') {
        if (result.frames === 0) fail('crossfadeSelected', 'fondu refusé : aucune marge source (crossfadeMax=0)');
        continue;
      }
      if (!response.ok() || !result.recipe || JSON.stringify(request.recipe) === JSON.stringify(result.recipe)) {
        fail('crossfadeSelected', 'recette IPC absente, refusée ou inchangée');
      }
      await waitMontageReady(page);
      return;
    }
    fail('crossfadeSelected', 'aucune réponse IPC de mutation après le geste');
  } finally {
    page.off('response', observe);
  }
}

export async function blockGain(page, { track, atSec, db }) {
  await clickBlock(page, { track, atSec });
  const g = await fieldGeometry(page, track, atSec);
  if (!hasLevelLine({ width: Infinity, laneHeight: g.laneHeight, compact: g.compact })) fail('blockGain', 'piste sans ligne de niveau');
  if (snapGain(db) !== db) fail('blockGain', 'gain hors bornes ou hors pas de 0,5 dB');
  // Le gain courant n'est pas exposé. Chercher la ligne par le curseur produit (ns-resize), sans supposer 0 dB.
  const low = gainDragY({ ...g, db: 12 });
  const high = gainDragY({ ...g, db: -24 });
  for (let y = low; y <= high; y += 2) {
    if (await cursorAt(page, g.wave, g.x, y) !== 'ns-resize') continue;
    const { recipe } = await changedRecipe(page, 'blockGain', async () => {
      await page.mouse.down();
      try { await page.mouse.move(g.x, gainDragY({ ...g, db }), { steps: 4 }); }
      finally { await page.mouse.up(); }
    });
    const frame = Math.round(atSec * recipe.timelineRate);
    const block = recipe.tracks[track].blocks.find(b => b.at <= frame && b.at + b.out - b.in > frame);
    if (block?.gainDb !== db) fail('blockGain', `gain obtenu ${block?.gainDb}, attendu ${db}`);
    return;
  }
  fail('blockGain', 'ligne introuvable : bloc étroit, fondu ou cible hors partie plate');
}

// Pied d'un champ (AudioWorkshop.jsx:920-936, workshopMenus.js:137-146) : « Valider » si le son ne sert qu'ici ;
// son partagé (≥ 2 endroits connus) : « Seulement ici » (shared: 'here') et « Mettre à jour les N endroits »
// (shared: 'all', rend { count }). Sans option : comportement d'origine, inchangé.
// Fin : geste réglé, atelier fermé. 'all' : si l'atelier reste ouvert avec la carte foot.all.partial
// (« Mise à jour incomplète (endroits mis à jour : X sur Y) : … », AudioWorkshop.jsx:701-705), erreur VALIDATE_PARTIAL.
// Fragile : une autre erreur de validation laisse l'atelier ouvert → expiration (comme l'appel sans option).
const PARTIAL_UPDATE = /^Mise à jour incomplète \(endroits mis à jour : \d+ sur \d+\) : les autres gardent l’ancien son\.$/;

export async function validate(page, { shared } = {}) {
  if (shared === undefined) {
    const apply = workshop(page).getByRole('button', { name: 'Valider', exact: true });
    await enabled(page, apply, 'validate : Valider actif');
    await settledGesture(page, () => apply.click());
    await workshop(page).waitFor({ state: 'hidden', timeout: 60_000 });
    return;
  }
  if (shared !== 'all' && shared !== 'here') fail('validate', `shared inconnu ${shared}`);
  const name = shared === 'all' ? /^Mettre à jour les \d+ endroits$/ : 'Seulement ici';
  const apply = workshop(page).getByRole('button', { name, exact: true });
  await enabled(page, apply, `validate : ${shared === 'all' ? 'Mettre à jour les N endroits' : 'Seulement ici'} actif`);
  const count = shared === 'all' ? parseSharedCount((await apply.innerText()).trim()) : undefined;
  await settledGesture(page, () => apply.click());
  const partial = page.locator('.notification-toast__title').filter({ hasText: PARTIAL_UPDATE }).first();
  await until(page, 'validate : atelier fermé', async () => {
    if (!await workshop(page).isVisible()) return true;
    if (shared === 'all' && await partial.isVisible()) {
      const error = new Error(await partial.innerText());
      error.name = 'VALIDATE_PARTIAL';
      throw error;
    }
    return false;
  }, 60_000);
  return shared === 'all' ? { count } : undefined;
}

export async function closeDiscard(page) {
  await workshop(page).locator('footer').getByRole('button', { name: 'Fermer', exact: true }).click();
  const discard = workshop(page).getByRole('button', { name: 'Fermer quand même', exact: true });
  await until(page, 'closeDiscard : fermé ou confirmation proposée', async () => !await workshop(page).isVisible() || await discard.isVisible());
  if (await discard.isVisible()) await discard.click();
  await workshop(page).waitFor({ state: 'hidden', timeout: 60_000 });
}
