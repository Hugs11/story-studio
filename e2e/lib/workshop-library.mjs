// Atelier ouvert depuis la médiathèque (sans champ) : ouverture, « Enregistrer comme nouveau son », « Rouvrir le montage ».
// Textes relus dans src/locales/fr/{workshop,media,common}.json (apostrophes typographiques U+2019).
//
// openFromLibrary(page, name)
//   Fin : waitMontageReady + source non vide + en-tête `.sub` « Ouvert depuis la médiathèque »
//   (AudioWorkshop.jsx:766,779 ; HeadSub l. 84-88).
//   Prérequis : projet ouvert, atelier fermé, son audio présent en médiathèque et visible avec les filtres actifs.
//   Double clic sur le NOM de la tuile : la cellule d'usage arrête le double clic (MediaTile.jsx:253-256), le nom le
//   laisse remonter à la tuile (l. 271) → openTileAt → workshop.openWorkshop (MediaExplorerImpl.jsx:156-161,
//   quickListen.js:9-11, useAudioWorkshopLauncher.js:28-34).
//   Fragile : homonymes (mediaTile est strict) ; openMediaExplorer ne remet pas les filtres ni la recherche.
//
// saveAsNewSound(page, name)
//   Fin : geste réglé (IPC calmes), atelier fermé, notification `.notification-toast--success .notification-toast__title` « Son créé : {{name}} »
//   (useAudioWorkshopLauncher.closeWorkshop). Rend le titre de la carte commune.
//   Prérequis : atelier sans champ (pied `.produce .nmin`, AudioWorkshop.jsx:908-916), montage non vide (bouton actif
//   seulement si `canValidate`, l. 938).
//   Le titre nomme le fichier enregistré, extension normalisée comprise ; les extraits ont leur propre carte.
//
// reopenFromSource(page, { accept })
//   Fin : dialogue « Rouvrir le montage ? » fermé ; si le montage est rouvert, nouvelle annonce
//   « Montage rouvert : la recette de « X » est sur la ligne de temps. » ou texte du montage changé, puis
//   waitMontageReady (AudioWorkshop.jsx:628-646, 965-978). Rend `{ asked }` (dialogue montré ou non).
//   Prérequis : atelier ouvert depuis la médiathèque, montage prêt, source avec recette (bouton présent seulement
//   avec recette, SourcePanel.jsx:114-122) et actif (grisé depuis un champ : reopenLocked).
//   Sans dialogue (montage vide et non modifié, l. 632), le produit rouvre aussitôt, même avec `accept: false`.
//   Échecs nommés : REOPEN_LOCKED (bouton grisé), REOPEN_FALLBACK (carte « Le montage ne peut pas être rouvert… »,
//   avec ou sans les noms des sources manquantes).
//   Fragile : rouvrir deux fois la même recette, annonce identique encore affichée et même texte de montage, ne donne
//   aucun signal DOM distinct (attribut proposé au rapport s2-b).
//
// parseSharedCount / parseCreatedNotice : purs (workshop-library.test.mjs).
import { workshop, sourcePanel, montagePanel } from './workshop.mjs';
import { waitMontageReady } from './workshop-field.mjs';
import { openMediaExplorer } from './c2-helpers.mjs';
import { mediaTile } from './media-library.mjs';
import { until, settledGesture } from './c10-helpers.mjs';

/** « Mettre à jour les {{count}} endroits » (workshop:foot.all) → count ; refuse tout autre texte. */
export function parseSharedCount(text) {
  const match = /^Mettre à jour les (\d+) endroits$/.exec(text);
  if (!match) throw new Error(`Nombre d’endroits absent : ${text}`);
  return Number(match[1]);
}

/** « Son créé : {{name}} » (media:toolResult.workshopCreated.single) → name, extension comprise. */
export function parseCreatedNotice(text) {
  const match = /^Son créé : (.+)$/.exec(text);
  if (!match) throw new Error(`Notification de création absente : ${text}`);
  return match[1];
}

const workshopCard = (page, pattern) => page.locator('.notification-toast__title').filter({ hasText: pattern });
const REOPENED = /^Montage rouvert : la recette de « .+ » est sur la ligne de temps\.$/;
const REOPEN_FALLBACK = /^Le montage ne peut pas être rouvert/;

export async function openFromLibrary(page, name) {
  await openMediaExplorer(page);
  await mediaTile(page, name).locator('.media-item-name').dblclick();
  await waitMontageReady(page);
  await until(page, 'openFromLibrary : source chargée', async () => !(await sourcePanel(page).getAttribute('class') ?? '').split(/\s+/).includes('empty'), 60_000);
  await workshop(page).locator('.sub').filter({ hasText: /^Ouvert depuis la médiathèque$/ }).waitFor({ timeout: 30_000 });
}

export async function saveAsNewSound(page, name) {
  await workshop(page).locator('.produce .nmin').fill(name);
  const save = workshop(page).getByRole('button', { name: 'Enregistrer comme nouveau son', exact: true });
  await until(page, 'saveAsNewSound : Enregistrer comme nouveau son actif', async () => await save.isVisible() && !await save.isDisabled(), 60_000);
  await settledGesture(page, () => save.click());
  await workshop(page).waitFor({ state: 'hidden', timeout: 60_000 });
  const notice = page.locator('.notification-toast--success .notification-toast__title').filter({ hasText: /^Son créé : .+$/ });
  await notice.waitFor({ timeout: 60_000 });
  const text = await notice.innerText();
  parseCreatedNotice(text);
  return text;
}

export async function reopenFromSource(page, { accept }) {
  const button = sourcePanel(page).locator('button[aria-label="Rouvrir le montage"]');
  await button.waitFor({ timeout: 30_000 });
  if (await button.isDisabled()) {
    const error = new Error('reopenFromSource : « Rouvrir le montage » grisé');
    error.name = 'REOPEN_LOCKED';
    throw error;
  }
  const dialog = page.getByRole('dialog', { name: 'Rouvrir le montage ?', exact: true });
  const announcement = workshopCard(page, REOPENED);
  const fallback = workshopCard(page, REOPEN_FALLBACK).first();
  const beforeNotice = await announcement.allTextContents();
  const beforeMontage = await montagePanel(page).innerText();
  const reopened = async () => {
    if (await fallback.isVisible()) {
      const error = new Error(await fallback.innerText());
      error.name = 'REOPEN_FALLBACK';
      throw error;
    }
    const notices = await announcement.allTextContents();
    return (notices.length > 0 && JSON.stringify(notices) !== JSON.stringify(beforeNotice))
      || await montagePanel(page).innerText() !== beforeMontage;
  };
  await button.click();
  await until(page, 'reopenFromSource : confirmation ou réouverture', async () => await dialog.isVisible() || await reopened(), 60_000);
  const asked = await dialog.isVisible();
  if (asked) await settledGesture(page, () => dialog.getByRole('button', { name: accept ? 'Rouvrir' : 'Annuler', exact: true }).click());
  await dialog.waitFor({ state: 'hidden', timeout: 30_000 });
  if (accept || !asked) {
    await until(page, 'reopenFromSource : annonce ou montage changé', reopened, 60_000);
    await waitMontageReady(page);
  }
  return { asked };
}
