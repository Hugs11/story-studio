import { statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { answerNext } from './dialogs.mjs';
import { keepSessionMediaIfPrompted } from './c2-helpers.mjs';

export function checkNoIpcErrors(ctx, events, {
  label = 'aucune ipc.error hors liste blanche', allow = [], step = null,
} = {}) {
  for (const entry of allow) {
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
      throw new TypeError('Chaque exception IPC doit avoir un motif non vide');
    }
  }
  const unexpected = [];
  const allowed = [];
  const journal = { events: events.all(), ipc: events.ipc?.() ?? [] };
  for (const event of journal.events) {
    if (event.kind !== 'ipc.error' || (step !== null && event.step !== step)) continue;
    const match = allow.find(entry => {
      if (entry.match) return entry.match(event, journal);
      if (entry.cmd !== event.cmd) return false;
      if (!entry.text) return true;
      // Une expression globale ne doit pas rendre le verdict dépendant des appels.
      return new RegExp(entry.text.source, entry.text.flags).test(event.text ?? '');
    });
    if (match) allowed.push({ cmd: event.cmd, reason: match.reason });
    else unexpected.push(event);
  }
  const ok = unexpected.length === 0;
  ctx.check(label, ok, { unexpected, allowed });
  return ok;
}

function savedFile(path) {
  try {
    const { mtimeMs, size } = statSync(path);
    return { mtimeMs, size };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function waitSaved(page, mbahPath, { before, failedBefore = false, timeout = 60_000, poll = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let inheritedFailure = failedBefore;
  for (;;) {
    // TitleBar.jsx et useSaveProgress.js : un échec prime sur un fichier écrit.
    const failed = page.locator('.chrome-titlebar-status.is-failed');
    const isFailed = await failed.count();
    if (!isFailed) inheritedFailure = false;
    if (isFailed && !inheritedFailure) {
      // L'indicateur est une icône ; repli sur common:titleBar.save.failed.title (FR).
      throw new Error(`SAVE_FAILED: ${await failed.innerText() || "Échec de l'enregistrement"}`);
    }
    const dialog = page.locator('[role="dialog"], [role="alertdialog"]')
      .filter({ hasText: 'Enregistrement impossible' });
    if (await dialog.count()) throw new Error(`SAVE_FAILED: ${await dialog.innerText()}`);
    const file = savedFile(mbahPath);
    const state = {
      file,
      progress: await page.locator('.save-progress-box').count(),
      saved: await page.locator('.chrome-titlebar-status.is-saved').count(),
      dirty: await page.locator('.chrome-titlebar-status.is-dirty').count(),
    };
    if (file && file.mtimeMs !== before && file.size > 0 && !state.progress && state.saved && !state.dirty) return file;
    if (Date.now() >= deadline) throw new Error(`SAVE_TIMEOUT: ${JSON.stringify(state)}`);
    await delay(Math.min(poll, Math.max(0, deadline - Date.now())));
  }
}

export async function saveAndWait(page, mbahPath, { first, as = false, timeout } = {}) {
  if (typeof first !== 'boolean') throw new TypeError('saveAndWait : first doit être un booléen explicite');
  const before = savedFile(mbahPath)?.mtimeMs ?? null;
  if (first || as) await answerNext(page, 'save', mbahPath);
  const failedBefore = Boolean(await page.locator('.chrome-titlebar-status.is-failed').count());
  await page.keyboard.press(as ? 'Control+Shift+s' : 'Control+s');
  await keepSessionMediaIfPrompted(page);
  return waitSaved(page, mbahPath, { before, failedBefore, timeout });
}
