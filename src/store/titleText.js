// Numéro de piste en tête (« 1. », « 01 - », « 3) ») ; un point suivi d'un chiffre reste dans le nom.
export const LEADING_TRACK_NUMBER = /^\s*\d{1,3}\s*(?:[-–—_:)]|\.(?!\d))\s*/u;

export function titleText(name) {
  const original = String(name ?? '').trim();
  const withoutTrack = LEADING_TRACK_NUMBER.test(original)
    ? original.replace(LEADING_TRACK_NUMBER, '')
    : original.replace(/^0\d{1,2}\s+/u, '');
  return withoutTrack.replace(/[_\s]+/gu, ' ').trim() || original;
}
