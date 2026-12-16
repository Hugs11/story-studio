// Contenu des menus de l'atelier : des données, sans DOM. `t` traduit, `keys` donne le libellé du
// raccourci de chaque commande (`getShortcutLabelMap`). L'action est exécutée par l'atelier.
import { FADE_MENU_SECONDS as FADE_DURATIONS } from './workshopLevels.js';

/**
 * Clic droit sur un bloc : les raccourcis à droite ; « Coller » grisé tant que rien n'est copié. Les fondus sont des
 * objets attachés : leur durée et leur retrait passent par leur propre menu, l'enchaîné par celui de la
 * jonction ; ici, « Fondu d'entrée / de sortie » ne fait que poser 1 s là où il n'y en a pas (`fadeIn`/`fadeOut` :
 * état de `fadeAddState`), grisé avec la raison sinon.
 */
export function blockMenu({ t, keys, hasClip, fadeIn = 'ok', fadeOut = 'ok' }) {
  const fadeItem = (action, label, state) => ({
    action, label, disabled: state !== 'ok',
    sub: state === 'present' ? t('workshop:menu.fade.present') : state === 'crossfade' ? t('workshop:refusal.fadeOnCrossfade') : undefined,
  });
  return [
    { action: 'split', label: t('workshop:menu.split'), key: keys.audioSplit },
    { action: 'copy', label: t('workshop:menu.copy'), key: keys.audioCopyBlock },
    { action: 'paste', label: t('workshop:menu.paste'), key: keys.audioPasteBlock, disabled: !hasClip },
    { action: 'delete', label: t('workshop:menu.delete'), key: keys.audioDeleteBlock, sub: t('workshop:menu.delete.sub') },
    { sep: true },
    fadeItem('fadeIn', t('workshop:bar.fadeIn'), fadeIn),
    fadeItem('fadeOut', t('workshop:bar.fadeOut'), fadeOut),
  ];
}

/** « 0,5 s », « 1 s », « 2 s » au séparateur décimal de la langue. */
const secondsLabel = (t, seconds, decimal) => t('workshop:menu.fade.seconds', { value: String(seconds).replace('.', decimal) });

/**
 * Clic droit sur un fondu (zone dessinée) : en-tête « Durée du fondu … », 0,5 / 1 / 2 s (la durée posée cochée), puis
 * « Retirer le fondu » avec Suppr. `frames` : durée posée ; `rate` : trames par seconde.
 */
export function fadeMenu({ t, keys, kind, frames, rate, decimal = ',' }) {
  const head = kind === 'cross' ? t('workshop:menu.fade.duration.cross') : kind === 'in' ? t('workshop:menu.fade.duration.in') : t('workshop:menu.fade.duration.out');
  return [
    { head },
    ...FADE_DURATIONS.map((seconds) => ({
      action: 'fadeDuration', seconds, label: secondsLabel(t, seconds, decimal),
      key: Math.round(seconds * rate) === frames ? '✓' : undefined,
    })),
    { sep: true },
    { action: 'fadeRemove', label: t('workshop:menu.fade.remove'), key: keys.audioDeleteBlock },
  ];
}

/**
 * Clic droit sur une jonction (deux blocs qui se touchent, sans fondu enchaîné) : « Fondu enchaîné » 0,5 / 1 / 2 s.
 * `cap` : durée maximale donnée par le moteur (trames) ; 0 = pas de marge dans les sons, tout est grisé avec le refus
 * du bouton ✕ ; `null` = inconnue (le moteur tranchera au clic).
 */
export function junctionMenu({ t, cap = null, decimal = ',' }) {
  const blocked = cap !== null && cap <= 0;
  return [
    { head: t('workshop:bar.crossfade') },
    ...FADE_DURATIONS.map((seconds, index) => ({
      action: 'junctionCrossfade', seconds, label: secondsLabel(t, seconds, decimal), disabled: blocked,
      sub: blocked && index === 0 ? t('workshop:refusal.noCrossfadeMargin') : undefined,
    })),
  ];
}

/**
 * Clé React d'une entrée de menu, unique dans le menu : les durées d'un fondu ou d'une jonction partagent leur action
 * (`fadeDuration`, `junctionCrossfade`) et se distinguent par `seconds` ; séparateurs et en-têtes par leur rang.
 */
export function menuItemKey(item, index) {
  if (item.sep) return `sep-${index}`;
  if (item.head) return `head-${index}`;
  return item.seconds === undefined ? item.action : `${item.action}-${item.seconds}`;
}

/** Clic droit dans un vide de piste. */
export function gapMenu({ t, keys }) {
  return [{ action: 'closeGap', label: t('workshop:menu.closeGap'), key: keys.audioDeleteBlock }];
}

/** Clic droit sur la règle : retirer le repère touché (`nearMarker`, trames), sinon en poser un. */
export function rulerMenu({ t, nearMarker }) {
  return nearMarker !== null && nearMarker !== undefined
    ? [{ action: 'markerRemove', label: t('workshop:menu.markerRemove') }]
    : [{ action: 'markerAdd', label: t('workshop:menu.markerAdd') }];
}

/** Menu « Poser ▾ » : la piste cible en en-tête, puis E (fin de piste), W (insérer), D (écraser). */
export function poseMenu({ t, keys, trackName }) {
  return [
    { head: t('workshop:menu.pose.head', { track: trackName }) },
    { action: 'E', label: t('workshop:menu.pose.E'), key: keys.audioPlaceEnd },
    { action: 'W', label: t('workshop:menu.pose.W'), key: keys.audioPlaceInsert },
    { action: 'D', label: t('workshop:menu.pose.D'), key: keys.audioPlaceOverwrite },
  ];
}

/**
 * « Rouvrir le montage » : visible quand le son a une recette ; grisé depuis un
 * champ, avec le chemin dans l'infobulle (son employé : où ; sinon : depuis la médiathèque). Actif depuis la médiathèque.
 * @returns {{ visible: boolean, disabled: boolean, tip: string }}
 */
export function reopenState({ t, hasRecipe, fromField, usageLabel = '' }) {
  if (!hasRecipe) return { visible: false, disabled: true, tip: '' };
  if (!fromField) return { visible: true, disabled: false, tip: t('workshop:source.reopen.detail') };
  return {
    visible: true,
    disabled: true,
    tip: usageLabel ? t('workshop:source.reopen.lockedUsed', { usage: usageLabel }) : t('workshop:source.reopen.locked'),
  };
}

/** Clic droit sur une ligne du panneau Médias : ouvrir dans la source, rouvrir le montage (si recette), Associer à…. */
export function mediaRowMenu({ t, reopen, onOpen, onReopen, onAssociate = null }) {
  const items = [{ action: 'openSource', label: t('workshop:media.menu.open'), run: onOpen }];
  if (reopen.visible) {
    items.push({ action: 'reopen', label: t('workshop:source.reopen'), disabled: reopen.disabled, sub: reopen.disabled ? reopen.tip : undefined, run: onReopen });
  }
  if (onAssociate) items.push({ sep: true }, { action: 'associate', label: t('workshop:media.menu.assoc'), run: onAssociate });
  return items;
}

/**
 * Position d'une fenêtre flottante du panneau Médias, bornée au corps de l'atelier (ni en-tête ni pied) : elle reste
 * dans `frame` avec les marges de la maquette (8 px à droite, 6 px ailleurs), le bord haut/gauche l'emportant.
 */
export function clampToFrame({ x, y, width, height, frame }) {
  let left = x;
  let top = y;
  if (left + width > frame.right - 8) left = frame.right - 8 - width;
  if (top + height > frame.bottom - 6) top = frame.bottom - 6 - height;
  return { left: Math.max(frame.left + 6, left), top: Math.max(frame.top + 6, top) };
}

/**
 * Pied de l'atelier ouvert depuis un champ. Deux boutons (« Seulement ici » / « Mettre à jour les N endroits », la
 * liste des endroits dans l'infobulle) dès que le son sert à au moins deux endroits connus, dans les deux éditeurs ;
 * sinon le pied simple (Valider), car il n'y a aucun autre endroit à mettre à jour : « les 0 endroits » n'existe pas.
 * @returns {{ shared: boolean, allLabel: string, allTip: string }}
 */
export function sharedFoot({ t, shared, places = [] }) {
  if (!shared || places.length < 2) return { shared: false, allLabel: '', allTip: '' };
  const list = places.map((place) => `• ${place.label}`).join(String.fromCharCode(10));
  return {
    shared: true,
    allLabel: t('workshop:foot.all', { count: places.length }),
    allTip: t('workshop:foot.all.tip', { count: places.length, places: list }),
  };
}

/** Annonce de « Associer à… » : le champ visé (récit, audio de sélection, audio d'un Écran), remplacement compris. */
export function associateNotice(t, target, name) {
  const story = target.storyName || t('media:story.unnamed');
  const replaces = !!target.current;
  if (target.field === 'recit') {
    return replaces ? t('workshop:assoc.done.recit.replace', { name, story }) : t('workshop:assoc.done.recit', { name, story });
  }
  if (target.field === 'stage') {
    return replaces ? t('workshop:assoc.done.stage.replace', { name, story }) : t('workshop:assoc.done.stage', { name, story });
  }
  return replaces ? t('workshop:assoc.done.selection.replace', { name, story }) : t('workshop:assoc.done.selection', { name, story });
}
