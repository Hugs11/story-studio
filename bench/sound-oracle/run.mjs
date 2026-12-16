// Pilote de l'oracle des sons et du banc apparié. Reprenable, état par étape, `--smoke`, `--redo`, délai par étape.
//
//   node bench/sound-oracle/run.mjs --smoke                       fumée (moins de 5 min, binaire de debug)
//   node bench/sound-oracle/run.mjs --corpus <dossier> ...        campagne complète (voir LISEZMOI.md)
//   node bench/sound-oracle/run.mjs --only capture:menus          une étape
//   node bench/sound-oracle/run.mjs --redo capture:menus          rejouer une étape faite ou échouée
//
// Un code de sortie 2 signale une étape échouée, un critère manqué ou indécis, ou un blocage de prérequis.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attributionSteps, attributionSummary } from './seance-plan.mjs';
import { defaultFfmpeg, platformName } from './process.mjs';
import { auditReferences, buildReport, buildSteps, deriveRemap, executeSteps, exitCode, findProjects, redoCommands } from './steps.mjs';

const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const options = name => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const smoke = flag('smoke');
const attribution = flag('attribution');
const release = smoke ? flag('release') : !flag('debug');
const profile = release ? 'release' : 'debug';
const platform = platformName();
const oracle = resolve(option('oracle', attribution ? join(repo, 'bench', 'sound-oracle', 'out-attribution') : join(homedir(), 'story-studio-bench', 'sound-oracle', platform)));
const campaign = option('campaign', attribution ? (smoke ? 'attribution-smoke' : 'attribution') : smoke ? `smoke-${profile}` : profile);
const runDir = join(oracle, 'run', campaign);
mkdirSync(runDir, { recursive: true });
const exe = process.platform === 'win32' ? '.exe' : '';
const binDir = smoke ? join(runDir, 'bin') : join(oracle, 'bin');
const ffmpeg = option('ffmpeg', process.env.STORY_STUDIO_FFMPEG_PATH ?? defaultFfmpeg(repo));
const corpus = option('corpus', process.env.SOUND_ORACLE_CORPUS_ROOT);
const logFile = join(runDir, 'run.log');
const log = line => { const text = `${new Date().toISOString()} ${line}`; console.log(text); appendFileSync(logFile, `${text}\n`); };

// Projets réels : ceux qu'on donne, sinon ceux que l'on retrouve dans le corpus.
const named = list => list.map(item => { const at = item.indexOf('='); return { name: item.slice(0, at), file: resolve(item.slice(at + 1)) }; });
// Un fichier donné (`--pack`, `--project`) qui n'existe pas arrête tout, avant la moindre étape : un chemin mal encodé
// ne doit pas devenir un « pack illisible » enregistré comme un refus ordinaire.
const existing = (label, list) => {
  for (const item of list) {
    if (!existsSync(item.file)) { console.error(`${label} « ${item.name} » introuvable : ${item.file}`); process.exit(2); }
  }
  return list;
};
let projects = existing('projet', named(options('project')));
if (!projects.length && corpus && !smoke) projects = findProjects(corpus).map(file => ({ name: file.replace(/^.*[\\/]/, '').replace(/\.mbah$/i, '').toLowerCase(), file }));
let remap = options('remap').map(item => { const at = item.indexOf('='); return [item.slice(0, at), item.slice(at + 1)]; });
if (!remap.length && corpus) {
  remap = projects.flatMap(p => deriveRemap(auditReferences(p.file), corpus));
  remap = [...new Map(remap.map(r => [r[0], r])).values()];
}
// Le harnais Rust compte les références retrouvées et écarte les projets incomplets (écart noté au manifeste des entrées).

const state = existsSync(join(runDir, 'state.json')) ? JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8')) : {};
const save = () => { const temp = join(runDir, 'state.json.tmp'); writeFileSync(temp, JSON.stringify(state, null, 2)); renameSync(temp, join(runDir, 'state.json')); };

const ctx = {
  repo, platform, smoke, release, oracle, runDir, binDir, scratch: join(runDir, 'scratch'), log, state,
  ffmpeg, corpus, projects, remap,
  reference: option('reference') ? resolve(option('reference')) : undefined,
  binary: option('binary-a') ? resolve(option('binary-a')) : join(binDir, `story_studio_lib-${profile}${exe}`),
  referenceBinary: option('binary-reference') ? resolve(option('binary-reference')) : undefined,
  binaryB: option('binary-b') ? resolve(option('binary-b')) : undefined,
  inputsFile: smoke ? join(runDir, 'inputs.json') : join(oracle, 'inputs.json'),
  witnessDir: smoke ? join(runDir, 'witnesses') : join(oracle, 'witnesses'),
  rayon: Number(option('rayon', 4)),
  maxLoad: Number(option('max-load', smoke ? 95 : 25)),
  minPairs: Number(option('min-pairs', smoke ? 3 : 10)),
  maxPairs: Number(option('max-pairs', smoke ? 3 : 30)),
  samplePeriodMs: Number(option('period', 100)),
  scale: Number(option('timeout-scale', 1)),
  memoryPairs: Number(option('memory-pairs', smoke ? 2 : 3)),
  packs: existing('pack', named(options('pack'))),
  withToudou: flag('with-toudou'),
  corpusEnv: {
    ...(corpus ? { SOUND_ORACLE_CORPUS: corpus } : {}),
    ...(option('sample') ? { SOUND_ORACLE_SAMPLE: resolve(option('sample')) } : {}),
    ...(projects.length ? { SOUND_ORACLE_PROJECTS: JSON.stringify(projects.map(({ name, file }) => ({ name, file }))) } : {}),
    ...(options('pack').length ? { SOUND_ORACLE_PACKS: JSON.stringify(named(options('pack'))) } : {}),
    ...(remap.length ? { SOUND_ORACLE_REMAP: remap.map(([from, to]) => `${from}=>${to}`).join(';') } : {}),
  },
  timeouts: smoke
    ? { build: 15, smoke: 5, probes: 3, constat: 4, replay: 5, memory: 4, cancel: 3 }
    : { build: 30, smoke: 5, probes: 10, constat: 30, replay: 150, memory: 90, cancel: 30 },
};
mkdirSync(ctx.scratch, { recursive: true });
mkdirSync(binDir, { recursive: true });

const only = option('only');
const redo = new Set(options('redo'));
const steps = attribution ? attributionSteps(ctx, { stepMinutes: Number(option('step-minutes', smoke ? 2 : 12)) }) : buildSteps(ctx);
for (const step of steps) step.timeoutMin *= ctx.scale;
if (attribution) {
  const end = Date.now() + Number(option('budget-minutes', smoke ? 4 : 60)) * 60_000;
  for (const step of steps.filter(s => !['build', 'setup', 'report'].includes(s.name))) {
    const limit = step.timeoutMin;
    const original = step.run;
    Object.defineProperty(step, 'timeoutMin', { get: () => Math.max(0.001, Math.min(limit, (end - Date.now()) / 60_000)) });
    step.run = signal => {
      if (Date.now() >= end) throw new Error('budget de séance épuisé ; contraste à reprendre avec --redo');
      return original(signal);
    };
  }
}
const reportStep = steps.find(s => s.name === 'report');
reportStep.run = async () => {
  const report = buildReport(state);
  if (attribution) {
    const text = attributionSummary(state);
    writeFileSync(join(runDir, 'resume.txt'), text + '\n');
    console.log(text);
  }
  writeFileSync(join(runDir, 'resultats.json'), JSON.stringify({ ...report, projects, remap }, null, 2));
  return { ...report, criteria: [] };
};

const known = steps.map(s => s.name);
for (const name of [only, ...redo].filter(Boolean)) {
  if (!known.includes(name)) { console.error(`étape inconnue ${name} (étapes : ${known.join(', ')})`); process.exit(64); }
}
if (smoke && !flag('release')) log('fumée : profil de développement (cache chaud)');

const started = Date.now();
const summary = await executeSteps(steps, { state, save, redo, log, only });
if (attribution && !summary.ran.includes('report')) await reportStep.run();
const failures = redoCommands(state);
for (const name of failures) log(`Reprendre avec --redo ${name}${name === 'cancel-long' ? ' (avec --binary-b)' : ''}`);
log(`terminé en ${Math.round((Date.now() - started) / 1000)} s`);
process.exitCode = exitCode(state, summary);
