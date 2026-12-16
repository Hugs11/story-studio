import { writeFileSync } from 'node:fs';
import { pattern, resolveElements } from './selectors.mjs';
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const sleep = ms => new Promise(done => setTimeout(done, ms));
const PAGE_EVENTS = ['console', 'pageerror', 'request', 'response', 'requestfinished', 'requestfailed'];

async function evaluateInPage(page, fn, args) {
  const result = await page.client.execute(fn.toString(), args, true);
  await page.drain();
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

const scrollIntoView = el => el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });

class Locator {
  constructor(page, chain = []) { this.page = page; this.chain = chain; }
  extend(step) { return new Locator(this.page, [...this.chain, step]); }
  locator(selector, options = {}) {
    const result = this.extend({ kind: 'css', selector });
    return options.hasText === undefined && !options.has ? result : result.filter(options);
  }
  getByRole(role, { name, exact = false } = {}) {
    if (!['button', 'menuitem', 'dialog', 'alertdialog', 'contentinfo', 'separator'].includes(role)) throw new Error(`Rôle e2e non couvert : ${role}`);
    return this.extend({ kind: 'role', role, name: name === undefined ? null : pattern(name), exact });
  }
  getByText(text, { exact = false } = {}) { return this.extend({ kind: 'text', text: pattern(text), exact }); }
  getByLabel(text, { exact = false } = {}) { return this.extend({ kind: 'label', text: pattern(text), exact }); }
  filter({ hasText, has } = {}) {
    return this.extend({ kind: 'filter', text: hasText === undefined ? null : pattern(hasText), has: has?.chain });
  }
  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  nth(index) { if (index < -1) throw new Error('nth < -1 non couvert'); return this.extend({ kind: 'nth', index }); }
  async elements(timeout) { return this.page.client.execute(resolveElements.toString(), [this.chain], false, timeout); }
  async count() { await this.page.drain(); return (await this.elements()).length; }
  async find({ timeout = 30_000, state = 'visible', active = false } = {}) {
    const deadline = Date.now() + timeout;
    do {
      const remaining = () => Math.max(1, deadline - Date.now());
      await this.page.drain(remaining());
      const elements = await this.elements(remaining());
      if (elements.length > 1) throw new Error(`Sélecteur e2e ambigu (${elements.length}) : ${JSON.stringify(this.chain)}`);
      const el = elements[0];
      const shown = el && (state === 'visible' || state === 'hidden') && await this.page.client.execute(e => {
        const s = getComputedStyle(e);
        return s.visibility !== 'hidden' && s.display !== 'none' && !!e.getClientRects().length;
      }, [el], false, remaining());
      if (state === 'hidden' && !shown || state === 'detached' && !el) return null;
      if (el && (state === 'attached' || state === 'visible' && shown)) {
        const disabled = active && await this.page.client.execute(e => e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true', [el], false, remaining());
        if (!disabled) return el;
      }
      await sleep(100);
    } while (Date.now() < deadline);
    throw new Error(`Délai e2e (${state}) : ${JSON.stringify(this.chain)}`);
  }
  async waitFor(options) { await this.find(options); }
  async isVisible() {
    await this.page.drain();
    const elements = await this.elements();
    if (elements.length > 1) throw new Error(`Sélecteur e2e ambigu (${elements.length}) : ${JSON.stringify(this.chain)}`);
    if (!elements[0]) return false;
    return this.page.client.execute(e => {
      const s = getComputedStyle(e);
      return s.visibility !== 'hidden' && s.display !== 'none' && !!e.getClientRects().length;
    }, [elements[0]]);
  }
  async click(options = {}) {
    const deadline = Date.now() + (options.timeout ?? 30_000);
    do {
      const el = await this.find({ timeout: Math.max(1, deadline - Date.now()), active: true });
      try {
        if (options.button === 'right') await this.movePointer(el, [
          { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 },
        ]);
        else await this.page.client.command('POST', `/element/${el[ELEMENT]}/click`, {});
        await this.page.drain();
        return;
      }
      catch (error) {
        if (!/stale element|element click intercepted|element not interactable/.test(error.message)) throw error;
        if (Date.now() >= deadline) throw error;
        await sleep(100);
      }
    } while (Date.now() < deadline);
  }
  async movePointer(el, extraActions = []) {
    await this.page.client.execute(scrollIntoView, [el]);
    await this.page.client.command('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [
      { type: 'pointerMove', duration: 100, origin: el, x: 0, y: 0 }, ...extraActions,
    ] }] });
  }
  async hover() { await this.movePointer(await this.find()); }
  async scrollIntoViewIfNeeded() { await this.page.client.execute(scrollIntoView, [await this.find()]); }
  async focus() { await this.page.client.execute(e => e.focus(), [await this.find({ state: 'attached' })]); await this.page.drain(); }
  async fill(value) {
    const el = await this.find({ active: true });
    await this.page.client.execute((e, text) => {
      const prototype = e instanceof HTMLInputElement ? HTMLInputElement.prototype
        : e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : null;
      if (!prototype || e.readOnly || (e instanceof HTMLInputElement && !['text', 'search', 'tel', 'url', 'password', 'email'].includes(e.type))) {
        throw new Error('fill e2e requiert un champ texte modifiable');
      }
      e.focus();
      // Passer par le setter natif pour que React détecte la nouvelle valeur.
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(e, text);
      e.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
    }, [el, value]);
    await this.page.drain();
  }
  async evaluate(fn, ...args) { return evaluateInPage(this.page, fn, [await this.find({ state: 'attached' }), ...args]); }
  async evaluateAll(fn, ...args) { return evaluateInPage(this.page, fn, [await this.elements(), ...args]); }
  async inputValue() {
    return this.page.client.execute(e => {
      if (!e.matches('input, textarea, select')) throw new Error('inputValue e2e requiert un champ de formulaire');
      return e.value;
    }, [await this.find({ state: 'attached' })]);
  }
  async innerText() { return this.page.client.execute(e => e.innerText, [await this.find({ state: 'attached' })]); }
  async allInnerTexts() { return this.evaluateAll(elements => elements.map(e => e.innerText)); }
  async allTextContents() { return this.evaluateAll(elements => elements.map(e => e.textContent)); }
  async getAttribute(name) { return this.page.client.execute((e, n) => e.getAttribute(n), [await this.find({ state: 'attached' }), name]); }
  async isDisabled() { return this.page.client.execute(e => e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true', [await this.find({ state: 'attached' })]); }
  async boundingBox() { return this.page.client.execute(e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }, [await this.find()]); }
}

export class WebDriverPage extends Locator {
  constructor(client) {
    super(null); this.page = this; this.client = client; this.listeners = new Map(); this.requests = new Map(); this.currentUrl = '';
    const sendKeys = async actions => {
      await client.command('POST', '/actions', { actions: [{ type: 'key', id: 'keyboard', actions }] });
      await this.drain();
    };
    this.keyboard = { press: async key => {
      const keys = { Control: '\uE009', Shift: '\uE008', Alt: '\uE00A', Meta: '\uE03D', Escape: '\uE00C', Enter: '\uE007', Tab: '\uE004', F2: '\uE032', Delete: '\uE017', Backspace: '\uE003', ArrowLeft: '\uE012', ArrowRight: '\uE014', ArrowUp: '\uE013', ArrowDown: '\uE015', Home: '\uE011', End: '\uE010', Space: '\uE00D' };
      const values = key.split('+').map(k => keys[k] ?? k);
      if (values.some(k => [...k].length !== 1)) throw new Error(`Touche e2e non couverte : ${key}`);
      await sendKeys([
        ...values.map(value => ({ type: 'keyDown', value })), ...values.slice().reverse().map(value => ({ type: 'keyUp', value })),
      ]);
    }, type: async (value, { delay = 0 } = {}) => {
      const actions = [...value].flatMap(value => [
        { type: 'keyDown', value }, { type: 'keyUp', value },
        ...(delay ? [{ type: 'pause', duration: delay }] : []),
      ]);
      if (actions.length) await sendKeys(actions);
    } };
  }
  on(name, handler) {
    if (!PAGE_EVENTS.includes(name)) throw new Error(`Événement non couvert : ${name}`);
    this.listeners.set(name, [...(this.listeners.get(name) || []), handler]);
    return this;
  }
  off(name, handler) {
    const listeners = this.listeners.get(name) ?? [];
    const index = listeners.lastIndexOf(handler);
    if (index >= 0) this.listeners.set(name, listeners.filter((_, i) => i !== index));
    return this;
  }
  async drain(timeout) {
    if (this.draining || this.reloading) return;
    this.draining = true;
    const requests = this.requests;
    try {
      // Cloner de gros payloads IPC objet par objet via W3C monopolise WebKit.
      // Sérialiser dans la page et transporter une seule chaîne JSON conserve
      // les mêmes données, en évitant ce parcours récursif du pilote natif.
      const raw = await this.client.execute(() => JSON.stringify(window.__E2E_WD_EVENTS__?.splice(0) ?? []), [], false, timeout);
      const entries = JSON.parse(raw ?? '[]');
      for (const entry of entries) {
        if (entry.kind === 'requestfinished' || entry.kind === 'requestfailed') {
          const request = requests.get(entry.id);
          requests.delete(entry.id);
          if (request) for (const listener of this.listeners.get(entry.kind) || []) await listener(request);
          continue;
        }
        const url = () => `http://ipc.localhost/${encodeURIComponent(entry.cmd)}`;
        const event = entry.kind === 'console' ? { type: () => entry.type, text: () => entry.text }
          : entry.kind === 'pageerror' ? new Error(entry.text)
          : entry.kind === 'request' ? { url, postDataJSON: () => entry.body, postData: () => JSON.stringify(entry.body) }
          : { url, ok: () => false, status: () => entry.status, text: async () => entry.text };
        if (entry.kind === 'request' && entry.id !== undefined) requests.set(entry.id, event);
        for (const listener of this.listeners.get(entry.kind) || []) await listener(event);
      }
    } finally { this.draining = false; }
  }
  async evaluate(fn, arg) { return evaluateInPage(this, fn, arg === undefined ? [] : [arg]); }
  async waitForTimeout(ms) { await sleep(ms); await this.drain(); }
  async waitForLoadState() {
    const deadline = Date.now() + 60_000;
    while (await this.client.execute(() => document.readyState === 'loading')) {
      if (Date.now() > deadline) throw new Error('Document non chargé');
      await sleep(100);
    }
    this.currentUrl = await this.client.command('GET', '/url');
    await this.drain();
  }
  async reload() {
    await this.drain();
    this.reloading = true;
    try {
      await this.client.command('POST', '/refresh', {});
      this.requests = new Map();
    } finally { this.reloading = false; }
    await this.waitForLoadState();
  }
  url() { return this.currentUrl; }
  async screenshot({ path } = {}) {
    await this.drain(); const bytes = Buffer.from(await this.client.command('GET', '/screenshot'), 'base64');
    if (path) writeFileSync(path, bytes); return bytes;
  }
}
