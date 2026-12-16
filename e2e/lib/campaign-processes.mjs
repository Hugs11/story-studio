// Windows : racines lancées et descendants observés, identifiés par PID + date
// de création. Aucun processus n'est choisi par son nom, son chemin ou un port.
// À la première absence, adoption entre la dernière capture vivante (ou la
// création sans capture vivante) et la capture qui constate l'absence.
// Le suivi s'arrête environ 1 s après le lancement : cette fenêtre peut couvrir
// tout le parcours. Un étranger réutilisant le PID puis mourant dans cette
// fenêtre reste indiscernable de npm terminé avant l'app (risque résiduel).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { REPO_DIR } from './config.mjs';

export function isRepositoryDevExecutable(executable, repoDir) {
  if (typeof executable !== 'string' || !win32.isAbsolute(executable)) return false;
  // Les chemins d'exécutables Win32 sont insensibles à la casse ; une frontière
  // de répertoire exclut target-autre et les target des autres clones.
  const relative = win32.relative(win32.resolve(repoDir, 'src-tauri', 'target'), executable);
  return relative !== '' && relative !== '..' && !relative.startsWith('..\\') && !win32.isAbsolute(relative);
}

export function createCampaignProcessManager({
  platform = process.platform, run = spawnSync, repoDir = REPO_DIR,
  isPortOccupied = null, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now, cleanupTimeoutMs = 30_000,
} = {}) {
  const checkPort = isPortOccupied ?? (port => {
    // Endpoints TCP IPv4 et IPv6, sans récupérer leurs propriétaires.
    const script = `$ErrorActionPreference = 'Stop'; @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq ${port}).Count -gt 0 | ConvertTo-Json -Compress`;
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error('Vérification des ports E2E impossible : ' + (result.stderr || result.error || result.status));
    return JSON.parse(result.stdout);
  });

  function identity(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('PID E2E invalide');
    const script = `$ErrorActionPreference = 'Stop'; $p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; `
      + `if ($p) { @{pid=$p.ProcessId; created=$p.CreationDate.ToUniversalTime().ToString('o'); executablePath=$p.ExecutablePath} | ConvertTo-Json -Compress }`;
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error(`Lecture du PID E2E impossible : ${result.stderr || result.error || result.status}`);
    const value = result.stdout.trim();
    return value ? JSON.parse(value) : null;
  }

  function readRoots(file) {
    if (!existsSync(file)) return { version: 1, roots: [] };
    const registry = JSON.parse(readFileSync(file, 'utf8'));
    // Les anciens registres incluaient des descendants découverts : ils ne
    // peuvent jamais autoriser une mise à mort avec le nouveau contrat.
    if (registry.version !== 1 || !Array.isArray(registry.roots)
      || registry.roots.some(root => !Number.isSafeInteger(root.pid) || root.pid <= 0
        || typeof root.created !== 'string' || !root.created
        || (root.lastSeenAlive !== undefined && (typeof root.lastSeenAlive !== 'string'
          || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(root.lastSeenAlive)
          || !Number.isFinite(Date.parse(root.lastSeenAlive)))))) {
      throw new Error('Registre E2E incompatible : seules les racines lancées sont admises');
    }
    return registry;
  }

  function writeRegistry(file, registry) {
    writeFileSync(file + '.tmp', JSON.stringify(registry, null, 2) + '\n');
    renameSync(file + '.tmp', file);
  }

  function captureDescendants(file) {
    if (platform !== 'win32' || !existsSync(file)) return;
    const registry = readRoots(file);
    const capturedAt = now();
    const script = "$ErrorActionPreference = 'Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { @{pid=$_.ProcessId; parentPid=$_.ParentProcessId; created=$_.CreationDate.ToUniversalTime().ToString('o'); executablePath=$_.ExecutablePath} })";
    const result = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    if (result.status !== 0) throw new Error(`Inventaire des descendants E2E impossible : ${result.stderr || result.error || result.status}`);
    const processes = JSON.parse(result.stdout);
    const present = new Map(processes.map(p => [p.pid, p]));
    const known = [...registry.roots, ...(registry.descendants ?? [])];
    const foreign = new Set(known.filter(owner => present.has(owner.pid)
      && present.get(owner.pid).created !== owner.created).map(owner => owner.pid));
    // Seules les racines ont un sursis : leurs orphelins peuvent être adoptés
    // à cette première absence, puis la racine disparaît du registre.
    const absentRoots = new Set(registry.roots.filter(root => !present.has(root.pid)).map(root => root.pid));
    const owners = new Map(known.filter(owner => !foreign.has(owner.pid)
      && (present.has(owner.pid) || absentRoots.has(owner.pid))).map(owner => [owner.pid, owner]));
    let added;
    do {
      added = false;
      for (const candidate of processes) {
        const parent = owners.get(candidate.parentPid);
        if (owners.has(candidate.pid) || foreign.has(candidate.pid) || !parent) continue;
        const created = Date.parse(candidate.created);
        if (created < Date.parse(parent.created)) continue;
        if (absentRoots.has(parent.pid)
          && !(created > Date.parse(parent.lastSeenAlive ?? parent.created) && created < capturedAt)) continue;
        owners.set(candidate.pid, candidate);
        added = true;
      }
    } while (added);
    registry.roots = registry.roots.filter(root => present.get(root.pid)?.created === root.created);
    for (const root of registry.roots) root.lastSeenAlive = new Date(capturedAt).toISOString();
    registry.descendants = [...owners.values()].filter(owner => present.has(owner.pid)
      && !registry.roots.some(root => root.pid === owner.pid && root.created === owner.created));
    writeRegistry(file, registry);
  }

  async function stopVerified(process, tree) {
    const args = ['/PID', String(process.pid), ...(tree ? ['/T'] : []), '/F'];
    const result = run('taskkill', args, { encoding: 'utf8', windowsHide: true });
    const deadline = now() + cleanupTimeoutMs;
    let retriedRoot = false;
    for (;;) {
      const current = identity(process.pid);
      // taskkill /T peut échouer sur un enfant déjà terminé. Seule l'identité
      // encore vivante constitue un refus ; un PID réattribué ne nous appartient plus.
      if (!current || current.created !== process.created) return;
      if (tree && result.status !== 0 && !retriedRoot) {
        // /T peut avoir arrêté les enfants mais laissé npm/cmd vivant.
        // L'identité vient d'être revérifiée, le repli reste limité à la racine.
        run('taskkill', ['/PID', String(process.pid), '/F'], { encoding: 'utf8', windowsHide: true });
        retriedRoot = true;
      }
      if (now() >= deadline) throw new Error(`Nettoyage de la racine E2E ${process.pid} impossible : processus toujours vivant après ${cleanupTimeoutMs} ms ; ${result.stderr || result.error || result.status}`);
      await sleep(250);
    }
  }

  const manager = {
    captureAppProcesses: captureDescendants,
    registerCampaignProcess(file, rootPid) {
      if (platform !== 'win32') return;
      const registry = readRoots(file);
      const root = identity(rootPid);
      if (!root || root.pid !== rootPid) throw new Error(`PID lancé non enregistré : ${rootPid}`);
      if (!registry.roots.some(entry => entry.pid === root.pid && entry.created === root.created)) registry.roots.push(root);
      writeRegistry(file, registry);
    },
    // Surveiller pendant que npm/tauri vivent : leurs descendants restent
    // identifiables si un lanceur se termine avant l'app ou Vite.
    trackAppProcesses(file) {
      if (platform !== 'win32') return () => {};
      let failure;
      const capture = () => { try { captureDescendants(file); } catch (error) { failure = error; } };
      capture();
      const timer = setInterval(capture, 1000);
      timer.unref();
      return () => { clearInterval(timer); if (failure) console.error(failure); };
    },
    async cleanupCampaignProcesses(file) {
      if (platform !== 'win32' || !existsSync(file)) return;
      for (const root of readRoots(file).roots) {
        const current = identity(root.pid);
        if (!current || current.created !== root.created) continue;
        await stopVerified(root, true);
      }
    },
    async cleanupOwnedAppProcesses(file) {
      if (platform !== 'win32') return;
      // Capturer AVANT taskkill, qui peut supprimer les parents avant les enfants.
      const stopDeadline = now() + cleanupTimeoutMs;
      let stoppedCount;
      do {
        stoppedCount = 0;
        try {
          captureDescendants(file);
        } finally {
          if (existsSync(file)) {
            const registry = readRoots(file);
            const failures = [];
            for (const owned of [...registry.roots, ...(registry.descendants ?? [])]) {
              try {
                const current = identity(owned.pid);
                if (current?.created === owned.created) {
                  await stopVerified(owned, false);
                  stoppedCount++;
                }
              } catch (error) { failures.push(error); }
            }
            if (failures.length) throw new AggregateError(failures, 'Arrêt des processus E2E incomplet');
          }
        }
        // Une nouvelle capture retrouve les enfants des parents encore présents
        // et les orphelins d'une racine dont elle constate la première absence.
        if (stoppedCount && now() >= stopDeadline) throw new Error('Délai dépassé pendant l’arrêt des descendants E2E');
      } while (stoppedCount);
      const deadline = now() + cleanupTimeoutMs;
      for (;;) {
        const ports = [1420, 9222];
        const occupied = await Promise.all(ports.map(checkPort));
        const remaining = ports.filter((_, index) => occupied[index]);
        if (!remaining.length) return;
        if (now() >= deadline) throw new Error(`Nettoyage E2E échoué : ports ${remaining.join(', ')} toujours occupés après ${cleanupTimeoutMs} ms`);
        await sleep(500);
      }
    },
    // Contrat historique du nettoyeur de campagne ; le lanceur utilise
    // exclusivement cleanupOwnedAppProcesses (filiation vérifiée).
    async cleanupAppProcesses(file) {
      if (platform !== 'win32') return;
      await manager.cleanupCampaignProcesses(file);
      // Contrainte native : npm/cmd peut terminer avant son binaire de dev.
      // Ce repli autorisé est borné au target de CE clone, jamais à un port.
      const script = "$ErrorActionPreference = 'Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.CreationDate } | ForEach-Object { @{pid=$_.ProcessId; created=$_.CreationDate.ToUniversalTime().ToString('o'); executablePath=$_.ExecutablePath} })";
      const listed = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
      if (listed.status !== 0) throw new Error(`Inventaire des exécutables de dev impossible : ${listed.stderr || listed.error || listed.status}`);
      for (const process of JSON.parse(listed.stdout)) {
        if (!isRepositoryDevExecutable(process.executablePath, repoDir)) continue;
        const current = identity(process.pid);
        if (!current || current.created !== process.created || !isRepositoryDevExecutable(current.executablePath, repoDir)) continue;
        await stopVerified(current, false);
      }
      const deadline = now() + cleanupTimeoutMs;
      for (;;) {
        const ports = [1420, 9222];
        const occupied = await Promise.all(ports.map(checkPort));
        const remaining = ports.filter((_, index) => occupied[index]);
        if (!remaining.length) return;
        if (now() >= deadline) throw new Error(`Nettoyage E2E échoué : ports ${remaining.join(', ')} toujours occupés après ${cleanupTimeoutMs} ms`);
        await sleep(500);
      }
    },
  };
  return manager;
}

export const { registerCampaignProcess, captureAppProcesses, trackAppProcesses, cleanupAppProcesses, cleanupOwnedAppProcesses } = createCampaignProcessManager();
