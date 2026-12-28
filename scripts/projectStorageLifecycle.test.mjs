import { presentStoredError } from '../src/i18n/userMessage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWindowsPath } from '../src/utils/fileUtils.js';
import { validAudioRecipe } from './fixtures/validAudioRecipe.mjs';
const portable = path => path.replaceAll('\\', '/');
const portableTags = tags => Object.fromEntries(Object.entries(tags).map(([path, tags]) => [portable(path), tags]));
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { parse } from 'espree';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';
const { loadProjectFromPath } = await import('../src/store/projectIO.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { useSaveProgress } = await import('../src/hooks/useSaveProgress.js');
const { useSessionMediaTriage } = await import('../src/hooks/useSessionMediaTriage.js');
const { getProjectFilePrefix } = await import('../src/utils/projectPrefix.js');
const { useMediaTransferHandlers } = await import('../src/hooks/useMediaTransferHandlers.js');
const { beginProjectMediaOutput } = await import('../src/store/projectMediaOutput.js');
const { createWorkSnapshot } = await import('../src/store/projectHelpers.js');
const { createAdvancedProject } = await import('../src/store/projectModel/authoring.js');
// Execute the exact triage option passed by App.jsx, rather than a copy of
// its adapter. JSX is parsed only to locate that expression; hooks and I/O
// below are real. This catches a dropped saveToken in the application wiring.
const appSource = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const appAst = parse(appSource, { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true }, range: true });
const nodes = [appAst];
let triageOption;
while (nodes.length) {
  const node = nodes.pop();
  if (node.type === 'CallExpression' && node.callee.name === 'useSaveProgress') {
    triageOption = node.arguments[0].properties.find(property => property.key.name === 'triageSessionMedia').value;
    break;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) nodes.push(...value.filter(item => item?.type));
    else if (value?.type) nodes.push(value);
  }
}
assert.ok(triageOption, 'the application supplies its session triage to useSaveProgress');
const bindApplicationTriage = new Function('triageSessionMedia', 'getProjectFilePrefix',
  `return (${appSource.slice(...triageOption.range)});`);

const noop=()=>{};const ref=(current)=>({current});
async function withProject(run, { ephemeral=false, useTriage=false, confirmTransfer=false }={}) {
  const disk=await createDiskHarness({ commands: { 'plugin:dialog|ask': () => confirmTransfer, validate_advanced_payload: () => ({ officialProvenance: 'unknown' }) } });
  const { KEYS } = await import('../src/store/persistentSettings.js');
  disk.settings.setItem(KEYS.WORKSPACE_DIR,disk.workspace);
  try {
    let store;let saves;let transfers;let triage;
    const library=ref([]);const saved=ref(null);const errors=[];const moved=[];const copyFailures=[];const promotions=[];
    const sessionDir=await disk.mkdirp('session');
    const session={mode:ephemeral?'ephemeral':'project',dir:sessionDir};
    const target=disk.dir('projet','Azuro.mbah');await disk.mkdirp('projet');
    const app=runner(()=>{
      store=useProjectStore();
      transfers=useMediaTransferHandlers({
        store,copyImportedFilesEnabled:true,setCopyImportedFilesEnabled:noop,
        workspaceDir:disk.workspace,workspaceDirRef:ref(disk.workspace),setWorkspaceDirState:noop,
        savePathRef:{get current(){return store.savePath;}},pathAudit:{},dismissedTransferPromptRef:ref(null),
        setSaveToast:noop,persistProjectSnapshotRef:{get current(){return saves.persistProjectSnapshot;}},showErrorDialog:(e)=>errors.push(e),addPathsToMediaLibrary:noop,
      });
      triage=useSessionMediaTriage({
        store, mediaLibraryPathsRef:library, setMediaLibraryPaths:(paths)=>{library.current=paths;},
        showChoiceDialog:async(options)=>{copyFailures.push(options);return 'drop';},
      });
      saves=useSaveProgress({
        store,configuredWorkspaceDir:disk.workspace,mediaLibraryPathsRef:library,setMediaLibraryPaths:(paths)=>{library.current=paths;},
        autoSaveEnabled:false,autoSaveBackupLimit:0,savedSnapshotRef:saved,autoSaveSnapshotRef:ref(null),
        isSavingRef:ref(false),setSaveToast:noop,setRecentProjects:noop,
        showErrorDialog:(e)=>errors.push(e),maybeOfferTransferIntoProject:transfers.maybeOfferTransferIntoProject,
        captureWorkSession:()=>session,isWorkSessionCurrent:()=>true,
        onMediaPathsRelocated:(remap)=>moved.push(remap),
        triageSessionMedia:useTriage ? bindApplicationTriage(triage.triageSessionMedia,getProjectFilePrefix) : null,
        onProjectSaved:(_result,options)=>{if(options) promotions.push(options);},
      });
      return store;
    });
    app.render();store.setProjectType('pack');app.render();
    const c={disk,library,saved,errors,moved,copyFailures,promotions,target,session,get triageRequest(){return triage.triageRequest;},render:()=>app.render(),get store(){return store;},get saves(){return saves;},get transfers(){return transfers;},
      async media(category='voix-generees',filename='sound.mp3') {
        const output=beginProjectMediaOutput({root:ephemeral?sessionDir:disk.workspace,storage:store.readProject().storage,ephemeral});
        try {const directory=await output.directory(category);await fs.mkdir(directory,{recursive:true});const path=`${directory}/${filename}`;await fs.writeFile(path,'media');return path;}
        finally {output.release();}
      },
      async saveAs(){disk.answerSave(target);const result=await saves.handleSaveProjectAs();app.render();return result;},
    };
    await run(c);
  } finally {await disk.dispose();}
}

test('manual naming moves files/catalog/tags/jobs and permanently relocates both history stacks',async()=>withProject(async(c)=>{
  const source=await c.media();c.store.updateRootMedia('rootAudio',source);c.store.updateProjectName('Azuro');c.store.addMediaTag(source,'voix');c.library.current=[source];c.render();
  assert.equal(await c.saveAs(),c.target);
  const target=`${c.disk.workspace}/voix-generees/Azuro/sound.mp3`;
  assert.equal(await c.disk.exists(source),false);assert.equal(await c.disk.exists(target),true);
  assert.equal(c.store.project.rootAudio,normalizeWindowsPath(target));assert.deepEqual(c.library.current.map(portable),[target]);assert.deepEqual(portableTags(c.store.readMediaTags()),{[target]:['voix']});
  assert.equal(portable(c.moved[0](source)),target);assert.equal(c.store.project.storage.provisional,false);
  assert.equal(c.saved.current,createWorkSnapshot(c.store.project,c.library.current,c.store.readMediaTags()));
  c.store.undo();c.render();assert.equal(c.store.project.storage.provisional,false);assert.equal(c.store.project.storage.folder,'Azuro');assert.equal(portable(c.store.project.rootAudio),target);
  c.store.redo();c.render();assert.equal(c.store.project.storage.provisional,false);
  c.store.updateProjectName('Azuro v2');c.render();
  const next=await c.media('images-generees','new.png');assert.match(next,/images-generees\/Azuro\/new.png$/);
  await c.saves.handleSave();c.render();assert.equal(c.store.project.storage.folder,'Azuro');
}));

test('failed mbah write rolls disk back before publishing any memory or history changes',async()=>withProject(async(c)=>{
  const source=await c.media();c.store.updateRootMedia('rootAudio',source);c.store.updateProjectName('Azuro');c.library.current=[source];c.store.addMediaTag(source,'voix');c.render();
  const before=structuredClone(c.store.readProject());
  c.disk.injectFailure({cmd:'plugin:fs|write_text_file',match:'Azuro.mbah'});
  assert.equal(await c.saveAs(),null);assert.deepEqual(c.store.project,before);
  assert.equal(await c.disk.exists(source),true);assert.equal(await c.disk.exists(`${c.disk.workspace}/voix-generees/Azuro`),false);
  assert.deepEqual(c.library.current,[source]);assert.deepEqual(c.store.readMediaTags(),{[source]:['voix']});
  assert.match(presentStoredError(c.errors.at(-1).message),/L’enregistrement a échoué/);assert.match(c.errors.at(-1).technicalDetail,/panne injectée/);
  assert.equal(await c.saveAs(),c.target);assert.equal(c.store.project.storage.provisional,false);
}));

test('autosave and author typing do not name folders; busy producer defers until next Ctrl+S',async()=>withProject(async(c)=>{
  const source=await c.media();c.store.updateRootMedia('rootAudio',source);c.store.setSavePath(c.target);c.store.updateProjectName('Azuro');c.render();
  assert.equal((await c.saves.handleSave({silent:true})).status,'saved');c.render();
  assert.equal(c.store.project.storage.provisional,true);assert.equal(await c.disk.exists(source),true);
  assert.equal(c.disk.countCalls('rename_project_folder'),0);
  const producer=beginProjectMediaOutput({root:c.disk.workspace,storage:c.store.project.storage,ephemeral:false});
  await producer.arguments();assert.equal(await c.saves.handleSave(),c.target);c.render();
  assert.equal(c.store.project.storage.provisional,true);assert.equal(await c.disk.exists(source),true);
  producer.release();assert.equal(await c.saves.handleSave(),c.target);c.render();assert.equal(c.store.project.storage.provisional,false);
  assert.equal(await c.disk.exists(source),false);
}));

test('ephemeral promotion copies media straight to final category folders and persists storage',async()=>withProject(async(c)=>{
  const voice=await c.media();const image=await c.media('images-generees','image.png');const micro=await c.media('enregistrements','record.webm');
  c.store.updateRootMedia('rootAudio',voice);c.store.updateRootMedia('rootImage',image);c.store.addStory(null,micro,{name:'Micro'});c.store.updateProjectName('Azuro');c.store.addMediaTag(voice,'voix');c.library.current=[voice];c.render();
  assert.equal(await c.disk.exists(`${c.disk.workspace}/voix-generees`),false);
  assert.equal(await c.saveAs(),c.target);
  for(const [category,name] of [['voix-generees','sound.mp3'],['images-generees','image.png'],['enregistrements','record.webm']]) {
    assert.equal(await c.disk.exists(`${c.disk.workspace}/${category}/Azuro/${name}`),true);
    assert.equal(await c.disk.exists(`${c.disk.workspace}/${category}/Projet sans titre`),false);
  }
  const body=JSON.parse(await fs.readFile(c.target,'utf8'));assert.equal(body.storage.provisional,false);assert.equal(body.storage.folder,'Azuro');
  assert.deepEqual(portableTags(c.store.readMediaTags()),{[`${c.disk.workspace}/voix-generees/Azuro/sound.mp3`]:['voix']});
  assert.ok(!Object.keys(body.mediaTags).some(path=>path.includes('/session/')));
},{ephemeral:true}));


test('session promotion copies an edited take whose deleted original is cited by its sidecar, without the sidecar',async()=>withProject(async(c)=>{
  const take=await c.media('enregistrements','take.wav');
  const edited=await c.media('fichiers-importes','take.mp3');
  const sidecar=`${c.session.dir}/fichiers-importes/.story-studio-audio-edits/take.mp3.edit.json`;
  await fs.mkdir(`${c.session.dir}/fichiers-importes/.story-studio-audio-edits`,{recursive:true});
  await fs.writeFile(sidecar,JSON.stringify({original_path:take,mode:'convert'}));
  await fs.rm(take);
  c.store.updateRootMedia('rootAudio',edited);c.store.updateProjectName('Azuro');c.render();
  assert.equal(await c.saveAs(),c.target);assert.deepEqual(c.errors,[]);
  const target=`${c.disk.workspace}/fichiers-importes/Azuro/take.mp3`;
  assert.equal(c.store.project.rootAudio,normalizeWindowsPath(target));assert.equal(await c.disk.exists(target),true);
  assert.equal(await c.disk.exists(`${c.disk.workspace}/fichiers-importes/Azuro/.story-studio-audio-edits`),false);
  assert.equal(c.store.project.storage.provisional,false);
  assert.equal(normalizeWindowsPath(JSON.parse(await fs.readFile(c.target,'utf8')).rootAudio),normalizeWindowsPath(target));
},{ephemeral:true}));

test('cancelling the first manual save leaves the provisional folders and descriptor untouched', async () => withProject(async (c) => {
  const source = await c.media();
  c.store.updateRootMedia('rootAudio', source);
  c.store.updateProjectName('Azuro');
  c.render();
  const before = structuredClone(c.store.project);
  c.disk.answerSave(null);
  assert.equal(await c.saves.handleSaveProjectAs(), null);
  c.render();
  assert.deepEqual(c.store.project, before);
  assert.equal(await c.disk.exists(source), true);
  assert.equal(c.disk.countCalls('rename_project_folder'), 0);
}));


test('ephemeral promotion succeeds with a missing library sound and no incomplete transfer error', async () => withProject(async (c) => {
  const missing = c.disk.dir('imports', 'deleted.wav');
  c.library.current = [missing];
  c.store.updateProjectName('Azuro');
  c.render();
  assert.equal(await c.saveAs(), c.target);
  assert.equal(c.disk.countCalls('copy_project_media'), 0);
  assert.deepEqual(c.errors, []);
  assert.deepEqual(c.copyFailures, []);
  assert.equal(c.triageRequest, null);
  assert.equal(c.promotions.length, 1);
  assert.equal(c.promotions[0].promote, true);
  assert.equal(c.store.project.storage.provisional, false);
  assert.equal((await loadProjectFromPath(c.target)).data.storage.provisional, false);
}, { ephemeral: true, useTriage: true }));

test('premier enregistrement raté puis réussi : Médias et l’arbre gardent les mêmes fichiers, copiés une seule fois', async () => withProject(async (c) => {
  const used = await c.media('voix-generees', 'used.mp3');
  const spare = await c.media('voix-generees', 'spare.mp3');
  c.store.updateRootMedia('rootAudio', used); c.store.updateProjectName('Azuro');
  c.store.addMediaTag(used, 'voix'); c.library.current = [used, spare]; c.render();
  async function saveKeepingSpare() {
    const saving = c.saveAs();
    const deadline = Date.now() + 3000;
    while (!c.triageRequest && Date.now() < deadline) { await new Promise(resolve => setImmediate(resolve)); c.render(); }
    c.triageRequest.resolve({ keptPaths: [spare] });
    const saved = await saving;
    c.render();
    return saved;
  }
  const folder = `${c.disk.workspace}/voix-generees/Azuro`;
  const sounds = async () => (await fs.readdir(folder)).filter((name) => name.endsWith('.mp3')).sort();
  c.disk.injectFailure({ cmd: 'plugin:fs|write_text_file', match: 'Azuro.mbah' });
  assert.equal(await saveKeepingSpare(), null);
  assert.deepEqual(c.library.current, [used, spare]);
  assert.deepEqual(c.store.readMediaTags(), { [used]: ['voix'] });
  assert.equal(portable(c.store.project.rootAudio), portable(used));
  assert.deepEqual(await sounds(), []);
  assert.equal(await saveKeepingSpare(), c.target);
  assert.deepEqual(await sounds(), ['spare.mp3', 'used.mp3']);
  assert.deepEqual(c.library.current.map(portable).sort(), [`${folder}/spare.mp3`, `${folder}/used.mp3`]);
  assert.equal(portable(c.store.project.rootAudio), `${folder}/used.mp3`);
}, { ephemeral: true, useTriage: true }));

for (const inLibrary of [true, false]) test(`App wiring keeps the save token at the first save: unassigned voice in ${inLibrary ? 'library' : 'tags only'} asks what to keep`, async () => withProject(async (c) => {
  const source = await c.media('voix-generees', 'unused.mp3');
  c.store.updateProjectName('Azuro');
  c.store.addMediaTag(source, 'à conserver');
  c.library.current = inLibrary ? [source] : [];
  c.render();
  const storageBefore = structuredClone(c.store.project.storage);
  const saving = c.saveAs();
  const deadline = Date.now() + 3000;
  while (!c.triageRequest && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
    c.render();
  }
  assert.ok(c.triageRequest, 'first save asks what to keep from the captured session');
  assert.deepEqual(c.triageRequest.items.map(item => item.path), [source]);
  c.triageRequest.resolve({ keptPaths: [source] });
  assert.equal(await saving, c.target);
  c.render();
  assert.equal(c.triageRequest, null, 'triage closes after retention');
  const target = `${c.disk.workspace}/voix-generees/Azuro/unused.mp3`;
  assert.equal(c.disk.countCalls('copy_project_media'), 1);
  assert.equal(await c.disk.exists(target), true);
  assert.deepEqual(c.library.current.map(portable), [target]);
  assert.deepEqual(portableTags(c.store.readMediaTags()), { [target]: ['à conserver'] });
  const reopened = await loadProjectFromPath(c.target);
  assert.deepEqual(reopened.mediaLibraryPaths.map(portable), [target]);
  assert.deepEqual(portableTags(reopened.mediaTags), { [target]: ['à conserver'] });
  assert.deepEqual(reopened.data.storage, c.store.project.storage);
  assert.deepEqual(c.copyFailures, [], 'no retry/drop dialogue masks a lost token');
  assert.deepEqual(c.errors, []);
  assert.equal(c.promotions.length, 1);
  assert.equal(c.promotions[0].promote, true);
  assert.equal(c.promotions[0].session, c.session);
  assert.equal(c.promotions[0].workspaceDir, c.disk.workspace);
  assert.equal(c.store.project.storage.workId, storageBefore.workId);
  assert.equal(c.store.project.storage.provisional, false);
  assert.equal(c.store.project.storage.folder, 'Azuro');
}, { ephemeral: true, useTriage: true }));

for (const saveAs of [false, true]) {
  test(`le rangement provisoire transporte les recettes et préserve une collision (${saveAs ? 'Enregistrer sous' : 'enregistrement'})`, async () => withProject(async (c) => {
    const product = await c.media('voix-generees', 'produit.flac');
    const source = await c.media('voix-generees', 'source.flac');
    const colliding = await c.media('voix-generees', 'collision.flac');
    const folder = `${c.disk.workspace}/voix-generees/Azuro`;
    const newProduct = `${folder}/produit.flac`;
    const newSource = `${folder}/source.flac`;
    const occupied = `${folder}/collision.flac`;
    c.store.updateProjectName('Azuro');
    c.store.setAudioRecipes({
      [product]: validAudioRecipe([source]),
      [colliding]: { version: 99, origin: 'provisoire' },
      [occupied]: { version: 99, origin: 'destination' },
    });
    if (!saveAs) c.store.setSavePath(c.target);
    c.render();
    assert.equal(await (saveAs ? c.saveAs() : c.saves.handleSave()), c.target);
    c.render();
    assert.equal(c.disk.countCalls('rename_project_folder'), 1);
    assert.equal(await c.disk.exists(source), false);
    assert.equal(await c.disk.readFile(newProduct), 'media');
    assert.equal(await c.disk.readFile(newSource), 'media');
    assert.equal(await c.disk.readFile(occupied), 'media');

    for (const recipes of [c.store.readAudioRecipes(), (await loadProjectFromPath(c.target)).audioRecipes]) {
      assert.deepEqual(Object.keys(recipes).map(portable).sort(), [newProduct, colliding, occupied].sort());
      const moved = Object.entries(recipes).find(([path]) => portable(path) === newProduct)[1];
      assert.deepEqual(moved.sources.map(({ path }) => portable(path)), [newSource]);
      assert.deepEqual(recipes[colliding], { version: 99, origin: 'provisoire' });
      assert.deepEqual(recipes[occupied], { version: 99, origin: 'destination' });
    }
    assert.equal(c.saved.current, createWorkSnapshot(c.store.project, c.library.current, c.store.readMediaTags(), c.store.readAudioRecipes()));
  }));
}

test('Enregistrer sous éphémère ne propose jamais au tri le produit d’un montage non affecté', async () => withProject(async (c) => {
  const product = await c.media('voix-generees', 'montage.flac');
  const source = await c.disk.writeFile('projet/source.flac', 'source');
  c.store.updateProjectName('Azuro');
  c.store.setAudioRecipes({ [product]: validAudioRecipe([source]) });
  c.render();
  assert.equal(await c.saveAs(), c.target);
  assert.equal(c.triageRequest, null, 'le produit appartient à sa recette : aucun abandon possible par le tri');
  const reopened = await loadProjectFromPath(c.target);
  const [[savedProduct]] = Object.entries(reopened.audioRecipes);
  assert.equal(await c.disk.readFile(savedProduct), 'media');
  assert.deepEqual(c.errors, []);
}, { ephemeral: true, useTriage: true }));

// Remplace l'oracle de la base « conserve la publication d'origine » : le projet change
// pendant le transfert, la publication est périmée.
for (const mode of ['free', 'advanced']) {
  test(`la case Copier les fichiers importés garde la modification concurrente et ne publie pas, en mode ${mode}`, async () => withProject(async (c) => {
    const product = await c.disk.writeFile('externe/produit.flac', 'produit');
    const source = await c.disk.writeFile('externe/source.flac', 'source');
    if (mode === 'free') {
      c.store.updateRootMedia('rootAudio', product);
      c.store.updateProjectName('Azuro');
    } else {
      c.store.loadProject(createAdvancedProject({
        payload: '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}',
        projectName: 'Azuro',
        mediaBindings: [{ assetRef: 'produit.flac', path: product, status: 'resolved' }],
      }));
    }
    c.store.setSavePath(c.target);
    c.render();
    const savedBefore = createWorkSnapshot(c.store.readProject(), [], {}, {});
    c.saved.current = savedBefore;
    c.store.addMediaTag(product, 'montage');
    c.library.current = [product, source];
    const recipes = { [product]: validAudioRecipe([source]) };
    c.store.setAudioRecipes(recipes);
    c.render();
    // Le dialogue du transfert s'ouvre : l'auteur modifie le projet pendant qu'il est ouvert.
    const base = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, ...rest) => {
      if (cmd === 'plugin:dialog|ask') c.store.updateProjectName('Azuro v2');
      return base(cmd, ...rest);
    };
    await c.transfers.handleCopyImportedFilesChange(true);
    c.render();
    const project = c.store.readProject();
    const movedProduct = mode === 'free' ? project.rootAudio : project.authoring.mediaBindings[0].path;
    assert.equal(project.projectName, 'Azuro v2', 'la modification concurrente est gardée');
    assert.notEqual(portable(movedProduct), product, 'avec ses chemins déplacés');
    assert.equal(await c.disk.readFile(movedProduct), 'produit');
    assert.equal(c.saved.current, savedBefore, 'la publication périmée conserve la dernière signature publiée');
    assert.deepEqual(portableTags(c.store.readMediaTags()), { [portable(movedProduct)]: ['montage'] });
    const [[recipeProduct]] = Object.entries(c.store.readAudioRecipes());
    assert.equal(portable(recipeProduct), portable(movedProduct));
    // La sauvegarde automatique suivante écrit la modification et les chemins déplacés.
    const auto = await c.saves.handleSaveProject({ silent: true });
    assert.deepEqual([auto.status, auto.path], ['saved', c.target]);
    await fs.rename(c.disk.dir('externe'), c.disk.dir('debranche'));
    const reopened = await loadProjectFromPath(c.target);
    assert.equal(reopened.data.projectName, 'Azuro v2');
    const reopenedProduct = mode === 'free' ? reopened.data.rootAudio : reopened.data.authoring.mediaBindings[0].path;
    assert.equal(portable(reopenedProduct), portable(movedProduct));
    assert.equal(await c.disk.readFile(reopenedProduct), 'produit');
    assert.deepEqual(portableTags(reopened.mediaTags), portableTags(c.store.readMediaTags()));
    assert.deepEqual(reopened.audioRecipes, c.store.readAudioRecipes());
  }, { confirmTransfer: true }));
}

for (const mode of ['free', 'advanced']) {
  test(`la case Copier les fichiers importés survit à l’autosave en mode ${mode}`, async () => withProject(async (c) => {
    const product = await c.disk.writeFile('externe/produit.flac', 'produit');
    const source = await c.disk.writeFile('externe/source.flac', 'source');
    if (mode === 'free') {
      c.store.updateRootMedia('rootAudio', product);
      c.store.updateProjectName('Azuro');
    } else {
      c.store.loadProject(createAdvancedProject({
        payload: '{"payloadVersion":1,"document":{"stageNodes":[],"actionNodes":[]},"context":{}}',
        projectName: 'Azuro',
        mediaBindings: [{ assetRef: 'produit.flac', path: product, status: 'resolved' }],
      }));
    }
    c.store.setSavePath(c.target);
    c.render();
    c.store.addMediaTag(product, 'montage');
    c.library.current = [product, source];
    const recipes = { [product]: validAudioRecipe([source]) };
    c.store.setAudioRecipes(recipes);
    c.render();
    await c.transfers.handleCopyImportedFilesChange(true);
    c.render();
    const immediate = await loadProjectFromPath(c.target);
    assert.deepEqual(portableTags(immediate.mediaTags), portableTags(c.store.readMediaTags()));
    const auto = await c.saves.handleSaveProject({ silent: true });
    assert.deepEqual([auto.status, auto.path], ['saved', c.target]);
    await fs.rename(c.disk.dir('externe'), c.disk.dir('debranche'));
    const reopened = await loadProjectFromPath(c.target);
    const savedProduct = mode === 'free' ? reopened.data.rootAudio : reopened.data.authoring.mediaBindings[0].path;
    assert.notEqual(portable(savedProduct), product);
    assert.equal(await c.disk.readFile(savedProduct), 'produit');
    assert.deepEqual(portableTags(c.store.readMediaTags()), { [portable(savedProduct)]: ['montage'] });
    assert.deepEqual(portableTags(reopened.mediaTags), portableTags(c.store.readMediaTags()));
    assert.deepEqual(c.store.readAudioRecipes(), reopened.audioRecipes);
    const [[recipeProduct, savedRecipe]] = Object.entries(reopened.audioRecipes);
    assert.equal(portable(recipeProduct), portable(savedProduct));
    assert.equal(savedRecipe.sources.length, 1);
    assert.notEqual(portable(savedRecipe.sources[0].path), source);
    assert.equal(await c.disk.readFile(savedRecipe.sources[0].path), 'source');
    assert.deepEqual(new Set(reopened.mediaLibraryPaths.map(portable)), new Set([savedProduct, savedRecipe.sources[0].path].map(portable)));
    assert.deepEqual(c.library.current.map(portable).sort(), reopened.mediaLibraryPaths.map(portable).sort());
    assert.equal(c.saved.current, createWorkSnapshot(c.store.readProject(), c.library.current, c.store.readMediaTags(), c.store.readAudioRecipes()));
    assert.equal(c.disk.countCalls('copy_project_media'), 2, 'le produit et sa source sont transférés');
    assert.deepEqual(c.errors, []);
  }, { confirmTransfer: true }));
}

test('Enregistrer sous copie les dépendances de la recette une seule fois dans la destination', async () => withProject(async (c) => {
  const original = await c.disk.writeFile('ancien/original.mbah', '{}');
  const product = await c.disk.writeFile('ancien/produit.flac', 'produit');
  const source = await c.disk.writeFile('ancien/source.wav', 'source');
  const backup = await c.disk.writeFile('ancien/source.original.wav', 'sauvegarde');
  await c.disk.writeFile('ancien/.story-studio-audio-edits/source.wav.edit.json', JSON.stringify({ original_path: backup }));
  c.store.setSavePath(original);
  c.store.updateRootMedia('rootAudio', product);
  c.store.setAudioRecipes({ [product]: validAudioRecipe([source], [backup]) });
  c.render();
  assert.equal(await c.saveAs(), c.target);
  assert.equal(c.disk.countCalls('plugin:dialog|ask'), 0);
  await fs.rename(c.disk.dir('ancien'), c.disk.dir('débranché'));
  const { data, audioRecipes } = await loadProjectFromPath(c.target);
  const [[savedProduct, savedRecipe]] = Object.entries(audioRecipes);
  assert.equal(portable(data.rootAudio), portable(savedProduct));
  assert.equal(await c.disk.readFile(savedProduct), 'produit');
  assert.equal(await c.disk.readFile(savedRecipe.sources[0].path), 'source');
  assert.equal(await c.disk.readFile(savedRecipe.backups[0]), 'sauvegarde');
  // Même copie que le transfert : le sidecar suit la source dans l'emplacement de travail.
  const copiedSource = portable(savedRecipe.sources[0].path);
  const sidecar = JSON.parse(await c.disk.readFile(`${copiedSource.slice(0, copiedSource.lastIndexOf('/'))}/.story-studio-audio-edits/source.wav.edit.json`));
  assert.equal(portable(sidecar.original_path), portable(savedRecipe.backups[0]));
  assert.equal(await c.disk.readFile(sidecar.original_path), 'sauvegarde');
  assert.equal(c.disk.countCalls('copy_project_media'), 2, 'la copie audio inclut son original');
  assert.deepEqual(c.errors, []);
}));

test('le premier enregistrement laisse en place les sources de recette rangées ailleurs, toujours référencées', async () => withProject(async (c) => {
  const product = await c.disk.writeFile('externe/produit.flac', 'produit');
  const source = await c.disk.writeFile('externe/source.wav', 'source');
  const extra = await c.disk.writeFile('externe/autre.wav', 'hors montage');
  c.store.updateRootMedia('rootAudio', product);
  c.store.addStory(null, extra);
  c.store.setAudioRecipes({ [product]: validAudioRecipe([source]) });
  c.render();
  assert.equal(c.store.savePath, null);
  c.disk.answerSave(c.target);
  assert.equal(await c.saves.handleSaveProject(), c.target);
  assert.equal(c.disk.countCalls('plugin:dialog|ask'), 1);
  // Comme tout import : l'original reste où il est, aucune copie n'est faite.
  assert.deepEqual(await fs.readdir(c.disk.dir('workspace')).catch(() => []), []);
  const { data, audioRecipes } = await loadProjectFromPath(c.target);
  assert.equal(portable(data.rootAudio), product);
  assert.equal(portable(Object.values(audioRecipes)[0].sources[0].path), source);
  assert.equal(await c.disk.readFile(source), 'source');
  assert.equal(portable(data.rootEntries[0].audio), extra);
}));

test('le premier enregistrement emporte les sources de recette venues d’une session temporaire', async () => withProject(async (c) => {
  const product = await c.disk.writeFile('session/produit.flac', 'produit');
  const source = await c.disk.writeFile('session/source.wav', 'source');
  c.store.updateRootMedia('rootAudio', product);
  c.store.setAudioRecipes({ [product]: validAudioRecipe([source]) });
  c.render();
  c.disk.answerSave(c.target);
  assert.equal(await c.saves.handleSaveProject(), c.target);
  await fs.rename(c.disk.dir('session'), c.disk.dir('debranche'));
  const { data, audioRecipes } = await loadProjectFromPath(c.target);
  assert.equal(await c.disk.readFile(data.rootAudio), 'produit');
  const sourcePath = Object.values(audioRecipes)[0].sources[0].path;
  assert.equal(await c.disk.readFile(sourcePath), 'source');
  assert.notEqual(portable(sourcePath), source);
}));

test('a save rewritten after a media transfer keeps tags, reserve sounds and audio edits', () => withProject(async c => {
  const sound = await c.disk.writeFile('ext/son.wav', 'son');
  const reserve = await c.disk.writeFile('ext/pluie.wav', 'pluie');
  c.store.updateRootMedia('rootAudio', sound);
  c.store.setSavePath(c.target);
  c.store.addMediaTag(sound, 'voix');
  c.store.setAudioRecipes({ [sound]: validAudioRecipe() });
  c.library.current = [sound, reserve];
  c.render();
  assert.equal(await c.saves.handleSaveProject({ quiet: true }), c.target);
  const saved = await loadProjectFromPath(c.target);
  const copied = portable(saved.data.rootAudio);
  assert.notEqual(copied, portable(sound));
  assert.deepEqual(portableTags(saved.mediaTags)[copied], ['voix']);
  assert.deepEqual(portableTags(saved.audioRecipes)[copied], validAudioRecipe());
  const copiedReserve = saved.mediaLibraryPaths.find((path) => path.endsWith('pluie.wav'));
  assert.ok(copiedReserve && portable(copiedReserve) !== portable(reserve));
  assert.equal(await c.disk.readFile(copiedReserve), 'pluie');
}, { confirmTransfer: true }));
