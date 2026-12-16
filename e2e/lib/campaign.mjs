import { codeIdentity } from './provenance.mjs';

// courte : durées observées des parcours, hors compilation froide :
// fumee 4 min -> 10 (2,5×), b1 tout 16 -> 40 (2,5×), b2 7 -> 18
// (2,57×), release-ui 10–15 -> 35 (2,33× la borne haute).
// quarantaine.json : [{ name, reason, since }], parcours écartés de la liste courte.
export function validateList(list, available) {
  if (!Array.isArray(list) || !list.length) throw new Error('Liste vide ou invalide');
  const seen = new Set();
  return list.map(entry => {
    if (!entry || !available.includes(entry.name) || seen.has(entry.name)) throw new Error(`Parcours inconnu ou dupliqué : ${entry?.name}`);
    seen.add(entry.name);
    if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some(arg => typeof arg !== 'string'))) throw new Error(`Arguments invalides : ${entry.name}`);
    if (!Number.isSafeInteger(entry.timeoutMs) || entry.timeoutMs <= 0) throw new Error(`Délai absent ou invalide : ${entry.name}`);
    return { ...entry, args: entry.args ?? [] };
  });
}

export function parseArgs(args) {
  const [list, ...rest] = args;
  if (!list || !/^[\w-]+$/.test(list) || list === 'quarantaine') throw new Error('Usage : node e2e/campaign.mjs <liste> [--repeat N] [--fresh] [--redo parcours] [--from parcours] [--dry-run]');
  const options = { list, repeat: 1, fresh: false, redo: [], from: null, dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--fresh') options.fresh = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (['--repeat', '--redo', '--from'].includes(arg)) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error(`Valeur manquante : ${arg}`);
      if (arg === '--repeat') {
        options.repeat = Number(value);
        if (!Number.isSafeInteger(options.repeat) || options.repeat < 1) throw new Error('Répétitions invalides');
      } else if (arg === '--redo') options.redo.push(value);
      else options.from = value;
    } else throw new Error(`Option inconnue : ${arg}`);
  }
  return options;
}

export function planCampaign(list, options, previous, provenance) {
  const names = list.map(entry => entry.name);
  for (const name of [...options.redo, ...(options.from ? [options.from] : [])]) {
    if (!names.includes(name)) throw new Error(`Parcours absent de la liste : ${name}`);
  }
  const changed = Boolean(previous && codeIdentity(previous.provenance) !== codeIdentity(provenance));
  const state = options.fresh || changed || !previous ? { provenance, runs: {} } : structuredClone(previous);
  const jobs = [];
  for (let repetition = 1; repetition <= options.repeat; repetition++) {
    for (const [index, entry] of list.entries()) {
      const key = `${repetition}:${entry.name}`;
      const forced = options.redo.includes(entry.name) || (options.from !== null && index >= names.indexOf(options.from));
      jobs.push({ ...entry, repetition, key, play: forced || !state.runs[key] });
    }
  }
  return { changed, state, jobs };
}

export function extractRunDir(output) {
  return [...output.matchAll(/^PARCOURS (?:OK|KO).*? - (.+)\r?$/gm)].at(-1)?.[1].trim() ?? null;
}

export function assessResult(outcome, result) {
  const inconclusive = Array.isArray(result?.inconclusive) ? result.inconclusive.length : 0;
  const verdict = outcome.stopImpossible ? 'arrêt impossible' : outcome.timedOut ? 'DELAI' : !result ? 'SANS RESULTAT'
    : result.passed !== true || outcome.exitCode !== 0 ? 'KO' : inconclusive ? 'NON CONCLUANT' : 'OK';
  return { verdict, passed: result?.passed ?? null, firstFailed: result?.failed?.[0] ?? result?.steps?.find(step => step.ok === false)?.label ?? null,
    inconclusive, durationMs: result?.durationMs ?? outcome.durationMs,
    resume: result?.resume ?? [], stepRuns: result?.stepRuns ?? [] };
}

export function summarize(runs, quarantine) {
  const unstable = [...new Set(runs.map(run => run.name))].filter(name => new Set(runs.filter(run => run.name === name).map(run => run.observedVerdict ?? run.verdict)).size > 1);
  return { verdict: runs.length && runs.every(run => run.verdict === 'OK') && !unstable.length && !quarantine.length ? 'OK' : 'KO', unstable, quarantine };
}

export async function executeCampaign(plan, { launch, readResult, save, report, quarantine = [], signal }) {
  const runs = [];
  for (const job of plan.jobs) {
    signal?.throwIfAborted();
    let run = plan.state.runs[job.key];
    if (job.play) {
      const outcome = await launch(job);
      signal?.throwIfAborted();
      const found = await readResult(job, outcome);
      signal?.throwIfAborted();
      run = { name: job.name, repetition: job.repetition, args: job.args, ...assessResult(outcome, found.result),
        runDir: found.runDir, captures: found.captures ?? [], logFile: outcome.logFile, error: outcome.error ?? found.error ?? null };
      plan.state.runs[job.key] = run;
      await save(plan.state);
      if (outcome.fatal) {
        runs.push(run);
        await report(runs, summarize(runs, quarantine));
        throw new Error(`Arrêt incomplet : ${outcome.error} ; journal ${outcome.logFile}`);
      }
    }
    const observedVerdict = run.observedVerdict ?? run.verdict;
    run = { ...run, observedVerdict, verdict: quarantine.some(entry => entry.name === job.name) ? 'QUARANTAINE' : observedVerdict };
    runs.push({ ...run, resumed: !job.play });
    await report(runs, summarize(runs, quarantine));
    signal?.throwIfAborted();
  }
  return { runs, ...summarize(runs, quarantine) };
}

// Node expose SIGHUP lors de la fermeture d'une console Windows ; SIGBREAK
// couvre Ctrl-Break. Un arrêt forcé par l'OS ne peut pas être intercepté.
export async function executeCampaignWithSignals(plan, dependencies, signalSource = process) {
  const controller = new AbortController();
  const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].map(name =>
    [name, () => controller.abort(new Error(`Campagne interrompue : ${name}`))]));
  for (const [name, handler] of handlers) signalSource.on(name, handler);
  let current;
  try {
    return await executeCampaign(plan, { ...dependencies, signal: controller.signal,
      launch: job => {
        current = job;
        return dependencies.launch(job, controller.signal);
      },
    });
  } catch (error) {
    signalSource.exitCode = 1;
    const runs = plan.jobs.map(job => plan.state.runs[job.key]).filter(Boolean);
    await dependencies.report(runs, { verdict: 'INTERROMPUE', unstable: [], quarantine: dependencies.quarantine ?? [],
      error: String(error), resume: current ? resumeCommands(dependencies.list, { ...current, resume: [] }) : [] });
    throw error;
  } finally {
    for (const [name, handler] of handlers) signalSource.removeListener(name, handler);
  }
}

export function resumeCommands(list, run) {
  const quote = arg => /^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "''")}'`;
  return [...run.resume, `node e2e/run.mjs ${run.name} ${[...run.args.filter(arg => arg !== '--fresh'), '--fresh'].map(quote).join(' ')}`,
    `node e2e/campaign.mjs ${list} --redo ${run.name}`];
}

export function renderReport(report) {
  const lines = [`# Campagne ${report.list} — ${report.verdict}`, '', `Tête Git : ${report.provenance.head}`, '',
    `Provenance : ${JSON.stringify(report.provenance)}`, '', `Instables : ${report.unstable.join(', ') || 'aucun'}`,
    `Quarantaine : ${JSON.stringify(report.quarantine)}`, `Erreur campagne : ${report.error ?? 'aucune'}`, '',
    ...(report.resume ?? []).map(command => `\`${command}\``), ''];
  for (const run of report.runs) {
    lines.push(`## ${run.name} — répétition ${run.repetition} — ${run.verdict}${run.resumed ? ' (reprise)' : ''}`, '',
      `Durée : ${run.durationMs} ms ; passed : ${run.passed} ; non concluants : ${run.inconclusive} ; verdict observé : ${run.observedVerdict ?? run.verdict}`,
      `Premier contrôle KO : ${run.firstFailed ?? 'aucun'}`, `Dossier : ${run.runDir ?? 'absent'}`, `Journal : ${run.logFile ?? 'absent'}`,
      `Captures : ${run.captures.join(', ') || 'aucune'}`, `Erreur : ${run.error ?? 'aucune'}`, '', ...resumeCommands(report.list, run).map(command => `\`${command}\``), '');
  }
  for (const name of report.unstable) lines.push(`Proposition quarantaine : ${JSON.stringify({ name, reason: 'verdicts différents au même code', since: report.startedAt.slice(0, 10) })}`);
  return lines.join('\n') + '\n';
}
