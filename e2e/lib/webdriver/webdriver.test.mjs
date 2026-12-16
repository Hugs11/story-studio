import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { installCollector } from './collector.mjs';
import { WebDriverClient } from './client.mjs';
import { WebDriverPage } from './page.mjs';
import { runInNewContext } from 'node:vm';

test('le collecteur précède le premier IPC, conserve réponse, erreur et workspace', async () => {
  const values = new Map(), listeners = {};
  const internals = { callbacks: new Map() };
  let posted = null, delivered = null;
  internals.callbacks.set(42, value => { delivered = value; });
  Object.defineProperty(internals, 'invoke', { value() {} });
  const native = { postMessage(data) { posted = data; } };
  const window = { __TAURI_INTERNALS__: internals, webkit: { messageHandlers: { ipc: native } }, addEventListener: (k, fn) => { listeners[k] = fn; },
    fetch: async url => new Response(url.endsWith('refus') ? 'refus attendu' : '{"ok":true}', { headers: { 'Tauri-Response': url.endsWith('refus') ? 'error' : 'ok' } }) };
  window.ipc = Object.freeze({ postMessage: data => native.postMessage(data) });
  runInNewContext(`(${installCollector})('/tmp/isolé')`, { window, localStorage: { setItem: (k,v) => values.set(k,v) }, console: { log() {}, info() {}, debug() {}, warn() {}, error() {} }, URL, TextDecoder, btoa });
  assert.equal(values.get('storyStudioWorkspaceDir'), '/tmp/isolé');
  assert.equal(values.get('storyStudio.releaseCheckEnabled'), 'false');
  const response = await window.fetch('ipc://localhost/commande', { body: '{"a":1}' });
  assert.deepEqual(await response.json(), { ok: true });
  await window.fetch('ipc://localhost/refus', { body: '{}' });
  assert.equal(window.__E2E_WD_EVENTS__[0].cmd, 'commande');
  assert.equal(window.__E2E_WD_EVENTS__[0].body.a, 1);
  const errorResponse = window.__E2E_WD_EVENTS__.find(entry => entry.kind === 'response');
  assert.equal(errorResponse.cmd, 'refus');
  assert.equal(errorResponse.text, 'refus attendu');
  await window.fetch('ipc://localhost/ecriture', { body: new TextEncoder().encode('{"texte":"écriture é"}') });
  assert.equal(window.__E2E_WD_EVENTS__.find(entry => entry.cmd === 'ecriture').body.texte, 'écriture é');
  const binary = new Uint8Array([255, 254, 0, 1]);
  await window.fetch('ipc://localhost/binaire', { body: binary });
  const stored = window.__E2E_WD_EVENTS__.find(entry => entry.cmd === 'binaire').body;
  assert.equal(stored.encoding, 'base64');
  assert.deepEqual(Buffer.from(stored.data, 'base64'), Buffer.from(binary));

  listeners.unhandledrejection({ reason: new Error('exception attendue') });
  assert.match(window.__E2E_WD_EVENTS__.at(-1).text, /exception attendue/);
  const fallback = JSON.stringify({ cmd: 'repli', payload: { a: 2 }, error: 42 });
  window.ipc.postMessage(fallback);
  assert.equal(posted, fallback);
  internals.callbacks.get(42)('refus du repli');
  assert.equal(delivered, 'refus du repli');
  const [request, refusal, finished] = window.__E2E_WD_EVENTS__.slice(-3);
  assert.equal(request.cmd, 'repli');
  assert.equal(refusal.text, 'refus du repli');
  assert.equal(finished.kind, 'requestfinished');
  assert.equal(finished.id, request.id);
});

test('W3C transporte script, arguments et erreurs, évaluation asynchrone refusée lisiblement', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : null; requests.push({ method: req.method, url: req.url, data });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/slow')) { setTimeout(() => res.end(JSON.stringify({ value: true })), 100); return; }
    if (req.url.endsWith('/execute/async')) res.end(JSON.stringify({ value: { ok: false, error: 'refus IPC attendu' } }));
    else if (req.url.endsWith('/execute/sync')) res.end(JSON.stringify({ value: '[]' }));
    else { res.statusCode = 400; res.end(JSON.stringify({ value: { error: 'invalid argument', message: 'capacité invalide' } })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new WebDriverClient(`http://127.0.0.1:${server.address().port}`); client.session = 'test';
  const page = new WebDriverPage(client);
  await assert.rejects(page.evaluate(async x => x, ['accent é', 1]), /refus IPC attendu/);
  assert.deepEqual(requests[0].data.args, [['accent é', 1]]);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/session/test/execute/async');
  assert.match(requests[0].data.script, /arguments.length-1/);
  await assert.rejects(client.command('POST', '/actions', {}), /invalid argument.*capacité invalide/);
  await assert.rejects(client.command('GET', '/slow', undefined, 10), /WebDriver GET.*slow.*10 ms.*timeout/);
});


test('la relève transporte un gros payload IPC comme JSON et restitue le corps intact', async () => {
  const body = { items: Array.from({ length: 10_000 }, (_, i) => ({ i, texte: 'accent é' })) };
  let received;
  const page = new WebDriverPage({
    async execute(fn) {
      const window = { __E2E_WD_EVENTS__: [{ kind: 'request', cmd: 'probe', at: 1, body }] };
      const result = runInNewContext(`(${fn})()`, { window });
      assert.equal(typeof result, 'string', 'le protocole W3C reçoit une valeur opaque');
      assert.equal(window.__E2E_WD_EVENTS__.length, 0);
      return result;
    },
  });
  page.on('request', request => { received = request.postDataJSON(); });
  await page.drain();
  assert.deepEqual(received, body);
});

test('les fins IPC conservent l’identité entre relèves et distinguent corps, transport et repli', async () => {
  const streams = [];
  const callbacks = new Map([[42, value => value]]);
  const dropped = new Error('transport indisponible');
  const window = {
    __TAURI_INTERNALS__: { invoke() {}, callbacks }, addEventListener() {},
    webkit: { messageHandlers: { ipc: { postMessage() {} } } },
    fetch: async url => {
      if (url.endsWith('/erreur')) throw dropped;
      const body = new ReadableStream({ start(controller) { streams.push(controller); } });
      return new Response(body, { headers: { 'Tauri-Response': 'ok' } });
    },
  };
  runInNewContext(`(${installCollector})()`, { window, localStorage: { setItem() {} }, console: { log() {}, info() {}, debug() {}, warn() {}, error() {} }, URL });
  const page = new WebDriverPage({ execute: async fn => runInNewContext(`(${fn})()`, { window }) });
  const starts = [], finishes = [], failures = [];
  const finished = request => finishes.push(request);
  const failed = request => failures.push(request);
  page.on('request', request => starts.push(request)).on('requestfinished', finished).on('requestfailed', failed);
  const first = await window.fetch('ipc://localhost/même', { body: '{"ordre":1}' });
  const second = await window.fetch('http://ipc.localhost/m%C3%AAme', { body: '{"ordre":2}' });
  await page.drain();
  assert.equal(starts.length, 2);
  assert.equal(starts[0].url(), 'http://ipc.localhost/m%C3%AAme');
  assert.equal(starts[0].postData(), '{"ordre":1}');
  assert.equal(finishes.length, 0, 'les en-têtes seuls ne terminent pas la requête');

  streams[1].enqueue(new TextEncoder().encode('corps intact'));
  streams[1].close();
  assert.equal(await second.text(), 'corps intact');
  for (let i = 0; i < 20 && !window.__E2E_WD_EVENTS__.length; i++) await setImmediate();
  await page.drain();
  assert.equal(finishes.length, 1);
  assert.strictEqual(finishes[0], starts[1]);

  await assert.rejects(window.fetch('ipc://localhost/erreur'), error => error === dropped);
  window.webkit.messageHandlers.ipc.postMessage(JSON.stringify({ cmd: 'repli', callback: 42 }));
  await page.drain();
  assert.strictEqual(failures[0], starts[2]);
  assert.equal(finishes.length, 1, 'le repli attend la réponse native');
  assert.equal(callbacks.get(42)('succès natif'), 'succès natif');
  await page.drain();
  assert.equal(finishes.length, 2);
  assert.strictEqual(finishes[1], starts[3]);

  assert.strictEqual(page.off('requestfinished', finished), page);
  streams[0].close();
  await first.text();
  for (let i = 0; i < 20 && !window.__E2E_WD_EVENTS__.length; i++) await setImmediate();
  await page.drain();
  assert.equal(finishes.length, 2);
  assert.equal(page.requests.size, 0);
});

function pageFixture(document, globals = {}) {
  const commands = [];
  const page = new WebDriverPage({
    async execute(fn, args, async = false) {
      const value = await runInNewContext(`(${fn})(...args)`, { args, document, window: {},
        getComputedStyle: () => ({ visibility: 'visible', display: 'block' }), ...globals });
      return async ? { ok: true, value } : value;
    },
    async command(method, path, body) { commands.push({ method, path, body }); },
  });
  return { page, commands };
}

test('les locators de libellé suivent les associations HTML et la priorité ARIA', async () => {
  const field = ({ attrs = {}, labels = [] } = {}) => ({ labels,
    getAttribute: key => attrs[key] ?? null, matches: () => false, ownerDocument: document });
  const label = textContent => ({ matches: () => false, textContent });
  const nodes = [];
  const document = {
    querySelectorAll: selector => selector === '.inspecteur' ? [{ querySelectorAll: () => nodes.slice(1) }] : nodes,
    getElementById: id => ({ a: label('Nom du nœud'), b: label('Inspecteur') })[id] ?? null,
  };
  nodes.push(field({ labels: [label('Nom')] }), field({ labels: [label('Nom   du pack')] }),
    field({ attrs: { 'aria-label': 'Nom', 'aria-labelledby': 'absent' } }),
    field({ attrs: { 'aria-label': 'Ignorer ce nom', 'aria-labelledby': 'a b a' }, labels: [label('Ignorer aussi')] }));
  const { page } = pageFixture(document);
  assert.equal(await page.getByLabel('nom').count(), 4);
  assert.equal(await page.getByLabel('Nom', { exact: true }).count(), 2);
  assert.equal(await page.getByLabel('nom', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('Nom du pack', { exact: true }).count(), 1);
  assert.equal(await page.getByLabel(/inspecteur/i).count(), 1);
  assert.equal(await page.getByLabel('Ignorer').count(), 0);
  assert.equal(await page.getByLabel('Nom', { exact: true }).first().count(), 1);
  assert.equal(await page.locator('.inspecteur').getByLabel('Nom', { exact: true }).count(), 1);
});

test('la fiche du pack expose le pied de page et le séparateur porte son nom ARIA', async () => {
  const element = (tagName, attrs = {}, nested = false) => ({ tagName, closest: selector => (
    nested && selector.includes('section:not([role])') ? {} : null
  ), getAttribute: key => attrs[key] ?? null, getClientRects: () => [1] });
  const footer = element('FOOTER');
  footer.querySelectorAll = () => [{ ...element('BUTTON'), textContent: 'Appliquer' }];
  const { page } = pageFixture({ getElementById: () => null, querySelectorAll(selector) {
    if (selector === 'footer, [role="contentinfo"]') return [footer, element('FOOTER', {}, true)];
    if (selector === 'hr, [role="separator"]') return [element('HR'), element('DIV', {
      role: 'separator', 'aria-label': 'Redimensionner les réglages', 'aria-valuemin': '240',
    })];
    return [];
  } });
  assert.equal(await page.getByRole('contentinfo').count(), 1);
  assert.equal(await page.getByRole('contentinfo').getByRole('button', { name: 'Appliquer', exact: true }).count(), 1);
  assert.equal(await page.getByRole('separator', { name: 'Redimensionner les réglages' }).getAttribute('aria-valuemin'), '240');
});

test('les locators pilotent le focus, la saisie React, le défilement et les lectures DOM', async () => {
  let focused, scrolls = 0;
  const events = [];
  class Input {
    get value() { return this.text; }
    set value(value) { this.text = value; }
    type = 'text';
    text = 'avant';
    getClientRects() { return [1]; }
    matches(selector) { return selector === 'input, textarea, select'; }
    getAttribute() { return null; }
    focus() { focused = this; }
    scrollIntoView() { scrolls++; }
    dispatchEvent(event) { events.push(event); }
    innerText = 'affiché';
    textContent = 'texte brut';
  }
  const input = new Input();
  Object.defineProperty(input, 'value', { set() { throw new Error('setter React utilisé'); }, get() { return this.text; } });
  const { page, commands } = pageFixture({ querySelectorAll: selector => selector === 'input' ? [input] : [] },
    { HTMLInputElement: Input, InputEvent: class { constructor(type, options) { Object.assign(this, { type, ...options }); } } });
  const field = page.locator('input');
  await field.focus();
  assert.strictEqual(focused, input);
  assert.deepEqual(commands, [], 'focus sans clic');
  await field.fill('après');
  assert.equal(await field.inputValue(), 'après');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'input');
  assert.equal(events[0].bubbles, true);
  assert.equal(await field.evaluate(async (el, suffix) => el.value + suffix, '!'), 'après!');
  assert.equal(await field.evaluateAll((elements, n) => elements.length + n, 2), 3);
  assert.deepEqual(Array.from(await field.allInnerTexts()), ['affiché']);
  assert.deepEqual(Array.from(await field.allTextContents()), ['texte brut']);
  assert.equal((await page.locator('.absent').allInnerTexts()).length, 0);
  await field.scrollIntoViewIfNeeded();
  assert.equal(scrolls, 1);
  await field.click({ button: 'right' });
  assert.equal(scrolls, 2);
  const [{ path, body }] = commands;
  assert.equal(path, '/actions');
  const [move, down, up] = body.actions[0].actions;
  assert.strictEqual(move.origin, input);
  assert.deepEqual([down, up], [{ type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }]);
});

test('le clavier saisit les caractères littéraux avec la temporisation W3C', async () => {
  const { page, commands } = pageFixture({});
  await page.keyboard.type('é+', { delay: 45 });
  assert.equal(commands[0].path, '/actions');
  assert.deepEqual(commands[0].body.actions[0].actions, [
    { type: 'keyDown', value: 'é' }, { type: 'keyUp', value: 'é' }, { type: 'pause', duration: 45 },
    { type: 'keyDown', value: '+' }, { type: 'keyUp', value: '+' }, { type: 'pause', duration: 45 },
  ]);
});
