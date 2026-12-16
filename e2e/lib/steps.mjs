// Reprise fondée uniquement sur les fichiers déclarés, jamais sur l'écran de l'app.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { config } from './config.mjs';

export const DEFAULT_STEP_TIMEOUT_MS = 300_000;
export const GENERATION_STEP_TIMEOUT_MS = 720_000;
export const DEFAULT_TIMEOUT_DIAGNOSTIC_MS = 20_000;

export function parseStepArgs(args) {
  const parsed = { redo: [], from: null, fresh: false, rest: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--fresh') parsed.fresh = true;
    else if (arg === '--redo' || arg === '--from') {
      const name = args[++i];
      if (!name || name.startsWith('--')) throw new Error(`${arg} : étape manquante`);
      if (arg === '--redo') parsed.redo.push(name);
      else parsed.from = name;
    } else parsed.rest.push(arg);
  }
  return parsed;
}

export function defineSteps(steps) {
  const seen = new Set();
  for (const step of steps) {
    if (!step.name || seen.has(step.name)) throw new Error(`Étape dupliquée ou sans nom : ${step.name}`);
    for (const need of step.needs ?? []) {
      if (!seen.has(need)) throw new Error(`Étape ${step.name} : besoin antérieur inconnu ${need}`);
    }
    seen.add(step.name);
  }
  return steps;
}

// Citations PowerShell : les arguments simples restent lisibles ; les autres sont littéraux.
function quote(arg) {
  return /^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "''")}'`;
}

export async function runSteps(ctx, steps, {
  args = [], variant = '', stateFile = join(config.workDir, 'state', `${ctx.name}${variant ? `-${variant}` : ''}.json`),
  now = Date.now, timers = { set: setTimeout, clear: clearTimeout }, onTimeout = null,
  diagnosticTimeoutMs = DEFAULT_TIMEOUT_DIAGNOSTIC_MS,
} = {}) {
  defineSteps(steps);
  const parsed = parseStepArgs(args);
  const names = steps.map(step => step.name);
  for (const name of [...parsed.redo, ...(parsed.from === null ? [] : [parsed.from])]) {
    if (!names.includes(name)) throw new Error(`Étape inconnue : ${name}`);
  }
  const state = !parsed.fresh && existsSync(stateFile)
    ? JSON.parse(readFileSync(stateFile, 'utf8')) : { steps: {} };
  const save = () => {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2) + '\n');
    renameSync(`${stateFile}.tmp`, stateFile);
  };
  if (parsed.fresh) save();
  const done = [], failed = [], skipped = [], pending = [], stepRuns = [];
  const artifacts = {};
  let stopped = false;
  for (const [index, step] of steps.entries()) {
    const previous = state.steps[step.name];
    const redo = parsed.redo.includes(step.name) || (parsed.from !== null && index >= names.indexOf(parsed.from));
    if (stopped) {
      pending.push(step.name);
      ctx.check(`étape ${step.name} : non exécutée : délai précédent dépassé`, null);
      stepRuns.push({ name: step.name, status: 'pending', startedAt: null, durationMs: 0, reprise: false });
      continue;
    }
    if (previous && !redo && (previous.status === 'failed' || Object.values(previous.artifacts).every(existsSync))) {
      skipped.push(step.name);
      stepRuns.push({ name: step.name, status: previous.status, startedAt: previous.startedAt, durationMs: previous.durationMs, reprise: true });
      if (previous.status === 'failed') {
        failed.push(step.name);
        ctx.check(`étape ${step.name} : échouée lors d'une course précédente`, false, { reprise: true, runDir: previous.runDir });
      } else if (previous.provenance.head !== ctx.provenance.head || previous.provenance.diffSha256 !== ctx.provenance.diffSha256
        || previous.provenance.untrackedSha256 !== ctx.provenance.untrackedSha256) {
        ctx.check(`étape ${step.name} : faite sur un autre code`, null, { reprise: true, runDir: previous.runDir });
      } else {
        done.push(step.name);
        Object.assign(artifacts, previous.artifacts);
        ctx.check(`étape ${step.name} : reprise`, true, { reprise: true, runDir: previous.runDir });
      }
      continue;
    }
    const missing = (step.needs ?? []).filter(need => !done.includes(need));
    if (missing.length) {
      pending.push(step.name);
      ctx.check(`étape ${step.name} : non exécutée : ${missing.join(', ')} non faite`, null);
      stepRuns.push({ name: step.name, status: 'pending', startedAt: null, durationMs: 0, reprise: false });
      continue;
    }
    const started = now();
    const produced = {};
    const entry = { status: 'done', startedAt: new Date(started).toISOString(), durationMs: 0,
      artifacts: produced, provenance: { ...ctx.provenance }, runDir: ctx.runDir };
    const checkStart = ctx.steps.length;
    const timeoutMs = step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
    let timer;
    let acceptingRecords = true;
    const execution = Promise.resolve().then(() => step.run({ artifacts: { ...artifacts }, record(key, path) {
      if (acceptingRecords) produced[key] = resolve(path);
    } })).then(() => ({ type: 'done' }), error => ({ type: 'error', error }));
    const deadline = new Promise(resolveDeadline => {
      timer = timers.set(() => resolveDeadline({ type: 'timeout' }), timeoutMs);
    });
    const outcome = await Promise.race([execution, deadline]);
    acceptingRecords = false;
    timers.clear(timer);
    if (outcome.type === 'timeout') {
      stopped = true;
      entry.error = `délai ${timeoutMs} dépassé`;
      entry.status = 'failed';
      entry.durationMs = now() - started;
      state.steps[step.name] = entry;
      save();
      ctx.check(`étape ${step.name} : ${entry.error}`, false);
      if (onTimeout) {
        let diagnosticTimer;
        try {
          const diagnostic = Promise.resolve().then(() => onTimeout({ step }));
          const diagnosticDeadline = new Promise((_, reject) => {
            diagnosticTimer = timers.set(() => reject(new Error(`délai diagnostic ${diagnosticTimeoutMs} dépassé`)), diagnosticTimeoutMs);
          });
          await Promise.race([diagnostic, diagnosticDeadline]);
        } catch (error) {
          ctx.check(`étape ${step.name} : diagnostic de délai en échec`, false, { error: String(error) });
        } finally {
          timers.clear(diagnosticTimer);
        }
      }
    } else if (outcome.type === 'error') entry.error = String(outcome.error?.message ?? outcome.error);
    const absent = Object.values(produced).filter(path => !existsSync(path));
    if (absent.length) entry.error = `artefact absent : ${absent.join(', ')}`;
    if (ctx.steps.slice(checkStart).some(check => check.ok === false)) entry.error ??= 'contrôle en échec';
    entry.durationMs = now() - started;
    if (entry.error !== undefined) {
      entry.status = 'failed';
      failed.push(step.name);
      if (!stopped) ctx.check(`étape ${step.name} : ${entry.error}`, false);
    } else {
      done.push(step.name);
      Object.assign(artifacts, produced);
      ctx.check(`étape ${step.name}`, true);
    }
    state.steps[step.name] = entry;
    save();
    stepRuns.push({ name: step.name, status: entry.status, startedAt: entry.startedAt, durationMs: entry.durationMs, reprise: false });
  }
  const command = ['node', 'e2e/run.mjs', ctx.name, ...parsed.rest].map(quote).join(' ');
  const resume = failed.map(name => `${command} --redo ${quote(name)}`);
  if (pending.length) resume.push(`${command} --from ${quote(pending[0])}`);
  for (const line of resume) console.log(line);
  ctx.finish({ resume, stepRuns });
  return { done, failed, skipped, pending, resume };
}
