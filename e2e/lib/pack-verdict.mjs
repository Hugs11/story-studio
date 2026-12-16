import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readbackPack } from './oracles.mjs';
import { luniiqtVerdict } from '../luniiqt/luniiqt.mjs';
import { extractArchive } from './audio-oracles.mjs';

// H3 : toneTimeline(verdict.stories['nom de l’écran'], { freqs }).
export async function packVerdict(page, zipPath, outDir, {
  readback = readbackPack, luniiqt = luniiqtVerdict, extract = extractArchive,
} = {}) {
  const readbackResult = await readback(page, zipPath, join(outDir, 'readback'));
  const luniiqtResult = await luniiqt(zipPath);
  const extractedDir = resolve(outDir, 'extracted');
  await extract(zipPath, extractedDir);
  const story = JSON.parse(readFileSync(join(extractedDir, 'story.json'), 'utf8'));
  const stories = Object.create(null);
  const names = new Set();
  for (const stage of story.stageNodes) {
    if (!stage.name) continue;
    if (names.has(stage.name)) {
      throw Object.assign(new Error(`Nom d’écran en double : ${stage.name}`), { name: 'PackStoryNameAmbiguousError' });
    }
    names.add(stage.name);
    if (stage.audio) stories[stage.name] = join(extractedDir, 'assets', stage.audio);
  }
  return {
    ok: readbackResult.ok === true && luniiqtResult.ok === true,
    readback: readbackResult, luniiqt: luniiqtResult, stories,
  };
}
