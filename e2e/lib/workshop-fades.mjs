// Gestes et relevés de l'atelier pour les fondus objets (b5-atelier-fondus).
// Observation seulement : la recette courante vient de l'IPC produit (réponses de
// audio_workshop_apply_gesture, requêtes audio_output_update_recipe), les avis du DOM
// (.notification-toast__title), le curseur du canevas (hit-test produit) et ses pixels.
// Aucune invocation IPC ni mutation de store par ces helpers.
import { timelineExtent } from '../../src/components/AudioWorkshop/workshopTimeline.js';
import { levelFrame } from '../../src/components/AudioWorkshop/workshopLevels.js';
import { workshop, montagePanel } from './workshop.mjs';
import { until, settledGesture } from './c10-helpers.mjs';

const QUERY_KINDS = new Set(['crossfadeMax', 'copyBlock']);
const fail = (name, detail) => { throw new Error(`${name} : ${detail}`); };

/**
 * Suivi passif de la recette : chaque mutation acceptée (réponse apply_gesture) et chaque recette envoyée au
 * lecteur (update_recipe, aussi après Ctrl+Z / Ctrl+Y) devient `current()`. `mutations()` compte les réponses de
 * mutation (hors requêtes crossfadeMax / copyBlock) : une étape d'historique par geste se lit avec Ctrl+Z.
 */
export function trackRecipe(page) {
  const seen = [];
  let mutations = 0;
  const onResponse = async response => {
    if (!response.url().endsWith('/audio_workshop_apply_gesture')) return;
    let kind = null;
    try { kind = response.request().postDataJSON()?.gesture?.kind ?? null; } catch { /* corps illisible */ }
    if (QUERY_KINDS.has(kind)) return;
    let body = null;
    try { body = await response.json(); } catch { return; }
    if (!body?.recipe) return;
    mutations += 1;
    seen.push({ via: 'gesture', kind, recipe: body.recipe, at: Date.now() });
  };
  const onRequest = request => {
    if (!request.url().endsWith('/audio_output_update_recipe') && !request.url().endsWith('/audio_output_open_recipe')) return;
    let body = null;
    try { body = request.postDataJSON(); } catch { return; }
    if (body?.recipe) seen.push({ via: 'player', recipe: body.recipe, at: Date.now() });
  };
  page.on('response', onResponse);
  page.on('request', onRequest);
  return {
    current: () => seen.at(-1)?.recipe ?? null,
    mark: () => seen.length,
    since: mark => seen.slice(mark),
    mutations: () => mutations,
    async waitFor(label, predicate, timeout = 30_000) {
      return until(page, `recette : ${label}`, async () => {
        const recipe = seen.at(-1)?.recipe;
        return recipe && predicate(recipe) ? recipe : false;
      }, timeout);
    },
    stop() { page.off('response', onResponse); page.off('request', onRequest); },
  };
}

/** Blocs d'une recette, triés, avec leurs grandeurs en secondes. */
export function blocksOf(recipe, trackIndex = null) {
  const rate = recipe.timelineRate;
  const tracks = trackIndex === null ? recipe.tracks.map((track, index) => ({ track, index })) : [{ track: recipe.tracks[trackIndex], index: trackIndex }];
  return tracks.flatMap(({ track, index }) => (track?.blocks ?? []).map(block => ({
    ...block, lane: index, trackId: track.id,
    source: recipe.sources.find(source => source.id === block.sourceId),
    start: block.at / rate, end: (block.at + block.out - block.in) / rate,
  }))).sort((a, b) => a.lane - b.lane || a.at - b.at);
}

/** Source d'un bloc par son nom de fichier sans extension (« A », « B »…). */
export const sourceName = block => block.source?.path?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? null;

/** Relevé des titres d'avis : chaque texte nouveau d'un titre (nouvelle carte, carte réécrite ou recomptée) est noté. */
export async function installNoticeLog(page) {
  await page.evaluate(() => {
    if (window.__b5Notices) return;
    const log = [];
    const last = new WeakMap();
    window.__b5Notices = log;
    setInterval(() => {
      for (const element of document.querySelectorAll('.notification-toast__title')) {
        const text = (element.textContent ?? '').trim();
        // Même texte réaffiché sur la même carte : NotificationToast renumérote data-notice-run à chaque compte.
        const run = element.closest('[data-notice-run]')?.getAttribute('data-notice-run') ?? '';
        const key = `${run}|${text}`;
        if (last.get(element) !== key) { last.set(element, key); log.push(text); }
      }
    }, 50);
  });
}
export const noticeMark = page => page.evaluate(() => window.__b5Notices.length);
export const noticesSince = (page, mark) => page.evaluate(start => window.__b5Notices.slice(start), mark);
export async function waitNotice(page, mark, text, timeout = 15_000) {
  return until(page, `avis « ${text} »`, async () => (await noticesSince(page, mark)).includes(text), timeout);
}

/** Géométrie du canevas du montage : px écran d'une seconde, haut et cadre d'onde d'une piste. */
export async function geometry(page, recipe) {
  const panel = montagePanel(page);
  const wave = panel.locator('.aw-tl-wave');
  const box = await wave.boundingBox();
  if (!box) fail('géométrie', 'canevas invisible');
  const { scrollWidth, scrollLeft } = await wave.evaluate(el => ({ scrollWidth: el.scrollWidth, scrollLeft: el.scrollLeft }));
  const rows = await panel.locator('.tl-gut .th').evaluateAll(els => els.map(el => ({
    top: parseFloat(el.style.top), height: parseFloat(el.style.height), compact: !el.querySelector('.th-rz'),
  })));
  const pps = scrollWidth / timelineExtent(recipe.length / recipe.timelineRate);
  const xAt = sec => box.x + sec * pps - scrollLeft;
  const lane = index => {
    const row = rows[index];
    if (!row) fail('géométrie', `piste ${index} absente`);
    const top = box.y + row.top;
    return { top, height: row.height, compact: row.compact, frame: levelFrame({ top, laneHeight: row.height, compact: row.compact }) };
  };
  return { box, pps, scrollLeft, rows, xAt, lane, wave };
}

export async function cursorAt(page, x, y) {
  const wave = montagePanel(page).locator('.aw-tl-wave');
  await page.mouse.move(x, y);
  return wave.evaluate(el => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.style.cursor || '')))));
}

/** Ordonnées de la hauteur d'onde d'une piste (bandeau exclu), du milieu vers les bords. */
export function waveYs(lane) {
  const { waveTop, span } = lane.frame;
  const middle = waveTop + span / 2;
  const ys = [middle];
  for (let d = 3; d < span / 2; d += 3) ys.push(middle + d, middle - d);
  return ys;
}

/** Premier point (x, y) de la piste où le curseur produit vaut `wanted` ; x parcourt `xs`. */
export async function findCursor(page, { xs, ys, wanted, label }) {
  for (const x of xs) for (const y of ys) {
    if (await cursorAt(page, x, y) === wanted) return { x, y };
  }
  fail(label, `aucun point au curseur ${wanted}`);
}

/** Clic droit au point donné ; rend les entrées du menu ouvert `{ head, items: [{ label, disabled, sub, key }] }`. */
export async function contextMenuAt(page, x, y) {
  await page.mouse.click(x, y, { button: 'right' });
  const menu = workshop(page).locator('.aw-menu[role="menu"]');
  await menu.waitFor({ timeout: 10_000 });
  return menu.evaluate(el => ({
    heads: [...el.querySelectorAll('.hd')].map(node => node.textContent.trim()),
    items: [...el.querySelectorAll('[role="menuitem"]')].map(node => ({
      label: node.querySelector('.tt')?.firstChild?.textContent?.trim() ?? '',
      sub: node.querySelector('.sb')?.textContent?.trim() ?? null,
      key: node.querySelector('.k')?.textContent?.trim() ?? null,
      disabled: node.getAttribute('aria-disabled') === 'true',
    })),
  }));
}

export async function pickMenu(page, label) {
  const item = workshop(page).locator('.aw-menu [role="menuitem"]').filter({ has: page.locator('.tt', { hasText: label }) }).first();
  await settledGesture(page, () => item.click());
}

export async function closeMenu(page) {
  const menu = workshop(page).locator('.aw-menu[role="menu"]');
  if (await menu.count()) {
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached', timeout: 5000 });
  }
}

/** Glisser souris de (x0, y) à (x1, y1) en plusieurs pas ; Maj tenue si `shift`, Échap avant le relâché si `escape`. */
export async function drag(page, { x0, y0, x1, y1 = y0, steps = 12, shift = false, escape = false }) {
  await settledGesture(page, async () => {
    await page.mouse.move(x0, y0);
    await page.mouse.down();
    try {
      if (shift) await page.keyboard.down('Shift');
      for (let i = 1; i <= steps; i++) await page.mouse.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
      if (escape) await page.keyboard.press('Escape');
    } finally {
      await page.mouse.up();
      if (shift) await page.keyboard.up('Shift');
    }
  });
}

/** Ctrl+Z / Ctrl+Y dans le montage : avis attendu et recette relue (lecteur). */
export async function historyKey(page, tracker, key, { notice, expect, label }) {
  const mark = await noticeMark(page);
  await settledGesture(page, () => page.keyboard.press(key));
  const texts = await until(page, `${label} : avis`, async () => {
    const all = await noticesSince(page, mark);
    return all.length ? all : false;
  }, 10_000);
  const recipe = await tracker.waitFor(`${label} : recette`, expect, 10_000).catch(() => null);
  return { texts, noticeOk: texts.includes(notice), recipe, recipeOk: Boolean(recipe) };
}

/** Épaisseur (px CSS) de l'onde dessinée dans la colonne x, entre y0 et y1 : pixels du canevas différents du fond. */
export async function waveThickness(page, { x, y0, y1 }) {
  const canvas = montagePanel(page).locator('.aw-tl-wave canvas.aw-wave-canvas:not(.aw-wave-overlay)');
  return canvas.evaluate((el, { x, y0, y1 }) => {
    const rect = el.getBoundingClientRect();
    const sx = el.width / rect.width;
    const sy = el.height / rect.height;
    const column = Math.round((x - rect.left) * sx);
    const top = Math.round((y0 - rect.top) * sy);
    const bottom = Math.round((y1 - rect.top) * sy);
    const data = el.getContext('2d').getImageData(column, top, 1, bottom - top).data;
    const pixel = i => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
    const ref = pixel(0);
    let count = 0;
    for (let i = 0; i < bottom - top; i++) {
      const p = pixel(i);
      if (Math.abs(p[0] - ref[0]) + Math.abs(p[1] - ref[1]) + Math.abs(p[2] - ref[2]) > 60) count++;
    }
    return count / sy;
  }, { x, y0, y1 });
}
