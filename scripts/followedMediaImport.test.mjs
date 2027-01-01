import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'rolldown/experimental';
import { runner } from './reactHookDriver.mjs';
import { sameSubscriptionSource, setProjectSubscriptionLookup } from '../src/store/mediaSubscriptionSource.js';

let calls = [];
globalThis.__followedImportInvoke = async (command) => {
  calls.push(command);
  return { title: 'Source', episodes: [], videos: [], hasNext: false };
};
const moduleUrl = (source) => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@tauri-apps/api/core') return { url: moduleUrl('export const invoke = (...args) => globalThis.__followedImportInvoke(...args);'), shortCircuit: true };
    if (specifier === '@tauri-apps/api/event') return { url: moduleUrl('export const listen = async () => () => {};'), shortCircuit: true };
    if (specifier === 'react/jsx-runtime') return { url: moduleUrl('export const Fragment = "fragment"; export const jsx = (type, props) => ({type, props}); export const jsxs = jsx;'), shortCircuit: true };
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of ['.js', '.jsx', '/index.js']) {
        const url = base.href + suffix;
        if (existsSync(fileURLToPath(url))) return next(url, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith('/appPictograms.js')) return { format: 'module', shortCircuit: true, source: 'export const appPictogramCatalog = () => ({ ensureNames() {} }); export const appPictogramListSuggestions = () => [{}];' };
    if (url.endsWith('/AppModalPortal.jsx')) return { format: 'module', shortCircuit: true, source: 'export const AppModalPortal = ({children}) => children;' };
    if (url.endsWith('/useMessageLanguage.js')) return { format: 'module', shortCircuit: true, source: 'export const useMessageLanguage = () => {};' };
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
    if (url.endsWith('.jsx')) {
      const path = fileURLToPath(url);
      return { format: 'module', shortCircuit: true, source: transformSync(path, readFileSync(path, 'utf8'), { jsx: { runtime: 'automatic' } }).code };
    }
    return next(url, context);
  },
});

const { buildProjectIndex } = await import('../src/store/projectModel/index.js');
const { selectedMediaMenuId } = await import('../src/store/mediaToolSurface.js');
const { Select } = await import('../src/components/common/Select.jsx');
const folder = (id, name, ...children) => ({ id, type: 'menu', name, children });
const projectIndex = buildProjectIndex({ rootEntries: [
  folder('a', 'Jour', folder('b', 'Contes', { type: 'story', id: 's' })),
  folder('c', 'Soir', folder('d', 'Contes'), folder('e', 'Contes')),
] });

test('Destination proposée selon la sélection dans l’arbre', () => {
  for (const [id, expected] of [['a', 'a'], ['s', 'b'], ['root', null], ['absent', null], [null, null]]) {
    assert.equal(selectedMediaMenuId(projectIndex, id), expected);
  }
});

const { useSubscriptionFollow } = await import('../src/components/MediaSubscriptions/useSubscriptionFollow.js');
const { PodcastImportFunnel } = await import('../src/components/PodcastImport/PodcastImportFunnel.jsx');
const { PodcastImportModal } = await import('../src/components/PodcastImport/PodcastImportModal.jsx');
const { YoutubeImportFunnel } = await import('../src/components/YoutubeImport/YoutubeImportFunnel.jsx');
const { KEYS, write } = await import('../src/store/persistentSettings.js');
globalThis.window = { localStorage: { getItem: () => 'true', setItem() {} } };
write(KEYS.YOUTUBE_CGU_ACCEPTED, 'true');

function elements(node) {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node?.props) return [];
  // Déplier seulement les composants sans hooks utiles à ces interactions.
  if (typeof node.type === 'function' && ['PodcastResults', 'FollowedSourceNotice', 'FollowedSourceChoices', 'AppModalPortal'].includes(node.type.name)) return elements(node.type(node.props));
  return [node, ...elements(node.props.children)];
}

for (const source of ['podcast', 'youtube']) {
  const Component = source === 'podcast' ? PodcastImportModal : YoutubeImportFunnel;
  const id = source === 'podcast' ? 'podcast-url-input' : 'youtube-funnel-url';
  const url = source === 'podcast' ? 'https://example.com/feed' : 'https://www.youtube.com/playlist?list=PL1';
  const config = { id: 'one', source, url, title: 'Ma source', state: 'active' };
  for (const Screen of source === 'podcast' ? [PodcastImportModal, PodcastImportFunnel] : [YoutubeImportFunnel]) {
    test(`${Screen.name} filters accented titles`, async t => {
      const invoke = globalThis.__followedImportInvoke;
      t.after(() => { globalThis.__followedImportInvoke = invoke; });
      const items = ['Épisode de L’Île', 'Forêt'].map((title, i) => ({ id: String(i), title, audioUrl: url }));
      globalThis.__followedImportInvoke = async () => ({ title: 'Source', episodes: items, videos: items, hasNext: false });
      const initialSource = { source, url };
      const host = runner(() => Screen({ mode: 'editor', initialSource, onClose() {}, onImport() {} }));
      t.after(() => host.unmount());
      host.render();
      host.flush();
      await new Promise(resolve => setImmediate(resolve));
      const render = () => elements(host.render());
      const titles = () => render().filter(n => n.props.className?.endsWith('-row-name')).map(n => n.props.title);
      assert.deepEqual(titles(), items.map(item => item.title));
      render().find(n => n.type === 'input' && n.props.type === 'text').props.onChange({ target: { value: "episode de l'ile" } });
      assert.deepEqual(titles(), [items[0].title]);
    });
  }
  const checkbox = (nodes) => nodes.filter((n) => n.type === 'input' && n.props.type === 'checkbox');
  const input = (nodes) => nodes.find((n) => n.props.id === id);
  function mount(sources, props = {}) {
    const release = setProjectSubscriptionLookup((kind, value) => {
      const found = sources.find((s) => sameSubscriptionSource(s, { source: kind, url: value }));
      return found ? { subscriptionId: found.id, state: found.state, targetMenuId: found.targetMenuId } : null;
    }, (kind) => sources.filter((s) => s.source === kind));
    const host = runner(() => Component({ mode: 'editor', onClose() {}, onImport() {}, ...props }));
    calls = [];
    const render = () => {
      const tree = host.render();
      return elements([tree, tree.props.footer]);
    };
    const nodes = render(); host.flush();
    return { host, nodes, render, dispose() { host.unmount(); release(); } };
  }

  test(source + ' : notification, chemins des dossiers et choix transmis à l’import', async t => {
    const invoke = globalThis.__followedImportInvoke;
    t.after(() => { globalThis.__followedImportInvoke = invoke; });
    const item = { id: 'new', title: 'Forêt', audioUrl: url, audioLanguagesResolved: true, audioLanguages: [],
      chapters: [{ title: 'Début', startSec: 0, endSec: 30 }] };
    globalThis.__followedImportInvoke = async () => ({ title: 'Source', episodes: [item], videos: [item], hasNext: false });
    let submitted;
    const view = mount([{ ...config, targetMenuId: 'd' }], {
      initialSource: { source, url, subscriptionId: config.id, pendingIds: ['new'] },
      projectIndex, defaultMenuId: 'a', onImport(items, list, options) { submitted = options; },
    });
    t.after(() => view.dispose());
    await new Promise(resolve => setImmediate(resolve));
    const select = () => view.render().find(n => n.type === Select).props;
    assert.equal(select().value, 'd');
    assert.deepEqual(select().options.map(o => o.label),
      ['Menu racine', 'Jour', 'Jour › Contes', 'Soir', 'Soir › Contes', 'Soir › Contes (2)']);
    select().onChange(null);
    if (source === 'youtube') {
      await view.host.render().props.footer.props.onPrimary();
      assert.equal(select().value, null);
      assert.equal(submitted, undefined);
      await view.host.render().props.footer.props.onPrimary();
    } else {
      view.render().find(n => n.props['aria-pressed'] != null).props.onClick();
      view.render().find(n => n.props.className?.includes('podcast-btn-primary')).props.onClick();
    }
    assert.equal(submitted.targetMenuId, null);
  });

  test(source + ' : ouverture manuelle avec une longue liste de dossiers', async () => {
    const index = buildProjectIndex({ rootEntries: Array.from({ length: 500 }, (_, i) => folder(String(i), 'Contes')) });
    const view = mount([{ ...config, targetMenuId: '499' }], { projectIndex: index });
    try {
      await view.nodes.find(n => n.type === 'form').props.onSubmit({ preventDefault() {} });
      const field = view.render().find(n => n.type === Select).props;
      assert.equal(field.value, '499');
      assert.equal(field.options.length, 501);
      assert.equal(field.title, 'Contes (500)');
      assert.equal(new Set(field.options.map(option => option.label)).size, 501);
    } finally { view.dispose(); }
  });

  test(source + ' : racine explicite, dossier disparu et contextes sans liste', async () => {
    for (const [targetMenuId, props, expected] of [
      [null, {}, null], ['disparu', {}, 'b'], ['s', {}, 'b'], [undefined, {}, 'b'],
      ['d', { projectIndex: buildProjectIndex({ rootEntries: [] }) }, undefined],
      ['d', { storyImages: false }, undefined], ['d', { toLibrary: true }, undefined],
      ...(source === 'youtube' ? [['d', { mode: 'home' }, undefined]] : []),
    ]) {
      const view = mount([{ ...config, targetMenuId }], { initialSource: { source, url }, projectIndex, defaultMenuId: 'b', ...props });
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(view.render().find(n => n.type === Select)?.props.value, expected);
      } finally { view.dispose(); }
    }
  });

  test(`${source} : un échec total rend la sélection intacte, seul un second clic relance l’import`, async () => {
    const Funnel = source === 'podcast' ? PodcastImportFunnel : YoutubeImportFunnel;
    const item = { id: 'one', title: 'Forêt', audioUrl: url, audioLanguagesResolved: true, audioLanguages: ['en', 'fr'] };
    const invoke = globalThis.__followedImportInvoke;
    let loads = 0;
    globalThis.__followedImportInvoke = async () => {
      loads++;
      return { title: 'Source', episodes: [item], videos: [item], hasNext: false };
    };
    const attempts = [];
    let closed = 0;
    const initialSource = { source, url, enabled: true };
    const onClose = () => { closed++; };
    const host = runner(() => Funnel({
      initialSource, onClose,
      onImport(items, list, { subscriptionRequest, images }) {
        attempts.push({ items, list, subscriptionRequest, images });
        if (attempts.length === 1) throw new Error('Hors ligne');
      },
    }));
    const nodes = () => elements(host.render());
    const primary = () => host.render().props.footer.props.onPrimary();
    const row = () => nodes().find(n => n.props['aria-pressed'] != null);
    const filter = () => nodes().find(n => n.props.type === 'text');
    const images = () => nodes().find(n => n.type.name === 'ImportImagesField').props.images;
    const french = () => nodes().find(n => n.props.value === 'fr');
    try {
      host.render(); host.flush();
      await new Promise(resolve => setImmediate(resolve));
      filter().props.onChange({ target: { value: 'For' } });
      if (source === 'youtube') assert.equal(row().props['aria-pressed'], true);
      else row().props.onClick();
      images().setMode('pictograms');
      host.render(); host.flush();
      await new Promise(resolve => setImmediate(resolve));
      images().saveDraft({ rows: [{ id: item.id, checked: true, proposal: '1f332' }] });
      if (source === 'youtube') {
        await primary();
        french().props.onChange();
      }
      await primary();
      const buttons = nodes().filter(n => n.type === 'button');
      assert.deepEqual(buttons.map(n => n.props.children), ['Revenir à ma sélection', source === 'podcast' ? 'Retour à l’accueil' : 'Fermer']);
      assert.match(buttons[0].props.className, /funnel-btn-primary/);
      assert.equal(buttons[1].props.onClick, onClose);
      buttons[0].props.onClick();
      host.render(); host.flush();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(filter().props.value, 'For');
      assert.equal(row().props['aria-pressed'], true);
      assert.equal(attempts.length, 1);
      assert.equal(closed, 0);
      if (source === 'youtube') {
        await primary();
        assert.equal(french().props.checked, true);
      }
      await primary();
      assert.equal(loads, 1);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0].subscriptionRequest.enabled, true);
      assert.equal(attempts[0].images.keys.get(item.id), '1f332');
      assert.deepEqual(attempts[1], attempts[0]);
      assert.equal(closed, 1);
    } finally { host.unmount(); globalThis.__followedImportInvoke = invoke; }
  });

  test(`${source}: single followed source prefills without loading, replaces checkbox, supports normalized links and preferences`, () => {
    let managed = 0;
    const view = mount([config], { onManageSubscriptions() { managed++; } });
    try {
      assert.equal(input(view.nodes).props.value, url);
      assert.deepEqual(calls, []);
      assert.equal(checkbox(view.nodes).length, 0);
      assert.ok(view.nodes.some((n) => n.props.children === 'Déjà suivi pour ce projet'));
      const manageButton = view.nodes.find((n) => n.type === 'button' && n.props.children === 'Gérer les suivis des médias dans les préférences');
      assert.ok(manageButton, 'complete visible label also provides the accessible name without an arrow');
      manageButton.props.onClick();
      assert.equal(managed, 1);
      input(view.nodes).props.onChange({ target: { value: url + '#fragment' } });
      assert.equal(checkbox(view.render()).length, 0);
      input(view.render()).props.onChange({ target: { value: 'https://example.org/other' } });
      assert.equal(checkbox(view.render()).length, 1);
    } finally { view.dispose(); }
  });

  test(`${source}: multiple sources are titled choices, click fills without loading; paused is followed`, () => {
    const view = mount([config, { ...config, id: 'two', title: 'Autre source', url: url + '/other', state: 'paused' }]);
    try {
      assert.equal(input(view.nodes).props.value, '');
      assert.equal(checkbox(view.nodes).length, 1);
      const list = view.nodes.find((n) => n.type === 'ul');
      assert.ok(view.nodes.some((n) => n.type === 'p' && n.props.id === list.props['aria-labelledby']));
      view.nodes.find((n) => n.type === 'button' && n.props.children === 'Autre source').props.onClick();
      const nodes = view.render();
      assert.equal(input(nodes).props.value, url + '/other');
      assert.equal(checkbox(nodes).length, 0);
      assert.ok(nodes.some((n) => n.props.children === 'Déjà suivi (suspendu) pour ce projet'));
      assert.deepEqual(calls, []);
    } finally { view.dispose(); }
  });

  test(`${source}: no followed source keeps an empty field and checkbox`, () => {
    const view = mount([]);
    try {
      assert.equal(input(view.nodes).props.value, '');
      assert.equal(checkbox(view.nodes).length, 1);
      assert.deepEqual(calls, []);
    } finally { view.dispose(); }
  });

  test(`${source}: explicit load keeps followed source read-only in the episode list`, async () => {
    const view = mount([config]);
    try {
      await view.nodes.find((n) => n.type === 'form').props.onSubmit({ preventDefault() {} });
      const nodes = view.render();
      assert.ok(calls.includes(source === 'podcast' ? 'fetch_podcast_feed' : 'fetch_youtube_list'));
      assert.equal(checkbox(nodes).length, 0);
      assert.ok(nodes.some((n) => n.props.children === 'Déjà suivi pour ce projet'));
    } finally { view.dispose(); }
  });

  test(`${source}: notification initialSource still loads automatically`, async () => {
    const view = mount([config], { initialSource: { ...config, subscriptionId: config.id, pendingIds: ['new'] } });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(calls.includes(source === 'podcast' ? 'fetch_podcast_feed' : 'fetch_youtube_list'));
      const nodes = view.render();
      assert.equal(checkbox(nodes).length, 0);
      assert.ok(nodes.some((n) => n.props.role === 'status' && n.props.children === 'Déjà suivi pour ce projet'));
      assert.equal(nodes.filter((n) => n.type === 'button' && n.props.children === 'Gérer les suivis des médias dans les préférences').length, 0);
    } finally { view.dispose(); }
  });
}

for (const source of ['podcast', 'youtube']) {
  test(source + ': reimport preserves existing subscription identity', () => {
    const release = setProjectSubscriptionLookup(() => ({ subscriptionId: 'existing', state: 'active' }));
    const host = runner(() => useSubscriptionFollow(source, null));
    try {
      host.render().sourceLoaded('https://example.com/source');
      assert.deepEqual(host.render().requestFields(), { enabled: true, enabledTouched: false, subscriptionId: 'existing' });
    } finally { host.unmount(); release(); }
  });
}

const { episodeMeta } = await import('../src/components/PodcastImport/episodeMeta.js');
const { isPodcastAddress } = await import('../src/components/PodcastImport/usePodcastSearch.js');

test('podcast : durées en secondes, durées déjà formatées et métadonnées manquantes', () => {
  for (const [duration, expected] of [['1113', '18:33'], [3723, '1:02:03'], ['0', '0:00'],
    [' 01:02:03 ', '01:02:03'], ['08:09', '08:09'], ['abc', ''], ['x:y', ''], [null, '']]) {
    assert.equal(episodeMeta({ duration }), expected);
  }
  assert.equal(episodeMeta({ duration: 'abc', pubDate: 'invalid', sizeBytes: 1024 }), '1 Ko');
  assert.match(episodeMeta({ duration: '1113', pubDate: '2026-12-23', sizeBytes: 1048576 }), /2026 · 18:33 · 1.0 Mo$/);
});

test('podcast : seuls un schéma ou un point suivi d’une barre sans espace indiquent une adresse', () => {
  for (const value of ['HTTPS://localhost', 'ftp://test', 'feeds.example/show']) assert.ok(isPodcastAddress(value));
  for (const value of ['radio.fr', 'a/b.c', 'radio.fr / enfants', 'Les Odyssées']) assert.ok(!isPodcastAddress(value));
});

for (const Component of [PodcastImportFunnel, PodcastImportModal]) {
  test(Component.name + ' : recherche, flux indisponible, suivi du flux choisi et retour', async (t) => {
    const url = 'https://example.org/rss';
    const source = { source: 'podcast', id: 'one', state: 'active', url, title: 'Été' };
    t.after(setProjectSubscriptionLookup((kind, value) => value === url ? { subscriptionId: 'one', state: 'active' } : null, () => [source]));
    const requests = [];
    const invoke = globalThis.__followedImportInvoke;
    t.after(() => { globalThis.__followedImportInvoke = invoke; });
    globalThis.__followedImportInvoke = async (command, args) => {
      requests.push([command, args]);
      if (command === 'search_podcasts') return [
        { collectionId: 1, collectionName: 'Été', artistName: 'Paul', trackCount: 2, feedUrl: url },
        { collectionId: 2, collectionName: 'Les Odyssées' },
      ];
      return { title: 'Été', episodes: [] };
    };
    const host = runner(() => Component({ onClose() {}, onImport() {} }));
    t.after(() => host.unmount());
    const nodes = () => elements(host.render());
    const input = () => nodes().find(n => n.props.autoFocus);
    const rows = () => elements(nodes().find(n => n.type === 'ul')).filter(n => n.type === 'button');
    const modal = Component === PodcastImportModal;
    nodes(); host.flush();
    assert.equal(input().props.type, 'text');
    const label = () => modal
      ? nodes().find(n => n.props.className === 'podcast-btn podcast-btn-primary').props.children.at(-1)
      : host.render().props.footer.props.primaryLabel;
    input().props.onChange({ target: { value: 'feeds.example/show' } });
    assert.equal(label(), 'Charger les épisodes');
    input().props.onChange({ target: { value: '  Été ' } });
    assert.ok(!nodes().some(n => n.props.children === 'Déjà suivi pour ce projet'));
    assert.equal(label(), 'Chercher');
    if (modal) await nodes().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} });
    else await host.render().props.footer.props.onPrimary();
    assert.equal(requests[0][0], 'search_podcasts');
    assert.equal(requests[0][1].term, 'Été');
    assert.ok(nodes().find(n => n.type === 'ul').props['aria-label']);
    assert.equal(rows().length, 2);
    assert.ok(nodes().some(n => n.props.children === 'Paul · 2 épisodes'));
    assert.equal(rows()[1].props.disabled, true);
    assert.ok(nodes().some(n => String(n.props.children).includes('ne permet pas de télécharger')));
    await rows()[0].props.onClick();
    assert.equal(requests[1][0], 'fetch_podcast_feed');
    assert.equal(requests[1][1].url, url);
    if (modal) {
      assert.ok(nodes().some(n => n.props.children === 'Déjà suivi pour ce projet'));
      nodes().find(n => n.props.children === 'Retour').props.onClick();
    } else {
      assert.equal(nodes().find(n => n.props.type === 'checkbox').props.checked, true);
      host.render().props.footer.props.onBack();
    }
    assert.equal(input().props.value, '  Été ');
    assert.equal(rows().length, 2);
    input().props.onChange({ target: { value: 'autre' } });
    assert.equal(rows().length, 0);
    assert.equal(nodes().find(n => n.props.type === 'checkbox').props.checked, false);
    input().props.onChange({ target: { value: ' https://example.org/other ' } });
    await nodes().find(n => n.type === 'form').props.onSubmit();
    assert.equal(requests[2][0], 'fetch_podcast_feed');
    assert.equal(requests[2][1].url, 'https://example.org/other');
  });
}

test('podcast : pays, recherche en cours, réponse dépassée, liste vide et erreur', async (t) => {
  const { default: i18n } = await import('i18next');
  const language = i18n.language;
  const invoke = globalThis.__followedImportInvoke;
  const pending = [];
  globalThis.__followedImportInvoke = (_, args) => new Promise((resolve, reject) => pending.push({ ...args, resolve, reject }));
  const host = runner(() => PodcastImportModal({}));
  t.after(() => { host.unmount(); globalThis.__followedImportInvoke = invoke; i18n.language = language; });
  const nodes = () => elements(host.render());
  const status = () => nodes().find(n => n.props.role === 'status').props.children;
  function search(language) {
    i18n.language = language;
    nodes().find(n => n.props.autoFocus).props.onChange({ target: { value: language } });
    return nodes().find(n => n.type === 'form').props.onSubmit();
  }
  const first = search('fr');
  const second = search('it');
  pending[0].resolve([{ collectionId: 7 }]);
  await first;
  assert.equal(status(), 'Chargement…');
  pending[1].resolve([]);
  await second;
  assert.match(status(), /Vérifie l’orthographe/);
  const third = search('en');
  pending[2].reject('Hors ligne');
  await third;
  assert.ok(nodes().some(n => n.props.role === 'alert'));
  assert.deepEqual(pending.map(p => p.country), ['fr', 'it', 'us']);
});

const youtubeChapters = [
  { title: '', startSec: 0, endSec: 25 },
  { title: 'Jingle', startSec: 25, endSec: 39 },
  { title: 'Conte', startSec: 39, endSec: 54 },
];

for (const mode of ['simple', 'graph', 'pack']) {
  test(`YouTube ${mode} : chapitres avant la langue sauf en projet simple, une seule analyse`, async () => {
    const saved = globalThis.__followedImportInvoke;
    const commands = [];
    const url = 'https://www.youtube.com/watch?v=one';
    const initialSource = { source: 'youtube', url };
    const video = { id: 'one', title: 'Contes', audioUrl: url };
    const resolved = mode !== 'pack';
    globalThis.__followedImportInvoke = async command => {
      commands.push(command);
      if (command === 'fetch_youtube_list') {
        return { videos: [resolved ? {
          ...video, chapters: youtubeChapters, audioLanguagesResolved: true, audioLanguages: ['fr', 'en'],
        } : video], hasNext: false };
      }
      return [{ id: video.id, languages: ['fr', 'en'], chapters: youtubeChapters }];
    };
    let imported;
    const host = runner(() => YoutubeImportFunnel({
      initialSource, mode: 'editor', storyImages: mode === 'pack', toLibrary: mode === 'graph',
      onClose() {}, onImport(items) { imported = items; },
    }));
    const primary = () => host.render().props.footer.props.onPrimary();
    const nodes = () => elements(host.render());
    const chapterRows = () => {
      const component = nodes().find(n => n.type.name === 'YoutubeChapterStep');
      return elements(component.type(component.props)).filter(n => n.type === 'button');
    };
    try {
      host.render(); host.flush();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(nodes().find(n => n.props['aria-pressed'] != null).props['aria-pressed'], true);
      await primary();
      if (mode !== 'simple') {
        assert.deepEqual(chapterRows().slice(1).map(n => n.props['aria-pressed']), [false, false, true]);
        assert.equal(chapterRows()[0].props.children, 'Tout cocher');
        chapterRows()[0].props.onClick();
        assert.equal(chapterRows()[0].props.children, 'Tout décocher');
        chapterRows()[2].props.onClick();
        await primary();
        host.render().props.footer.props.onBack();
        assert.deepEqual(chapterRows().slice(1).map(n => n.props['aria-pressed']), [true, false, true]);
        if (mode === 'graph') {
          chapterRows()[0].props.onClick();
          chapterRows()[0].props.onClick();
        }
        await primary();
      }
      nodes().find(n => n.props.value === 'fr').props.onChange();
      await primary();
      assert.equal(imported[0].audioLanguage, 'fr');
      assert.deepEqual(imported[0].selectedChapters, mode === 'pack'
        ? [{ ...youtubeChapters[0], title: 'Début' }, youtubeChapters[2]] : undefined);
      assert.deepEqual(commands, resolved ? ['fetch_youtube_list'] : ['fetch_youtube_list', 'fetch_youtube_audio_languages']);
    } finally { host.unmount(); globalThis.__followedImportInvoke = saved; }
  });
}

test('YouTube : sélection indépendante par occurrence, pas de présélection pour une source paginée', async () => {
  const { initialSelection, chapterGroups, toggleChapters, selectedVideos } = await import('../src/components/YoutubeImport/chapters.js');
  const videos = ['a', 'b'].map(selectionKey => ({ selectionKey, id: 'same', chapters: youtubeChapters }));
  assert.equal(initialSelection({ videos }).size, 0);
  assert.equal(initialSelection({ videos: videos.slice(0, 1), hasNext: true }).size, 0);
  const groups = toggleChapters(chapterGroups(videos, new Map(), true), 'a', 2);
  const result = selectedVideos(videos, groups, c => c.title);
  assert.equal(result[0].selectedChapters, undefined);
  assert.deepEqual(result[1].selectedChapters, [youtubeChapters[2]]);
});

test('YouTube : une vidéo aux chapitres tous trop courts s’importe entière, sans étape de découpe', async () => {
  const { chapterGroups } = await import('../src/components/YoutubeImport/chapters.js');
  const short = { id: 'zoo', title: 'Zoo', chapters: [
    { title: 'Intro', startSec: 0, endSec: 5 }, { title: 'Milieu', startSec: 5, endSec: 17 }, { title: 'Fin', startSec: 17, endSec: 19 },
  ] };
  const long = { id: 'contes', title: 'Contes', chapters: [
    { title: 'Intro', startSec: 0, endSec: 5 }, { title: 'Le loup', startSec: 5, endSec: 200 },
  ] };
  assert.deepEqual(chapterGroups([short], new Map(), true), []);
  const groups = chapterGroups([short, long], new Map(), true);
  assert.deepEqual(groups.map(group => [group.key, group.chapters.map(chapter => chapter.checked)]), [['contes', [false, true]]]);
});
