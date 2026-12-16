// Campagne séquentielle. --dry-run ne crée aucun dossier ni processus enfant.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, E2E_DIR } from './lib/config.mjs';
import { collectProvenance, codeIdentity } from './lib/provenance.mjs';
import { executeCampaignWithSignals, parseArgs, planCampaign, renderReport, resumeCommands, validateList } from './lib/campaign.mjs';
import { findCampaignResult, launchCampaignChild } from './lib/campaign-runner.mjs';

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const readJSON = file => JSON.parse(readFileSync(file, 'utf8'));
  const list = validateList(readJSON(join(E2E_DIR, 'campagnes', `${options.list}.json`)),
    readdirSync(join(E2E_DIR, 'parcours')).filter(file => file.endsWith('.mjs')).map(file => file.slice(0, -4)));
  const quarantine = readJSON(join(E2E_DIR, 'campagnes', 'quarantaine.json'));
  if (!Array.isArray(quarantine) || quarantine.some(entry => !entry.name || !entry.reason || !entry.since)) throw new Error('Quarantaine invalide : { name, reason, since } attendu');
  const { provenance } = collectProvenance();
  const root = join(config.workDir, 'campagnes');
  const stateFile = join(root, `${options.list}-etat.json`);
  const previous = existsSync(stateFile) ? readJSON(stateFile) : null;
  const plan = planCampaign(list, options, previous, provenance);
  console.log(`État : ${stateFile} ; ${plan.changed ? 'code différent : la campagne repart' : options.fresh ? 'repart de zéro' : previous ? 'reprise au même code' : 'nouvelle campagne'}`);
  for (const job of plan.jobs) console.log(`${job.play ? 'JOUER' : 'SAUTER'} #${job.repetition} ${job.name} ${JSON.stringify(job.args)} ; délai ${job.timeoutMs} ms${!job.play ? ` ; ${plan.state.runs[job.key].verdict}` : ''}`);
  if (options.dryRun) return;
  const startedAt = new Date().toISOString();
  const campaignDir = join(root, `${startedAt.replace(/[:.]/g, '-')}-${options.list}`);
  mkdirSync(campaignDir, { recursive: true });
  const save = state => {
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2) + '\n');
    renameSync(`${stateFile}.tmp`, stateFile);
  };
  const report = async (runs, summary) => {
    const document = { list: options.list, startedAt, provenance, ...summary,
      ...(runs.length < plan.jobs.length && summary.verdict === 'OK' ? { verdict: 'EN COURS' } : {}), runs };
    writeFileSync(join(campaignDir, 'campagne.json'), JSON.stringify(document, null, 2) + '\n');
    writeFileSync(join(campaignDir, 'campagne.md'), renderReport(document));
  };
  await save(plan.state);
  await report([], { verdict: 'EN COURS', unstable: [], quarantine });
  const checkCode = () => {
    if (codeIdentity(collectProvenance().provenance) !== codeIdentity(provenance)) throw new Error('Code modifié pendant la campagne : relancer au nouveau code');
  };
  const result = await executeCampaignWithSignals(plan, {
      list: options.list,
      launch: (job, signal) => {
        checkCode();
        return launchCampaignChild(job, campaignDir, { signal });
      },
      readResult: (job, outcome) => {
        checkCode();
        return findCampaignResult(job, outcome, config.workDir);
      }, save, report, quarantine,
    });
  console.log(`Campagne ${result.verdict} — ${join(campaignDir, 'campagne.md')}`);
  for (const run of result.runs) for (const command of resumeCommands(options.list, run)) console.log(command);
  for (const name of result.unstable) console.log(`Proposition quarantaine : ${JSON.stringify({ name, reason: 'verdicts différents au même code', since: startedAt.slice(0, 10) })}`);
  process.exitCode = result.verdict === 'OK' ? 0 : 1;
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
