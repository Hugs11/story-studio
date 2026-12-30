import test from 'node:test';
import assert from 'node:assert/strict';
import './reactHookDriver.mjs';
import { useSharedClipboard } from '../src/hooks/useSharedClipboard.js';
import { audioClipboard, imageClipboard } from '../src/store/fieldClipboard.js';
import { readGraphClipboard, writeGraphClipboard } from '../src/store/advancedAuthoring/graphClipboard.js';
import { relocateHistoryMedia } from '../src/store/relocateHistoryMedia.js';
import { pathKey } from '../src/utils/fileUtils.js';

const store = { relocateHistory() {} };
const audio = 'C:/Session/story.wav';
const image = 'C:/Session/title.png';
const next = 'C:/Saved/story.wav';
const unrelated = '/Other/story.wav';

for (const mode of ['transfer', 'folder move', 'rename']) {
  test(`clipboards follow a ${mode}`, () => {
    const shared = useSharedClipboard();
    shared.current = { entries: [{ type: 'story', id: 's', audio, itemImage: image }], isCut: false };
    audioClipboard.set([audio, unrelated]);
    imageClipboard.set(image);
    writeGraphClipboard({ stages: [{ audio: { assetRef: 'a', file: { path: audio, present: true } },
      image: { assetRef: 'i', file: { path: image, present: true } } }] });
    const targetImage = mode === 'rename' ? image : 'C:/Saved/title.png';
    if (mode === 'folder move') {
      relocateHistoryMedia(store, [], {}, [{ from: 'c:/session', to: 'C:/Saved' }]);
    } else {
      relocateHistoryMedia(store, [[pathKey('\\\\?\\c:\\SESSION\\story.wav'), next], [pathKey(image), targetImage]]);
    }
    const stage = readGraphClipboard().stages[0];
    assert.deepEqual([shared.current.entries[0].audio, shared.current.entries[0].itemImage,
      ...audioClipboard.getEntry().paths, imageClipboard.get(), stage.audio.file.path, stage.image.file.path],
    [next, targetImage, next, unrelated, targetImage, next, targetImage]);
  });
}

test('unrelated clipboards retain their identity', () => {
  const shared = useSharedClipboard();
  const clip = { entries: [{ type: 'story', audio: unrelated }] };
  shared.current = clip;
  audioClipboard.set(unrelated);
  const field = audioClipboard.getEntry();
  const graph = writeGraphClipboard({ stages: [{ audio: { file: { path: unrelated } } }] });
  relocateHistoryMedia(store, [[pathKey('/other/story.wav'), next]]);
  assert.equal(shared.current, clip);
  assert.equal(audioClipboard.getEntry(), field);
  assert.equal(readGraphClipboard(), graph);
});
