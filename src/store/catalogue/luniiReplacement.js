import { cardTitle } from './entryModel.js';
import { presenceOn } from './luniiSend.js';
import { luniiConfirmation } from './luniiGestures.js';

/** One confirmation for every entry, including drops. Never refresh its signature
 * after the user agreed: a concurrent change must be refused by the engine. */
export function replacementConfirmation(t, { device, title, mirror }) {
  const params = { title: title || t('catalogue:lunii.untitled'), name: device.name || t('catalogue:lunii.name') };
  const dialog = mirror.state === 'absent'
    ? luniiConfirmation(t, t('catalogue:lunii.firstSend.title', params), '', t('catalogue:lunii.firstSend.confirm'), 'primary')
    : luniiConfirmation(t,
      t('catalogue:lunii.replacement.title', params),
      mirror.state === 'unknown' ? t('catalogue:lunii.replacement.unknown') : t('catalogue:lunii.replacement.help'),
      t('catalogue:lunii.replacement.confirm'), 'primary');
  return { ...dialog, variant: 'info' };
}

export async function confirmCatalogueReplacements(entries, device, api, confirm, refused = []) {
  const kept = [];
  for (const entry of entries) {
    const presence = presenceOn(device, entry.card);
    if (!presence) { kept.push(entry); continue; }
    const result = await api.mirror(device.id, { keys: [presence.key] });
    const mirror = result.stories.find(story => story.uuid.toLowerCase() === presence.key.toLowerCase());
    if (!mirror || mirror.state === 'absent' || !mirror.expectedPayload) {
      const reason = !mirror || mirror.state === 'absent' ? { code: 'STORYTELLER_DEVICE_CHANGED', params: {} } : { key: 'catalogue:lunii.replacement.unreadable', params: {} };
      refused.push({ ficheId: entry.card.id, title: cardTitle(entry.card), reason, replacement: presence });
      continue;
    }
    if (await confirm({ device, title: cardTitle(entry.card), mirror }) !== true) continue;
    kept.push({ ...entry, selection: { ...entry.selection, replace: { expectedPayload: mirror.expectedPayload } }, replacement: presence });
  }
  return kept;
}
