// Contexte commun d'un parcours : dossier d'exécution, captures numérotées,
// étapes et verdict final écrit dans `result.json`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { config } from './config.mjs';
import { collectProvenance } from './provenance.mjs';
import { fileHolders, isLockError } from './file-holders.mjs';

let activeRun = null;

// Capturé par launchApp au lancement, y compris pour ses relances.
export function currentRun() { return activeRun; }

// Tous les parcours du lanceur gardent leurs faits acquis sur exception,
// y compris si le lancement ou le nettoyage de l'app échoue.
export async function runWithReport(name, task, cleanup, { holders = fileHolders } = {}) {
  activeRun = null;
  let result;
  const interrupted = error => {
    if (isLockError(error) && error.holders === undefined) {
      error.holders = holders([error.path, error.dest].filter(Boolean));
    }
    const ctx = activeRun ?? createRun(name);
    ctx.check('parcours interrompu', false, {
      error: String(error?.message ?? error), stack: error?.stack,
      ...(error?.holders == null ? {} : { holders: error.holders }),
    });
  };
  try {
    result = await task();
  } catch (error) {
    interrupted(error);
  } finally {
    const checksBeforeCleanup = activeRun?.steps.length;
    try { await cleanup(); } catch (error) { interrupted(error); }
    // Le nettoyage peut relever les dernières cartes après le finish du parcours.
    if (activeRun && (!result || activeRun.steps.length !== checksBeforeCleanup)) result = activeRun.finish();
  }
  return result;
}

export function createRun(name) {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const stamp = startedAt.replace(/[:.]/g, '-');
  const runDir = join(config.workDir, 'runs', `${name}-${stamp}`);
  mkdirSync(runDir, { recursive: true });
  const { diff, provenance } = collectProvenance();
  writeFileSync(join(runDir, 'code.diff'), diff);
  writeFileSync(join(runDir, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  const steps = [];
  let finishExtra = {};
  let shots = 0;
  activeRun = {
    name,
    runDir,
    provenance: { head: provenance.head, diffSha256: provenance.diffSha256,
      untrackedSha256: createHash('sha256').update(JSON.stringify(provenance.untrackedSha256)).digest('hex') },
    steps,
    dir(...parts) {
      const path = join(runDir, ...parts);
      mkdirSync(path, { recursive: true });
      return path;
    },
    async shot(page, label) {
      shots += 1;
      const file = `${String(shots).padStart(3, '0')}-${label}.png`;
      await page.screenshot({ path: join(runDir, file) });
      return file;
    },
    // Une étape = un fait vérifié. `ok: null` signifie « non exécuté ».
    check(label, ok, detail = {}) {
      const { ok: detailOk, ...facts } = detail;
      steps.push({ label, ...facts, ...(Object.hasOwn(detail, 'ok') ? { detailOk } : {}), ok });
      const mark = ok === true ? 'OK ' : ok === false ? 'KO ' : '-- ';
      console.log(`${mark} ${label}`);
      return ok;
    },
    finish(extra = finishExtra) {
      finishExtra = extra;
      const failed = steps.filter(step => step.ok === false);
      const inconclusive = steps.filter(step => step.ok === null).map(step => step.label);
      const result = { name, runDir, startedAt, durationMs: Date.now() - started, passed: failed.length === 0, failed: failed.map(step => step.label), steps, ...extra, inconclusive };
      writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
      console.log(`\n${result.passed ? 'PARCOURS OK' : `PARCOURS KO (${failed.length})`}${inconclusive.length ? ` (${inconclusive.length} non concluants)` : ''} - ${runDir}`);
      return result;
    },
  };
  return activeRun;
}
