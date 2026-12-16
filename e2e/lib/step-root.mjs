import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { config } from './config.mjs';
import { launchApp } from './launch.mjs';
import { filesUnder } from './c10-helpers.mjs';
import { describeScreen } from './c6-helpers.mjs';
import { checkNoIpcErrors } from './strict-oracles.mjs';
import { checkNotices } from './notice-oracle.mjs';
import { withFileHolders } from './file-holders.mjs';
import { withFreshSnapshot } from './snapshot.mjs';
import { runSteps } from './steps.mjs';

// Les dossiers sont requis par défaut ; { name, optional: true } permet une
// sortie absente. Les rappels conservent les artefacts propres au parcours.
// afterRestore et open reçoivent { name, previous } (noms sans préfixe de variante) :
// un geste disque app arrêtée se branche sur l'étape courante, pas sur la précédente.
export function createStepRoot(ctx, {
  name, variant = '', root, folders, launchTimeoutMs = 90_000, allow = [], open,
  afterRestore = () => {}, afterSnapshot = () => {}, launch = launchApp,
}) {
  root = resolve(root);
  const prefix = variant ? `${variant}:` : '';
  const filePrefix = variant ? `${variant}-` : '';
  const copied = folders.map(folder => typeof folder === 'string' ? { name: folder } : folder);
  const workspaceDir = join(root, 'workspace');
  const sessions = [];
  let app = null;
  let timedOut = false;
  // Relevés des cartes success/info de l'étape en cours, une entrée par session arrêtée.
  let noticeReadings = [];
  const check = (label, ok, detail = {}) => ctx.check(`${prefix}${label}`, Boolean(ok), detail);
  function inside(parent, path) {
    const rel = relative(resolve(parent), resolve(path));
    assert(rel && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel), `suppression hors racine interdite : ${path}`);
  }
  function guard(path) {
    inside(config.workDir, root);
    inside(root, path);
    // Refuser aussi les jonctions : le parcours n'en crée jamais.
    for (let cursor = resolve(path); cursor !== resolve(config.workDir); cursor = dirname(cursor)) {
      if (existsSync(cursor)) assert(!lstatSync(cursor).isSymbolicLink(), `jonction interdite : ${cursor}`);
    }
    if (existsSync(path) && lstatSync(path).isDirectory()) filesUnder(path);
  }
  function remove(path) {
    guard(path);
    rmSync(path, { recursive: true, force: true });
  }
  function restore(previous, name) {
    for (const { name: folder, optional = false } of copied) {
      const target = join(root, folder);
      const source = previous && join(root, 'instantanes', previous, folder);
      if (previous && !optional) {
        guard(source);
        assert(existsSync(source), `instantané absent : ${source}`);
      }
      remove(target);
      if (previous && (!optional || existsSync(source))) {
        if (optional) guard(source);
        cpSync(source, target, { recursive: true });
      } else if (!optional) mkdirSync(target, { recursive: true });
    }
    afterRestore({ name, previous });
  }
  function snapshot(name, record) {
    assert(!app && !timedOut, 'instantané seulement après arrêt de l’app');
    const destination = join(root, 'instantanes', name);
    remove(destination);
    mkdirSync(destination, { recursive: true });
    for (const { name: folder, optional = false } of copied) {
      const source = join(root, folder);
      if (optional && !existsSync(source)) continue;
      guard(source);
      cpSync(source, join(destination, folder), { recursive: true });
    }
    record(`instantane-${name}`, destination);
    afterSnapshot(name, record);
  }
  async function launchSession({ fresh, label, stepName }) {
    app = await launch({ fresh, workspaceDir, runDir: ctx.dir(variant, label), timeoutMs: launchTimeoutMs,
      step: stepName, onNoticeReading: reading => noticeReadings.push(reading) });
    sessions.push(app.events);
    app.events.setStep(stepName);
    return app;
  }
  function relaunch({ fresh, label }) {
    return launchSession({ fresh, label: `${label}-relance`, stepName: `${prefix}${label}` });
  }
  async function stop(options) {
    if (!app) return;
    const current = app;
    app = null;
    return current.stop(options);
  }
  async function diagnostic(name) {
    if (!app) return;
    const current = app;
    try { await current.page.screenshot({ path: join(ctx.runDir, `${filePrefix}${name}-echec.png`), timeout: 5000 }); }
    catch (error) { check(`${name} : capture`, false, { error: String(error) }); }
    const screen = await describeScreen(current.page);
    withFileHolders(() => writeFileSync(join(ctx.runDir, `${filePrefix}${name}-screen.json`), JSON.stringify(screen, null, 2)));
    check(`${name} : écran au défaut`, true, { screen });
  }
  const journal = {
    all: () => sessions.flatMap(events => events.all()),
    ipc: () => sessions.flatMap(events => events.ipc()),
  };
  function step(name, previous, work, timeoutMs = 180_000) {
    const stepName = `${prefix}${name}`;
    const need = previous && `${prefix}${previous}`;
    return { name: stepName, needs: need ? [need] : [], timeoutMs,
      run: ({ record }) => withFileHolders(() => withFreshSnapshot(join(root, 'instantanes', name), remove, async () => {
        noticeReadings = [];
        try {
          restore(previous, name);
          await launchSession({ fresh: true, label: name, stepName });
          assert(!timedOut, 'étape expirée pendant le lancement');
          if (previous) await open({ page: app.page, name, previous });
          await work(app.page, record, { name, stepName });
          await ctx.shot(app.page, `${filePrefix}${name}`);
        } catch (error) {
          if (!timedOut) await diagnostic(name);
          // runSteps conserve le message ; garder aussi les détenteurs de fichiers.
          if (error.holders) check(`${name} : détenteurs`, false, { holders: error.holders });
          throw error;
        } finally {
          await stop();
          checkNoIpcErrors(ctx, journal, { step: stepName, label: `${prefix}${name} : aucune ipc.error hors liste blanche`, allow });
          checkNotices(ctx, noticeReadings, { label: `${prefix}${name} : cartes success/info fermées seules (8 s réelles)` });
        }
        if (!timedOut) snapshot(name, record);
      })).catch(error => {
        if (error.holders) check(`${name} : détenteurs de fichiers`, false, { holders: error.holders });
        throw error;
      }),
    };
  }

  async function run(steps, args = []) {
    let report;
    const summary = await withFileHolders(() => runSteps({ ...ctx, name, finish(extra) {
      checkNoIpcErrors(ctx, journal, { label: `${prefix}course : aucune ipc.error hors liste blanche`, allow });
      report = extra;
    } }, steps, {
      args, variant,
      onTimeout: async ({ step }) => {
        timedOut = true;
        try { await diagnostic(step.name.split(':').at(-1)); } finally { await stop(); }
      },
    }));
    return { ...summary, stepRuns: report.stepRuns };
  }
  return { root, guard, remove, check, step, relaunch, app: () => app, stop, run };
}
