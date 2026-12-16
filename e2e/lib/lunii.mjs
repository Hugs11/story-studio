// JS transcription of the fixture layout from Fixture::{new,story,list} in storyteller_device/tests.rs
// (84ad10d678b14299df20e0b9105a393ba3f4db9b). Payloads are structural test
// media, as in those Rust tests; they are not intended for playback.
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { returnHome } from './actions.mjs';

export async function openLuniiCatalogue(page) {
  if (await page.locator('#lunii-status-pill[aria-haspopup="menu"]').count()) {
    await returnHome(page);
    await page.locator('#mode-open-catalogue').click();
  } else {
    await page.locator('#lunii-status-pill').click();
  }
}

// Premier envoi depuis un éditeur : la fiche du pack s'ouvre en mode envoi (« Envoyer sur la Lunii »).
export function firstSendSheet(page) {
  return page.locator('.pack-meta-modal').filter({ has: page.getByRole('button', { name: 'Envoyer sur la Lunii', exact: true }) });
}

export function sheetTitleField(sheet) {
  return sheet.locator('.pack-meta-field-row').filter({ hasText: 'Titre du pack' }).locator('input').first();
}

export async function confirmFirstEditorSend(page, { name = 'Histoire E2E' } = {}) {
  const sheet = firstSendSheet(page);
  await sheet.locator('.pack-meta-audio').waitFor();
  // Le titre de la fiche : vide tant que le projet ne porte qu'un nom par défaut, et alors obligatoire.
  const field = sheetTitleField(sheet);
  if (!(await field.inputValue()).trim()) await field.fill(name);
  const sent = (await field.inputValue()).trim();
  await sheet.getByRole('button', { name: 'Envoyer sur la Lunii', exact: true }).click();
  await sheet.waitFor({ state: 'hidden' });
  // Le nom envoyé sur la Lunii, celui que nomment la carte et le bilan.
  return sent;
}

export const LUNII_STORY_IDS = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
];

/** Prepare one or more devices below the run directory; env is for launchApp.
 * mountDelayMs: optional simulated mount duration in milliseconds (default 0).
 * state: ready | detected | check (.pi truncated, real driver diagnosis).
 */
export function prepareLunii(runDir, devices = [{}], baseEnv = process.env) {
  mkdirSync(runDir, { recursive: true });
  const runRoot = realpathSync(runDir);
  const roots = devices.map(({ name = 'Lunii E2E', stories = 2, state = 'ready', mountDelayMs = 0 }, index) => {
    if (!Number.isSafeInteger(mountDelayMs) || mountDelayMs < 0) throw new Error('Lunii fixture: mountDelayMs must be a non-negative integer');
    if (![1, 2].includes(stories) || !['ready', 'detected', 'check'].includes(state)) {
      throw new Error('Lunii fixture: stories must be 1 or 2; state ready, detected or check');
    }
    const root = join(runRoot, `lunii-${index + 1}`);
    // Exclusive creation prevents reuse of a stale fixture or traversal through
    // a pre-existing link. Device names never participate in filesystem paths.
    mkdirSync(root);
    mkdirSync(join(root, '.content'));
    const md = Buffer.alloc(112);
    md.writeUInt16LE(6);
    md.write('12.34.5', 2);
    md.write(String(42 + index).padStart(14, '0'), 26);
    writeFileSync(join(root, '.md'), md);
    writeFileSync(join(root, '.pi.hidden'), '');
    const ids = LUNII_STORY_IDS.slice(0, stories);
    for (const id of ids) {
      const dir = join(root, '.content', id.replaceAll('-', '').slice(-8).toUpperCase());
      mkdirSync(dir);
      for (const file of ['li', 'ri', 'si']) writeFileSync(join(dir, file), Buffer.alloc(16));
      writeFileSync(join(dir, 'bt'), Buffer.alloc(32));
      const ni = Buffer.alloc(556);
      ni.writeUInt16LE(1);
      for (const [offset, value] of [[4, 512], [8, 44], [12, 1], [16, 1], [20, 0]]) ni.writeUInt32LE(value, offset);
      ni[24] = 1;
      writeFileSync(join(dir, 'ni'), ni);
      for (const kind of ['rf', 'sf']) {
        mkdirSync(join(dir, kind, '000'), { recursive: true });
        writeFileSync(join(dir, kind, '000', '00000000'), 'fake media');
      }
    }
    const playlist = Buffer.concat(ids.map(id => Buffer.from(id.replaceAll('-', ''), 'hex')));
    writeFileSync(join(root, '.pi'), state === 'check' ? playlist.subarray(0, playlist.length - 1) : playlist);
    mkdirSync(join(root, '.storystudio'));
    writeFileSync(join(root, '.storystudio', 'device.json'), JSON.stringify({ version: 1, state: { name } }));
    return { root, detected: state === 'detected', ...(mountDelayMs ? { mountDelayMs } : {}) };
  });
  return { roots: roots.map(v => v.root), env: { ...baseEnv, SS_E2E_LUNII: JSON.stringify(roots) } };
}
