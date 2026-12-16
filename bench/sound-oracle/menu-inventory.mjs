import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from './process.mjs';

// Relevé distinct : proxy, SHA et traces sont exclus de toutes les séries de temps.
export function summarizeMenuTrace(rows, sources, members = []) {
  const byContent = new Map();
  for (const source of sources) {
    const row = byContent.get(source.sha256) ?? { sha256: source.sha256, sourcePaths: 0, copiedBytes: 0, sourcePasses: 0, outputPasses: 0, launches: 0, channels: [], phases: {} };
    row.sourcePaths += 1;
    row.copiedBytes += source.bytes;
    byContent.set(source.sha256, row);
  }
  for (const launch of rows) {
    if (!launch.sha256 || !launch.success) throw new Error('relevé ffmpeg incomplet : SHA absent ou lancement refusé');
    let row = byContent.get(launch.sha256);
    const source = /[\\/]snapshots[\\/]/.test(launch.input);
    if (!row) {
      row = { sha256: launch.sha256, sourcePaths: 0, copiedBytes: 0, sourcePasses: 0, outputPasses: 0, launches: 0, channels: [], phases: {} };
      byContent.set(launch.sha256, row);
    }
    row.launches += 1;
    row[source ? 'sourcePasses' : 'outputPasses'] += 1;
    const inputInfo = launch.stderr.split(/Output #/)[0];
    const channel = inputInfo.match(/Audio:.*?\b(mono|stereo|\d+(?:\.\d+)? channels)\b/)?.[1];
    if (channel && !row.channels.includes(channel)) row.channels.push(channel);
    const args = launch.args.join(' ');
    if (args.includes('pan=mono|c0=0.5*c0-0.5*c1')) row.fold = 'Fold (plan observé)';
    const phase = /astats@clip/.test(args) ? 'A' : /ebur128/.test(args) ? 'B' : /libmp3lame/.test(args) ? 'encode' : 'other';
    row.phases[phase] = (row.phases[phase] ?? 0) + 1;
  }
  for (const member of members) {
    if (!byContent.has(member.sha256)) byContent.set(member.sha256, { sha256: member.sha256,
      sourcePaths: 0, copiedBytes: 0, sourcePasses: 0, outputPasses: 0,
      launches: 0, channels: [], phases: {} });
  }
  for (const row of byContent.values()) row.fold ??= 'non observé ; verdict interne non exposé';
  return { contents: [...byContent.values()], members,
    outputFingerprintBytes: members.reduce((sum, m) => sum + m.size, 0),
    fold: 'verdict interne non observable ; plan Fold appliqué relevé par contenu via le filtre ffmpeg',
    engineHashes: 'non observables ; aucune mesure des hachages internes',
    accounting: 'copie source estimée : un passage par chemin canonique, contrat snapshot_memoized ; SHA internes et verdict Fold non exposés ; plan Fold observable dans les filtres ; empreintes membres hors chronomètre ; lancements et passes observés par proxy. Ce relevé froid ne mesure aucune durée.' };
}

export function menuInventoryStep(ctx, head) {
  return { name: 'inventory:menus', needs: ['setup'], timeoutMin: 5, run: async signal => {
    if (process.platform !== 'win32') throw new Error('proxy de relevé Windows requis');
    const work = join(ctx.runDir, 'inventory');
    const trace = join(work, 'traces');
    mkdirSync(trace, { recursive: true });
    const binary = join(work, 'head.exe');
    const proxy = join(work, 'ffmpeg.exe');
    copyFileSync(head, binary);
    await run('rustc', [join(ctx.repo, 'bench/sound-oracle/trace-ffmpeg.rs'), '-o', proxy], { signal, cwd: ctx.repo }, 60_000);
    // Un répertoire neuf par tentative : aucune trace précédente ne participe au relevé.
    const attempt = join(trace, String(Date.now()));
    mkdirSync(attempt);
    const sources = join(attempt, 'sources.json');
    let result;
    await run(binary, ['sound_oracle::driver::bench', '--exact', '--ignored', '--nocapture'], {
      cwd: join(ctx.repo, 'src-tauri'), signal,
      env: { ...process.env, ...ctx.corpusEnv, RAYON_NUM_THREADS: String(ctx.rayon),
        STORY_STUDIO_FFMPEG_PATH: proxy, SOUND_ORACLE_REAL_FFMPEG: ctx.ffmpeg, SOUND_ORACLE_TRACE_DIR: attempt,
        SOUND_ORACLE_SOURCE_INVENTORY: sources, SOUND_ORACLE_INPUTS: ctx.inputsFile,
        SOUND_ORACLE_WITNESSES: ctx.witnessDir, SOUND_ORACLE_OUT: work, SOUND_ORACLE_WORK: join(work, 'work'),
        SOUND_ORACLE_ROUTE: 'menus', SOUND_ORACLE_BENCH_INPUT: 'p:mon-projet', SOUND_ORACLE_BENCH_PASSES: '1',
        SOUND_ORACLE_MONO_ENABLED: 'true', TEMP: work, TMP: work, TMPDIR: work },
      stdoutLine: line => { if (line.startsWith('ORACLE-BENCH ')) result = JSON.parse(line.slice(13)); },
    }, 240_000);
    if (!result || !existsSync(sources)) throw new Error('relevé menus absent');
    const rows = readdirSync(attempt).filter(n => /^\d+\.json$/.test(n)).map(n => JSON.parse(readFileSync(join(attempt, n), 'utf8')));
    if (!rows.length) throw new Error('aucun lancement ffmpeg observé');
    const report = summarizeMenuTrace(rows, JSON.parse(readFileSync(sources, 'utf8')), result.members?.flat() ?? []);
    writeFileSync(join(work, 'releve.json'), JSON.stringify(report, null, 2));
    return report;
  } };
}
