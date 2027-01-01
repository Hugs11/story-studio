import test from 'node:test';
import assert from 'node:assert/strict';
import { runner } from './reactHookDriver.mjs';
import { createDiskHarness } from './tauriDiskHarness.mjs';

const { useMediaImport } = await import('../src/hooks/useMediaImport.js');
const { useProjectStore } = await import('../src/store/projectStore.js');
const { buildProjectIndex, createAdvancedProject } = await import('../src/store/projectModel.js');

const episode = (n, pubDate = `2024-01-0${n}`) => ({
  id: String(n), title: `Episode ${n}`, pubDate,
  audioUrl: `https://example.com/${n}.mp3`, imageUrl: `https://example.com/${n}.jpg`,
});
const story = n => [`Episode ${n}`, `/media/${n}.mp3`, `/media/${n}.jpg`];

async function setup(t, { graph = false, failOnce = null } = {}) {
  const paths = [];
  const acknowledged = [];
  const disk = await createDiskHarness({ commands: {
    download_podcast_media: async ({ url }) => {
      if (url === failOnce) {
        failOnce = null;
        throw new Error('offline');
      }
      return '/media' + new URL(url).pathname;
    },
  } });
  t.after(() => disk.dispose());
  let store, imports, notice;
  const app = runner(() => {
    store = useProjectStore();
    imports = useMediaImport({
      store, projectIndex: buildProjectIndex(store.project),
      workspaceDirRef: { current: disk.workspace },
      runFunnelLanding: (_, land) => land(disk.workspace),
      copyGeneratedMediaToProject: async path => path,
      addPathsToMediaLibrary: added => paths.push(...added),
      setImportNotice: value => { notice = value; }, showErrorDialog: assert.fail,
      subscriptions: { prepareRequest: request => request, applyRequest: (_, ids) => acknowledged.push(...ids) },
    });
  });
  t.after(() => app.unmount());
  app.render();
  store.setProjectType('pack');
  if (graph) store.setProject(createAdvancedProject({ payload: '{}', projectName: 'Graph' }));
  app.render();
  return {
    imports, paths, acknowledged, retry: () => notice.action.run(),
    stories: () => store.readProject().rootEntries.map(entry => [entry.name, entry.audio, entry.itemImage]),
  };
}

test('Podcast retries preserve story order and media in a followed project', async t => {
  const ctx = await setup(t, { failOnce: episode(2).audioUrl });
  const add = ctx.imports.handlePodcastEditorImport;
  await add([episode(5), episode(6)], {});
  const episodes = Object.freeze([4, 3, 2, 1].map(n => episode(n)));
  await add(episodes, { episodes }, { subscriptionRequest: { source: 'podcast', subscriptionId: 'rss' } });
  assert.deepEqual(ctx.stories(), [5, 6, 1, 3, 4].map(story));
  assert.deepEqual(ctx.acknowledged, ['5', '6', '1', '3', '4']);
  await ctx.retry();
  assert.deepEqual(ctx.stories(), [5, 6, 1, 2, 3, 4].map(story));
  assert.equal(ctx.acknowledged.at(-1), '2');
});

test('Home import breaks ties using the full feed direction', async t => {
  const ctx = await setup(t);
  const a = episode(1, 'Mon, 01 Jan 2024 10:00:00 +0000');
  const b = episode(2, 'Mon, 01 Jan 2024 11:00:00 +0100');
  await ctx.imports.handlePodcastFunnelImport([b, a], { episodes: [episode(3), b, a, episode(4, null)] });
  assert.deepEqual(ctx.stories(), [1, 2].map(story));
});

test('Graph import orders a mixed selection by publication date', async t => {
  const ctx = await setup(t, { graph: true });
  const episodes = [3, 1, 2].map(n => episode(n));
  await ctx.imports.handlePodcastEditorImport(episodes, { episodes });
  assert.deepEqual(ctx.paths, [1, 2, 3].flatMap(n => story(n).slice(1)));
});

for (const date of [null, 'unreadable']) {
  test(`Podcast keeps feed order for a selected date of ${date}`, async t => {
    const ctx = await setup(t);
    const episodes = [episode(3), episode(2, date), episode(1)];
    await ctx.imports.handlePodcastEditorImport(episodes, { episodes });
    assert.deepEqual(ctx.stories(), [3, 2, 1].map(story));
  });
}

test('Ties keep feed order without a descending trend', async t => {
  const ctx = await setup(t);
  const tied = [episode(2), episode(3, '2024-01-02')];
  await ctx.imports.handlePodcastEditorImport(tied, { episodes: [episode(1), ...tied] });
  await ctx.imports.handlePodcastEditorImport(tied, { episodes: tied });
  assert.deepEqual(ctx.stories(), [2, 3, 2, 3].map(story));
});
