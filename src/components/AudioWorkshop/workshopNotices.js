import { createHistoryNoticeController } from '../../store/historyNotice.js';

// Comme Annuler / Rétablir, chaque annonce remplace la précédente dans la même carte.
export function createWorkshopNoticeController({ show, hide }) {
  let current = null;
  const controller = createHistoryNoticeController({
    hide: () => { current = null; hide(); },
    show: ({ action, sequence }) => { current = { ...action, sequence }; show(current); },
  });
  return {
    announce(text, severity = 'info', autoCloseMs) {
      if (text) controller.announce({ direction: 'workshop', action: { text, severity, ...(autoCloseMs === undefined ? {} : { autoCloseMs }) } });
    },
    close: controller.close,
    /** Numéro de la carte au début d'un geste (0 sans carte). */
    mark: () => current?.sequence ?? 0,
    /**
     * Geste réussi : l'avertissement d'un geste précédent se ferme (règle « jusqu'au geste suivant »). Un refus émis
     * pendant ce geste (numéro changé), une création ou une information gardent leur carte et leur durée.
     */
    settle(mark) {
      if (current?.severity === 'warning' && current.sequence === mark) controller.close();
    },
  };
}

/**
 * Erreur de l'atelier à montrer : elle reste jusqu'à sa fermeture (croix) ou jusqu'au geste suivant qui l'efface ;
 * celle que l'utilisateur a fermée (`dismissed`) ne revient pas tant qu'elle est la même.
 */
export function workshopAlert(alertText, dismissed) {
  return alertText && alertText !== dismissed ? alertText : '';
}
