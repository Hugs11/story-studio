// Temps affichés par l'atelier (m:ss,d et m:ss), au séparateur décimal de la langue de l'interface.
import i18n from '../../i18n/index.js';
import { formatClock, formatSpan } from './workshopTimeline.js';

export const decimalMark = () => (String(i18n.language || 'fr').startsWith('en') ? '.' : ',');
export const clock = (seconds) => formatClock(seconds, decimalMark());
export const span = (seconds) => formatSpan(seconds, decimalMark());
