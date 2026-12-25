// Lancement de l'application réelle et connexion CDP à sa WebView2.
//
// `tauri dev` avec `src-tauri/tauri.e2e.conf.json` (identifiant isolé, port de
// débogage 9222) et `VITE_E2E=1` (shim des boîtes de dialogue). Une seule
// instance à la fois : les ports 1420 et 9222 sont fixes.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { APP_IDENTIFIER, CDP_URL, DEV_ORIGIN, REPO_DIR, appDataDirs } from './config.mjs';
import { attachCollectors } from './collect.mjs';
import { registerCampaignProcess, captureAppProcesses, trackAppProcesses, cleanupOwnedAppProcesses } from './campaign-processes.mjs';
import { launchLinux } from './webdriver/launch.mjs';
import { describeScreen } from './c6-helpers.mjs';
import { checkNotices, installNoticeOracle, readNoticeOracle } from './notice-oracle.mjs';
import { currentRun } from './run-context.mjs';

const sleep = ms => new Promise(done => setTimeout(done, ms));
const activeApps = new Set();

export async function stopLaunchedApps() {
  const results = await Promise.allSettled([...activeApps].map(app => app.stop()));
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, 'Nettoyage des applications E2E incomplet');
}

export function trackApp(app) {
  const stop = app.stop.bind(app);
  app.stop = async (...args) => {
    try { return await stop(...args); } finally { activeApps.delete(app); }
  };
  activeApps.add(app);
  return app;
}

// Clé `KEYS.WORKSPACE_DIR` de `src/store/persistentSettings.js`, et workspace
// par défaut de l'app (`projectIO.js`) : jamais écrit par un test.
const WORKSPACE_KEY = 'storyStudioWorkspaceDir';
const RELEASE_CHECK_KEY = 'storyStudio.releaseCheckEnabled';
// « Quoi de neuf » (`ReleaseNotesStartup`) s'ouvre à chaque profil neuf, sur son
// propre getVersion() : juste après `.bottombar-version`, parfois avant que
// launchApp rende la main (sonde du 15/12 : 1 lancement sur 3). Sous cette
// surface modale, `useAppShortcuts` ignore toute touche, et le gestionnaire de
// dismissReleaseNotes ne joue qu'avant une action de localisateur, pas avant
// `keyboard.press` : le Ctrl+O du premier geste était perdu (campagne
// release-0914 : b1 menus:monter, b4 transfert, b5 objets). Aucun parcours ne
// vérifie cette fenêtre : la clé « vue » est posée avec la version de l'app.
const RELEASE_NOTES_SEEN_KEY = 'storyStudio.releaseNotesSeen';
const APP_VERSION = JSON.parse(readFileSync(join(REPO_DIR, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
const REAL_WORKSPACE = join(homedir(), 'Documents', 'story-studio');

async function cdpReady() {
  try {
    const response = await fetch(`${CDP_URL}/json/version`);
    return response.ok;
  } catch {
    return false;
  }
}

async function devServerUp() {
  try {
    const response = await fetch(DEV_ORIGIN);
    return response.ok;
  } catch {
    return false;
  }
}

// Efface le profil e2e (WebView2, logs, sessions, cache). Garde-fou : seul un
// dossier portant l'identifiant e2e peut être supprimé.
export function resetAppProfile() {
  const dirs = appDataDirs();
  for (const dir of [dirs.local, dirs.roaming]) {
    if (!dir || !dir.endsWith(APP_IDENTIFIER)) continue;
    rmSync(dir, { recursive: true, force: true });
  }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* déjà terminé */ }
  }
}

/**
 * Démarre l'application et renvoie `{ browser, page, events, stop, runDir }`.
 * `fresh` efface d'abord le profil e2e ; `timeoutMs` couvre la première
 * compilation Rust avec l'identifiant e2e.
 *
 * `exePath` (fumée sur le build release) : au lieu de `tauri dev`,
 * lance directement cet exécutable déjà construit avec l'identifiant `.e2e`
 * (le port CDP 9222 vient alors de `additionalBrowserArgs`, figé dans le
 * binaire à la compilation). `env`, si fourni, remplace entièrement
 * `process.env` pour ce lancement (ex. `PATH` réduit, pour prouver que
 * FFmpeg/7-Zip ne sont pas résolus via le `PATH`) — sans lui, hérite de
 * l'environnement courant. Sous `tauri dev`, `env` sert aussi de base (ex.
 * Lunii simulée, `e2e/lib/lunii.mjs`). `VITE_E2E` ne s'applique pas à un exécutable déjà
 * compilé (le shim de dialogue est une substitution Vite en mode `serve`).
 */
export async function dismissReleaseNotes(page) {
  const notes = page.locator('.release-notes-box');
  // La fenêtre « Quoi de neuf » peut apparaître après la fenêtre d'attente
  // ci-dessous (premier lancement lent) et bloquer le premier clic d'un
  // parcours : Playwright la ferme à tout moment avant une action.
  await page.addLocatorHandler(notes, async (box) => {
    await box.locator('.release-notes-start').click();
  });
  // Filet de sécurité seulement : la préférence est posée avant les modules.
  const decline = page.locator('#release-check-decline');
  if (await decline.count()) await decline.click();
}

// Le transport est injectable pour tester le contrat sans démarrer Tauri.
// `waitReady: false` est réservé aux observations du démarrage lui-même.
export async function launchApp({ waitReady = true, onNoticeReading, ...options } = {}, {
  launch = process.platform === 'linux' ? launchLinux : launchWindows,
  readyTimeoutMs = 60_000,
  noticeContext = currentRun(),
} = {}) {
  const app = await launch(options);
  let installed = await installNoticeOracle(app.page);
  const readings = [];
  // Chaque document garde son relevé ; le verdict reste unique à l'arrêt.
  if (typeof app.page.reload === 'function') {
    const reload = app.page.reload.bind(app.page);
    app.page.reload = async (...args) => {
      readings.push(await readNoticeOracle(app.page, { installed }));
      try { return await reload(...args); }
      finally { installed = await installNoticeOracle(app.page); }
    };
  }
  const stop = app.stop.bind(app);
  let stopping;
  app.stop = (...args) => stopping ??= (async () => {
    let stopped;
    try {
      readings.push(await readNoticeOracle(app.page, { installed }));
      if (onNoticeReading) {
        for (const reading of readings) onNoticeReading(reading);
      }
      else if (noticeContext) {
        checkNotices({ check(label, ok, detail) {
          noticeContext.check(label, ok, { ...detail, runDir: options.runDir });
        } }, readings, { label: 'cartes success/info fermées seules (8 s réelles)' });
      }
    } finally { stopped = await stop(...args); }
    return stopped;
  })();
  try {
    await dismissReleaseNotes(app.page);
    if (waitReady) {
      try {
        // AppShell et CatalogueStatusBar rendent cette version dans tous les
        // états de départ. useAppBootstrap la renseigne après getVersion(),
        // lancé par un effet : sa réponse asynchrone arrive après la passe
        // d'effets qui installe aussi useAppShortcuts. Le chrome seul pourrait
        // être visible avant cette passe ; index.html ne porte aucun des deux.
        await app.page.locator('.bottombar-version').waitFor({ state: 'visible', timeout: readyTimeoutMs });
      } catch (cause) {
        const screen = await describeScreen(app.page).catch(() => null);
        const error = new Error(`Application non prête après ${readyTimeoutMs} ms (.bottombar-version). Écran : ${JSON.stringify(screen)}`, { cause });
        error.name = 'AppReadyTimeoutError';
        error.screen = screen;
        throw error;
      }
    }
    return trackApp(app);
  } catch (error) {
    try { throw error; } finally { await app.stop(); }
  }
}

async function launchWindows({ runDir, fresh = false, workspaceDir = null, timeoutMs = 15 * 60_000, exePath = null, env = null, step = null } = {}) {
  // Paquet propre à `e2e/` : chargé ici, pour que les tests du lanceur tournent sans lui (CI).
  const { chromium } = await import('playwright-core');
  const startedAt = Date.now();
  if (await cdpReady() || await devServerUp()) {
    throw new Error('Une instance (port 9222 ou 1420) tourne déjà : la fermer avant de lancer.');
  }
  if (fresh) resetAppProfile();
  mkdirSync(runDir, { recursive: true });
  const appLog = createWriteStream(join(runDir, 'tauri-dev.log'), { flags: 'a' });
  appLog.write('\n=== Lancement E2E ' + new Date().toISOString() + ' ===\n');
  const child = exePath
    ? spawn(exePath, [], {
      cwd: REPO_DIR,
      env: env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    : spawn('npm', ['run', 'tauri', '--', 'dev', '--config', 'src-tauri/tauri.e2e.conf.json'], {
      cwd: REPO_DIR,
      env: { ...(env ?? process.env), VITE_E2E: '1' },
      shell: process.platform === 'win32',
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const pidFile = process.env.SS_E2E_PID_FILE || join(runDir, 'processes.json');
  let stopTracking = () => {};
  let browser;
  let events;
  let launched = false;
  let registered = false;
  let stopped = false;
  child.stdout.pipe(appLog);
  child.stderr.pipe(appLog);
  let exited = null;
  child.on('exit', code => { exited = code; });
  let spawnError;
  child.on('error', error => { spawnError = error; });

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    stopTracking();
    try {
      if (process.platform === 'win32') {
        // Si l'enregistrement lui-même a échoué, seule la racine encore détenue
        // par ChildProcess est autorisée ; aucun inventaire par nom ou chemin.
        if (!registered && child.exitCode === null && !spawnError) killTree(child.pid);
        else if (registered) await cleanupOwnedAppProcesses(pidFile);
        return;
      }
      killTree(child.pid);
      // Attendre la libération des ports, pour qu'une relance immédiate passe.
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && (await cdpReady() || await devServerUp())) await sleep(500);
    } finally {
      child.stdout.unpipe(appLog);
      child.stderr.unpipe(appLog);
      appLog.end();
    }
  };

  try {
    registerCampaignProcess(pidFile, child.pid);
    registered = true;
    stopTracking = trackAppProcesses(pidFile);
    const started = Date.now();
    while (!(await cdpReady())) {
      if (spawnError) throw spawnError;
      if (exited !== null) {
        throw new Error(`tauri dev s'est arrêté (code ${exited}) avant l'ouverture de la fenêtre : voir ${join(runDir, 'tauri-dev.log')}`);
      }
      if (Date.now() - started > timeoutMs) {
        await stop();
        throw new Error('La WebView2 n\'a pas ouvert son port CDP à temps.');
      }
      await sleep(1000);
    }
    // La WebView2 est ouverte : couper le sondage avant tout échange CDP.
    // Chaque relevé est un `spawnSync` PowerShell (~1 s sous Windows 11
    // 26300) répété chaque seconde ; il affame la boucle d'événements et
    // le WebSocket CDP (connexion ou `reload()` qui expirent). Un relevé
    // unique garde la filiation ; celui de fin de lancement la complète.
    stopTracking();
    captureAppProcesses(pidFile);

    browser = await chromium.connectOverCDP(CDP_URL);
    const page = await findAppPage(browser);
    events = attachCollectors(page, runDir);
    // Étiquette de l'étape dès la connexion : sans elle, ce qui part au
    // démarrage reste « démarrage » ou prend l'étape selon la vitesse du
    // lancement (lectures de vignettes de l'accueil à la relance de b4).
    if (step) events.setStep(step);
    await page.waitForLoadState('domcontentloaded');

    // Workspace isolé : sans cette clé, l'app écrit ses copies de médias et ses
    // sauvegardes automatiques dans le vrai `Documents\story-studio`.
    const workspace = workspaceDir ?? join(runDir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    // Installer la préférence avant les modules de l'app : une initialisation
    // asynchrone du premier document peut sinon réécrire le workspace par défaut.
    await page.addInitScript(([key, value, releaseKey, notesKey, version]) => {
      localStorage.setItem(key, value);
      localStorage.setItem(releaseKey, 'false');
      localStorage.setItem(notesKey, version);
    }, [WORKSPACE_KEY, workspace, RELEASE_CHECK_KEY, RELEASE_NOTES_SEEN_KEY, APP_VERSION]);
    const initialized = await page.evaluate(([key, value, releaseKey, notesKey, version]) => (
      localStorage.getItem(key) === value && localStorage.getItem(releaseKey) === 'false'
        && localStorage.getItem(notesKey) === version
    ), [WORKSPACE_KEY, workspace, RELEASE_CHECK_KEY, RELEASE_NOTES_SEEN_KEY, APP_VERSION]);
    if (!initialized) {
      const session = await page.context().newCDPSession(page);
      // Après remise à zéro du profil, ne pas relire un cache WebView2 périmé.
      await session.send('Network.enable');
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.reload();
      await page.waitForLoadState('domcontentloaded');
    }

    // App et Vite sont lancés : compléter leur filiation (processus WebView2
    // créés par le rechargement) avant les mesures audio/temps des parcours.
    captureAppProcesses(pidFile);
    launched = true;
    return {
      browser,
      page,
      events,
      runDir,
      workspace,
      // `graceful: true` : ferme par la même voie qu'un clic sur la croix de la
      // fenêtre (`Window.close()`, IPC `plugin:window|close`), qui déclenche
      // `tauri://close-requested` et donc `useWindowCloseGuard` (garde
      // d'enregistrement, `beforeClose`, `win.destroy()`) — au lieu d'un
      // `taskkill /F` immédiat. Sert à distinguer un artefact d'arrêt brutal
      // (écriture localStorage/WebView2 non vidée avant la mort du process)
      // d'un vrai comportement applicatif. Se rabat sur `killTree` si la
      // fenêtre ne s'est pas fermée d'elle-même dans le délai.
      async stop({ graceful = false } = {}) {
        let closedGracefully = false;
        try {
          events.flush();
          if (graceful) {
            try {
              await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|close', { label: 'main' }));
            } catch { /* la page a pu déjà se fermer avant la fin de l'appel */ }
            const deadline = Date.now() + 15_000;
            while (Date.now() < deadline && (await cdpReady())) await sleep(300);
            closedGracefully = !(await cdpReady());
          }
        } finally {
          try { await browser.close(); } finally { await stop(); }
        }
        const polluted = writtenSince(REAL_WORKSPACE, startedAt);
        if (polluted.length) {
          writeFileSync(join(runDir, 'POLLUTION-workspace-reel.txt'), polluted.join('\n'));
          console.error(`ATTENTION : ${polluted.length} fichier(s) écrit(s) dans le vrai workspace ${REAL_WORKSPACE} — voir POLLUTION-workspace-reel.txt`);
        }
        return { polluted, closedGracefully: graceful ? closedGracefully : null };
      },
    };
  } finally {
    if (!launched) {
      try { events?.flush(); } finally {
        try { await browser?.close(); } finally { await stop(); }
      }
    }
  }
}

// Fichiers modifiés depuis `since` dans le workspace réel (garde-fou).
function writtenSince(dir, since) {
  const found = [];
  const walk = current => {
    let entries = [];
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (statSync(path).mtimeMs >= since) found.push(path);
    }
  };
  walk(dir);
  return found;
}

// `tauri dev` sert le frontend depuis `DEV_ORIGIN` (serveur Vite). Un
// exécutable déjà construit (fumée release) le sert depuis le pseudo-
// hôte de production de Tauri (`http://tauri.localhost/`, jamais un vrai
// réseau) : les deux formes sont acceptées ici.
function isAppPageUrl(url) {
  return url.startsWith(DEV_ORIGIN) || /^https?:\/\/([^/]*\.)?tauri\.localhost\b/.test(url);
}

async function findAppPage(browser, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    for (const context of browser.contexts()) {
      const page = context.pages().find(candidate => isAppPageUrl(candidate.url()));
      if (page) return page;
    }
    await sleep(500);
  }
  throw new Error(`Aucune page applicative (${DEV_ORIGIN} ou tauri.localhost) dans la WebView2.`);
}
