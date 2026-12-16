import { openPackMetadata } from './actions.mjs';
import { settledGesture } from './c10-helpers.mjs';

// Même geste que c7-son::options ; c7 reste volontairement indépendant.
export async function setPackAudioOptions(page, { harmonize, silence }) {
  await openPackMetadata(page);
  const metadata = page.locator('.pack-meta-modal');
  await metadata.waitFor({ state: 'visible' });
  const audio = metadata.locator('.pack-meta-audio');
  const toggle = audio.getByRole('button', { name: 'Harmoniser le volume des audios vers -14 LUFS à la génération.', exact: true });
  if ((await toggle.getAttribute('aria-pressed') === 'true') !== harmonize) await toggle.click();
  const silenceToggle = audio.getByRole('button', { name: 'Activer le traitement des silences de début et de fin', exact: true });
  const enabled = silence !== 'Ne rien faire';
  if ((await silenceToggle.getAttribute('aria-pressed') === 'true') !== enabled) await silenceToggle.click();
  if (enabled) await audio.locator('button.pack-meta-audio-segment').filter({ hasText: new RegExp(`^${silence}$`) }).click();
  await settledGesture(page, () => metadata.getByRole('button', { name: 'Appliquer', exact: true }).click());
  await metadata.waitFor({ state: 'hidden' });
}
