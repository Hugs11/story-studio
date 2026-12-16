import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Le découpeur de la 0.9.13 est retiré : l'atelier audio le remplace. Le service Rust
// `split.rs` reste jusqu'au retrait de l'ancien éditeur (6-6), sans commande ni appelant d'interface.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REMOVED = ['AudioSplitterModal', 'split_audio_segments', 'media:splitter.', 'onOpenSplitter', 'openAudioSplitter', 'AudioEditorModal', 'preview_audio_edit', 'apply_audio_edit', 'commit_audio_preview', 'discard_audio_preview', 'audio_edit_info'];

function filesUnder(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

test('plus aucune trace du découpeur dans src/, les commandes Tauri et lib.rs', () => {
  const files = [
    ...filesUnder(join(ROOT, 'src')),
    ...filesUnder(join(ROOT, 'src-tauri/src/commands')),
    join(ROOT, 'src-tauri/src/lib.rs'),
  ].filter((file) => /\.(js|jsx|mjs|css|json|rs)$/.test(file));
  assert.ok(files.length > 100);
  const found = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const word of REMOVED) if (text.includes(word)) found.push(`${file.slice(ROOT.length + 1)} : ${word}`);
  }
  assert.deepEqual(found, []);
  assert.equal(existsSync(join(ROOT, 'src/components/AudioSplitterModal')), false);
  assert.equal(existsSync(join(ROOT, 'src/components/AudioEditorModal')), false);
  assert.equal(existsSync(join(ROOT, 'src-tauri/src/services/project_files/audio/split.rs')), false);
});

test('les quatre gestes ouvrent l\'atelier : un seul libellé de catalogue, plus de « Découper »', () => {
  const sources = [
    'src/components/MediaExplorer/MediaTile.jsx',
    'src/components/MediaExplorer/MediaPopover.jsx',
    'src/components/TreePanel/treeContextMenuActions.jsx',
    'src/components/diagram/diagram/diagramContextMenu.jsx',
  ];
  for (const file of sources) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    assert.match(text, /workshop:entry\.extracts/, file);
    assert.doesNotMatch(text, /audio\.split/, file);
  }
  // Le circuit de demande d'outil garde son identifiant interne.
  assert.match(readFileSync(join(ROOT, 'src/components/TreePanel/treeContextMenuActions.jsx'), 'utf8'), /tool: 'split'/);
  assert.match(readFileSync(join(ROOT, 'src/components/diagram/diagram/diagramContextMenu.jsx'), 'utf8'), /tool: 'split'/);
});

test('l\'atelier n\'emploie aucune mutation du projet ni WaveSurfer', () => {
  const directory = join(ROOT, 'src/components/AudioWorkshop');
  for (const file of filesUnder(directory).filter((path) => /\.(js|jsx)$/.test(path))) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /wavesurfer/i, file);
    assert.doesNotMatch(text, /onUpdateMedia|onUpdateItem|onUpdateMenu|updateProject|setProject/, file);
  }
});
