import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { settleWorkshopVoices, sourceItemOf, workshopVoiceTarget } from '../src/components/AudioWorkshop/workshopAudioInputs.js';

// Micro et voix lancés depuis le panneau Médias de l'atelier ; le son devient un
// fichier de la médiathèque, sélectionné dans le panneau, et s'ouvre dans la source.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

test('§14.6 : la voix demandée par l\'atelier vise la médiathèque du travail ouvert, marquée par son identifiant', () => {
  assert.deepEqual(workshopVoiceTarget(7, 'v1'), { kind: 'mediaLibrary', projectEpoch: 7, workshopVoiceId: 'v1' });
});

test('§14.6 : seules les voix de l\'atelier terminées s\'ouvrent ; une voix en échec quitte l\'attente', () => {
  const jobs = [
    { status: 'done', resultPath: '/w/autre.wav', target: { kind: 'mediaLibrary' } },
    { status: 'done', resultPath: '/w/v1.wav', target: { workshopVoiceId: 'v1' } },
    { status: 'running', target: { workshopVoiceId: 'v2' } },
    { status: 'error', target: { workshopVoiceId: 'v3' } },
    { status: 'done', resultPath: null, target: { workshopVoiceId: 'v4' } },
  ];
  assert.deepEqual(settleWorkshopVoices(jobs, ['v1', 'v2', 'v3', 'v4']), { opened: ['/w/v1.wav'], pending: ['v2', 'v4'] });
  const none = ['v9'];
  assert.equal(settleWorkshopVoices(jobs, none).pending, none);
  assert.deepEqual(settleWorkshopVoices(jobs, []), { opened: [], pending: [] });
  assert.deepEqual(settleWorkshopVoices(null, ['v1']), { opened: [], pending: ['v1'] });
});

test('§14.6 : le son arrivé s\'ouvre dans la source sous son nom de fichier', () => {
  assert.deepEqual(sourceItemOf('C:\\w\\prise 1.wav'), { path: 'C:\\w\\prise 1.wav', name: 'prise 1.wav', kind: 'audio', exists: true });
  assert.equal(sourceItemOf('/w/voix.wav').name, 'voix.wav');
});

test('§14.6 : les boutons micro et voix du panneau sont branchés et le son arrivé s\'ouvre dans la source', () => {
  const panel = read('src/components/AudioWorkshop/WorkshopMediaPanel.jsx');
  assert.match(panel, /tip=\{t\('workshop:media\.record'\)\} disabled=\{!inputs\?\.canRecord\} onClick=\{inputs\?\.record\}/);
  assert.match(panel, /tip=\{t\('workshop:media\.voice'\)\} disabled=\{!inputs\?\.canVoice\} onClick=\{inputs\?\.voice\}/);
  const workshop = read('src/components/AudioWorkshop/AudioWorkshop.jsx');
  assert.match(workshop, /onArrived: \(source\) => \{ setRevealPath\(source\.path\); openInSource\(source\); \}/);
  assert.match(workshop, /suspended: [^\n]*inputs\.open/);
  const hook = read('src/components/AudioWorkshop/useWorkshopAudioInputs.jsx');
  // La prise entre dans la médiathèque (garde d'époque) avant de s'ouvrir dans la source.
  assert.match(hook, /onMediaCreated\?\.\(path, \{ projectEpoch: epoch \}\);[\s\S]{0,40}close\(\);[\s\S]{0,40}arrived\.current\?\.\(sourceItemOf\(path\)\)/);
  // L'époque courante est passée, pour ne pas ouvrir une voix d'un autre projet ; l'époque de l'atelier est figée.
  assert.match(hook, /settleWorkshopVoices\(xttsJobs, pending, readWorkEpoch \? readWorkEpoch\(\) : undefined\)/);
  assert.match(hook, /const \[epoch\] = useState\(\(\) => projectEpoch \?\? readWorkEpoch\?\.\(\) \?\? null\)/);
  // Atelier ouvert depuis un champ : l'époque vient du contexte (la garde de la file IA l'exige).
  assert.match(read('src/hooks/useProjectContextValue.js'), /readWorkEpoch: \(\) => workEpochRef\?\.current \?\? null/);
  assert.match(read('src/App.jsx'), /useProjectContextValue\(\{\n\s+workEpochRef: store\.workEpochRef,/);
});

test('§14.6 : une voix finie après un changement de projet ne s\'ouvre pas dans la source', () => {
  const jobs = [
    { status: 'done', resultPath: 'C:/w/voix/a.wav', target: { workshopVoiceId: 'a', projectEpoch: 1 } },
    { status: 'done', resultPath: 'C:/w/voix/b.wav', target: { workshopVoiceId: 'b', projectEpoch: 2 } },
  ];
  const moved = settleWorkshopVoices(jobs, ['a', 'b'], 2);
  assert.deepEqual(moved.opened, ['C:/w/voix/b.wav']);
  assert.deepEqual(moved.pending, []);
  // Sans époque courante connue, rien n'est filtré (comportement d'avant).
  assert.deepEqual(settleWorkshopVoices(jobs, ['a', 'b']).opened, ['C:/w/voix/a.wav', 'C:/w/voix/b.wav']);
});
