// Gestes de la médiathèque (onglet Médias). Prérequis commun : médiathèque ouverte (openMediaExplorer, c2-helpers) et,
// en vue liste, colonnes Nom et Usage visibles. Textes relus dans src/locales/fr/{media,workshop,common}.json (U+2019).
//
// mediaTile(page, name) : tuile `.media-explorer [data-media-id]` dont `.media-item-name` vaut exactement `name`
//   (MediaTile.jsx:260-263,310,330). Fragile : homonymes → erreur stricte de Playwright au premier geste.
// hasRecipeMark(page, name) : fin = tuile présente (30 s) puis marque `.media-recipe-badge` lue (MediaTile.jsx:285-287).
//   Fragile : la marque suit la table des recettes ; lire après le geste qui l'écrit (geste réglé).
// setFilter(page, label, on) : fin = état pressé lu égal à `on` (classe `is-active`, aucun aria-pressed :
//   MediaExplorerImpl.jsx:626-636). Rend false sans cliquer si la pastille est absente (compte nul, l. 626).
//   Fragile : le compte suit le catalogue ; « Tout » n'a pas d'état propre (actif quand aucun filtre).
// visibleTileNames(page) : instantané des noms visibles, aucune attente.
// openDeleteDialog(page, name, key) selects one tile and waits for the removal dialog.
// Send Delete or Backspace to the tile itself so text fields keep their editing shortcuts.
// answerDeleteDialog(page, { disk, confirm }) : choisit l'option (« Retirer de l’onglet Médias » / « Supprimer
//   définitivement du disque ») puis « Annuler » ou l'action (« Retirer » / « Supprimer définitivement ») ; média
//   retenu par le projet : seul « Fermer » existe, `blocked: true` (MediaDeleteDialog.jsx:30-90).
//   Fin : geste réglé, dialogue fermé. Rend { title, texts, blocked } lus après le choix de l'option (le titre suit
//   l'option). Échec nommé DELETE_DISK_UNAVAILABLE si `disk` est demandé hors dossiers gérés (l. 74-84).
//   Source de montage : `diskBlocked: true`, motif lu avant toute confirmation ; `disk: true, confirm: false`
//   permet de lire ce refus puis d'annuler. Une demande de confirmation disque échoue explicitement.
// removalNotice(page) : texte (titre + détail) de la carte « Retrait incomplet » (MediaExplorerImpl.jsx:500-519,
//   821-823) ou null. Lecture instantanée, à faire après answerDeleteDialog (geste réglé = IPC du retrait finies) ;
//   la carte d'avertissement ne se ferme pas seule et est effacée au début de la confirmation suivante (l. 482).
// associateTo(page, name, { story, field }) : cellule d'usage de la tuile (texte « Associer… » si le son ne sert nulle
//   part, sinon son premier usage : usageLabel.js:3-14 ; MediaTile.jsx:253-256) → AssociatePopover
//   (common/AssociatePopover.jsx) en mode « Utilisation » → bouton « Associer à… » (workshop:usage.assoc) → mode
//   « Associer « X » à… » → ligne `button.it` dont `.tt` vaut « {story} — {field} » + sous-ligne (associateRowPattern).
//   `field` : libellé visible (« Récit », « Audio de sélection », « audio », « Audio de l’Écran »…).
//   Fin : geste réglé, fenêtre fermée, carte « Média associé à … » (media:explorer.usage.assigned/replaced) ;
//   échecs nommés ASSOCIATE_TARGET_DISABLED (ligne aria-disabled), ASSOCIATE_FAILED (carte
//   media:explorer.usage.failed). Fragile : une carte de succès précédente encore visible peut répondre trop tôt
//   (aucun numéro de carte dans le DOM) — l'oracle projet doit confirmer l'affectation.
import { until, settledGesture } from './c10-helpers.mjs';

const escapeChar = char => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literal = text => [...text].map(char => char === "'" || char === '’' ? "['’]" : escapeChar(char)).join('');

/** Nom littéral ancré, avec les deux apostrophes équivalentes comme editorCard (c2-helpers.mjs:159-166). */
export function mediaNamePattern(name) {
  return new RegExp(`^${literal(name)}$`);
}

/** Le bouton de filtre contient le libellé, puis son compteur dans un span (MediaExplorerImpl.jsx:633-634). */
export function mediaFilterPattern(label) {
  return new RegExp(`^${literal(label)}\\s*\\d+$`);
}

/** Texte de `.tt` d'une ligne d'AssociatePopover : workshop:assoc.row puis la sous-ligne (workshop:assoc.sub.*). */
export function associateRowPattern(story, field) {
  const sub = '(?:champ vide|remplace « .+ »|déjà associé|champ remplacé par l’atelier)';
  return new RegExp(`^${literal(story)} — ${literal(field)}${sub}$`);
}

/** Titres possibles de MediaDeleteDialog (media:delete.library.title, permanent.title, used.single, used.count). */
export const DELETE_DIALOG_TITLE = /^(?:Retirer de l’onglet Médias|Supprimer définitivement|Média encore utilisé|\d+ médias? encore utilisés?)$/;

const library = page => page.locator('.media-explorer');
const tiles = page => library(page).locator('[data-media-id]');
const deleteDialog = page => page.locator('[data-modal-surface] .gen-modal')
  .filter({ has: page.locator('.gen-title', { hasText: DELETE_DIALOG_TITLE }) });
const toast = (page, pattern) => page.locator('.notification-toast')
  .filter({ has: page.locator('.notification-toast__title', { hasText: pattern }) });
const named = (name, detail) => Object.assign(new Error(detail), { name });

export function mediaTile(page, name) {
  return tiles(page).filter({ has: page.locator('.media-item-name', { hasText: mediaNamePattern(name) }) });
}

export async function hasRecipeMark(page, name) {
  const tile = mediaTile(page, name);
  await tile.waitFor({ timeout: 30_000 });
  return tile.locator('.media-recipe-badge').isVisible();
}

export async function setFilter(page, label, on) {
  const filter = library(page).locator('button.media-filter').filter({ hasText: mediaFilterPattern(label) });
  if (!await filter.count()) return false;
  const pressed = () => filter.evaluate(el => el.classList.contains('is-active'));
  if (await pressed() !== on) await filter.click();
  await until(page, `setFilter : ${label} = ${on}`, async () => await pressed() === on);
  return true;
}

export async function visibleTileNames(page) {
  return tiles(page).locator('.media-item-name:visible').allTextContents();
}

export async function openDeleteDialog(page, name, key = 'Delete') {
  const tile = mediaTile(page, name);
  await tile.locator('.media-item-name').click();
  await until(page, `openDeleteDialog : ${name} sélectionné`, async () => await tile.getAttribute('aria-selected') === 'true');
  await tile.press(key);
  await deleteDialog(page).waitFor({ timeout: 30_000 });
}

export async function answerDeleteDialog(page, { disk, confirm }) {
  const dialog = deleteDialog(page);
  await dialog.waitFor({ timeout: 30_000 });
  await until(page, 'answerDeleteDialog : vérification du dossier', async () => await dialog.getAttribute('aria-busy') !== 'true');
  const blocked = await dialog.getByRole('button', { name: 'Fermer', exact: true }).isVisible();
  const diskBlocked = await dialog.locator('[data-recipe-delete-blocked]').isVisible();
  if (disk && diskBlocked && confirm) throw named('DELETE_DISK_PROTECTED', await dialog.innerText());
  if (!blocked && !(disk && diskBlocked)) {
    const label = disk ? 'Supprimer définitivement du disque' : 'Retirer de l’onglet Médias';
    const option = dialog.locator('.media-delete-option').filter({ has: page.locator('strong', { hasText: mediaNamePattern(label) }) });
    if (!await option.count()) throw named('DELETE_DISK_UNAVAILABLE', `answerDeleteDialog : ${await dialog.innerText()}`);
    await option.click();
    await until(page, 'answerDeleteDialog : option sélectionnée', () => option.locator('input').isChecked());
  }
  const result = {
    title: await dialog.locator('.gen-title').innerText(), texts: await dialog.innerText(), blocked, diskBlocked,
    diskOffered: await dialog.locator('.media-delete-option').filter({ hasText: 'Supprimer définitivement du disque' }).count() > 0,
  };
  const action = blocked ? 'Fermer' : !confirm ? 'Annuler' : disk ? 'Supprimer définitivement' : 'Retirer';
  await settledGesture(page, () => dialog.getByRole('button', { name: action, exact: true }).click());
  await dialog.waitFor({ state: 'hidden', timeout: 60_000 });
  return result;
}

export async function removalNotice(page) {
  const card = toast(page, /^Retrait incomplet$/).first();
  return await card.isVisible() ? card.locator('.notification-toast__text').innerText() : null;
}

export async function associateTo(page, name, { story, field }) {
  await mediaTile(page, name).locator('.media-usage-cell').click();
  const popover = page.locator('.media-associate-popover');
  await popover.waitFor({ timeout: 30_000 });
  const next = popover.getByRole('button', { name: 'Associer à…', exact: true });
  if (await next.isVisible()) await next.click();
  await popover.locator('input').waitFor({ timeout: 30_000 });
  const row = popover.locator('button.it').filter({ has: page.locator('.tt', { hasText: associateRowPattern(story, field) }) });
  await row.waitFor({ timeout: 30_000 });
  if (await row.getAttribute('aria-disabled') === 'true') throw named('ASSOCIATE_TARGET_DISABLED', await row.innerText());
  await settledGesture(page, () => row.click());
  await popover.waitFor({ state: 'hidden', timeout: 30_000 });
  const done = toast(page, /^Média associé à /).first();
  const failed = toast(page, /^Association impossible : aucun champ n’a été modifié\.$/).first();
  await until(page, 'associateTo : association annoncée', async () => {
    if (await failed.isVisible()) throw named('ASSOCIATE_FAILED', await failed.innerText());
    return done.isVisible();
  }, 30_000);
}
