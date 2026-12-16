// Texte montré à l'utilisateur pour une erreur de l'atelier : descripteur `{ key }` du catalogue,
// refus de geste (motif -> clé `workshop:refusal.*`), sinon message présenté du code Rust.
import { presentUserMessage, rustMessageEnvelope } from '../../i18n/userMessage.js';
import { mediaRef, presentMedia, translateMedia } from '../../i18n/mediaPresentation.js';
import { WORKSHOP_GESTURE_REFUSED_CODE, workshopRefusal } from './workshopRefusal.js';

export function reopenFallbackMessage(reason, t = translateMedia) {
  const names = reason?.missingNames;
  return names?.length
    ? t('workshop:message.reopenMissing', { count: names.length, names: names.join(', ') })
    : t('workshop:message.reopenFallback');
}

export function presentWorkshopError(error) {
  if (error && typeof error === 'object' && typeof error.key === 'string') {
    return presentMedia(error);
  }
  const envelope = rustMessageEnvelope(error);
  if (envelope?.code === WORKSHOP_GESTURE_REFUSED_CODE) {
    return presentMedia(mediaRef(workshopRefusal(envelope.params?.reason)));
  }
  const message = String(presentUserMessage(error).message ?? '').trim();
  const firstLine = message.split(/\r?\n/).find((line) => line.trim());
  return firstLine ?? translateMedia('workshop:error.unknown');
}

/** Code Rust d'une erreur d'invoke (enveloppe `UserMessage`), ou `null`. */
export function workshopErrorCode(error) {
  const code = rustMessageEnvelope(error)?.code;
  return typeof code === 'string' ? code : null;
}

// Le titre reste court ; le texte complet et la cause native restent consultables.
export function workshopErrorNotice(error, title = presentWorkshopError(error)) {
  const presented = error?.key ? { message: presentMedia(error), technicalDetail: '' } : presentUserMessage(error);
  const detail = [...new Set([presented.message, presented.technicalDetail]
    .filter(value => value && !(typeof title === 'string' && title.includes(value))))].join('\n\n');
  return {
    text: title,
    detail: detail === title ? '' : detail,
    severity: workshopErrorCode(error) === WORKSHOP_GESTURE_REFUSED_CODE ? 'warning' : 'error',
  };
}
