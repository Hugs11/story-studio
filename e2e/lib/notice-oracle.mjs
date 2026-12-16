// Oracle des cartes success/info : une carte commune visible plus de 8 s réelles (6 s prévues + marge) ne s'est
// pas fermée seule. « Réelles » : comme `noticeTimer.js` dans `NotificationToast.jsx`, le temps ne compte que
// fenêtre active, sans survol ni focus dans la carte, sans modale couvrante autre que l'atelier, carte dans la
// zone visible de la pile. Les cartes warning/error et celles à fermeture manuelle déclarée ne sont pas jugées.
//
// Sobriété : un intervalle entre deux relevés n'est crédité que si la carte était active aux deux (tick plafonné,
// première vue et reprise après pause non comptées) ; seule une pause plus brève qu'un tick, tombée entre deux
// relevés, échappe à l'échantillonnage. Une mesure impossible (page sans script, rechargée, fermée, lente) ou vide
// (cartes vues mais fenêtre jamais visible et focalisée) rend un contrôle `null` non concluant, jamais `false`.
import { setTimeout as delay } from 'node:timers/promises';
import { MODAL_SELECTOR } from '../../src/components/common/modalPresence.js';

export const NOTICE_LIMIT_MS = 8000;
export const NOTICE_MARGIN_MS = 2000;
const READ_TIMEOUT_MS = 3000;

// Exécuté dans la page : autonome, sans capture de portée.
function installInPage({ modalSelector, tickMs, maxTickMs }) {
  if (window.__ssNoticeOracle) return true;
  const records = [];
  const live = new Map();
  const titleOf = card => (card.querySelector('.notification-toast__title')?.textContent ?? card.textContent ?? '').trim().slice(0, 200);
  const keyOf = card => `${card.getAttribute('data-notice-run') ?? ''}|${titleOf(card)}|${card.querySelector('.notification-toast__detail')?.textContent ?? ''}`;
  function covered() {
    const stack = document.getElementById('notification-toast-stack');
    const workshop = document.querySelector('.audio-workshop');
    return Array.from(document.querySelectorAll(modalSelector)).some(modal => {
      if (stack && modal.contains(stack)) return false;
      if (modal.matches('dialog[open]')) return true;
      return !(workshop && modal.contains(workshop));
    });
  }
  function surface() {
    if (document.querySelector('.audio-workshop')) return 'atelier';
    const modal = Array.from(document.querySelectorAll(modalSelector)).at(-1);
    if (modal) return `dialogue ${modal.getAttribute('aria-label') ?? ''}`.trim();
    if (document.querySelector('[data-modal-surface="catalogue"]')) return 'catalogue';
    return 'fenêtre principale';
  }
  function inView(card) {
    const rect = card.getBoundingClientRect();
    const stack = card.closest('#notification-toast-stack')?.getBoundingClientRect();
    const left = Math.max(rect.left, stack?.left ?? 0, 0);
    const right = Math.min(rect.right, stack?.right ?? Infinity, window.innerWidth);
    const top = Math.max(rect.top, stack?.top ?? 0, 0);
    const bottom = Math.min(rect.bottom, stack?.bottom ?? Infinity, window.innerHeight);
    return right > left && bottom > top;
  }
  let last = performance.now();
  // Temps de session fenêtre visible et focalisée : 0 avec des cartes vues = rien n'a été mesuré.
  let activeMs = 0;
  let windowWasActive = false;
  function tick() {
    const now = performance.now();
    const delta = Math.min(now - last, maxTickMs);
    last = now;
    const windowActive = !document.hidden && document.hasFocus();
    if (windowWasActive && windowActive) activeMs += delta;
    windowWasActive = windowActive;
    const active = windowActive && !covered();
    const seen = new Set();
    for (const card of document.querySelectorAll('.notification-toast--success, .notification-toast--info')) {
      seen.add(card);
      const key = keyOf(card);
      const cardActive = active && !card.matches(':hover') && !card.contains(document.activeElement) && inView(card);
      let record = live.get(card);
      if (!record || record.key !== key) {
        if (record) record.open = false;
        const declared = Number(card.getAttribute('data-auto-close-ms'));
        record = {
          key, text: titleOf(card), surface: surface(),
          severity: card.classList.contains('notification-toast--success') ? 'success' : 'info',
          autoCloseMs: Number.isFinite(declared) && card.hasAttribute('data-auto-close-ms') ? declared : null,
          visibleMs: 0, open: true, wasActive: cardActive,
        };
        records.push(record);
        live.set(card, record);
        continue;
      }
      if (record.wasActive && cardActive) record.visibleMs += delta;
      record.wasActive = cardActive;
    }
    for (const [card, record] of live) {
      if (!seen.has(card)) { record.open = false; live.delete(card); }
    }
  }
  const handle = setInterval(tick, tickMs);
  window.__ssNoticeOracle = {
    read() {
      tick();
      const cards = records.map(({ key, wasActive, ...record }) => ({ ...record, visibleMs: Math.round(record.visibleMs) }));
      return { activeMs: Math.round(activeMs), cards };
    },
    stop() { clearInterval(handle); },
  };
  tick();
  return true;
}

function readInPage() {
  return window.__ssNoticeOracle ? window.__ssNoticeOracle.read() : null;
}

async function bounded(work, timeoutMs) {
  const controller = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(timeoutMs, null, { signal: controller.signal }).then(() => { throw new Error(`délai ${timeoutMs} ms dépassé`); }),
    ]);
  } finally { controller.abort(); }
}

/** Installe l'observation dans la page ; `false` si impossible (jamais d'exception). */
export async function installNoticeOracle(page, { tickMs = 500, maxTickMs = 1000, timeoutMs = READ_TIMEOUT_MS } = {}) {
  if (typeof page?.evaluate !== 'function') return false;
  try {
    return await bounded(page.evaluate(installInPage, { modalSelector: MODAL_SELECTOR, tickMs, maxTickMs }), timeoutMs) === true;
  } catch { return false; }
}

/** Relevé d'une session : `{ measured: true, activeMs, cards }` ou `{ measured: false, error }`. */
export async function readNoticeOracle(page, { installed = true, timeoutMs = READ_TIMEOUT_MS } = {}) {
  if (!installed) return { measured: false, error: 'observation non installée' };
  try {
    const reading = await bounded(page.evaluate(readInPage), timeoutMs);
    if (!Array.isArray(reading?.cards) || !Number.isFinite(reading.activeMs)) {
      return { measured: false, error: 'observation perdue (page rechargée ?)' };
    }
    return { measured: true, activeMs: reading.activeMs, cards: reading.cards };
  } catch (error) {
    return { measured: false, error: String(error?.message ?? error) };
  }
}

/** Durée admise : 8 s, ou la durée déclarée + 2 s si elle est plus longue ; `null` : fermeture manuelle déclarée. */
export function noticeLimitMs(card) {
  if (card.autoCloseMs === null || card.autoCloseMs === undefined) return NOTICE_LIMIT_MS;
  if (card.autoCloseMs < 0) return null;
  return Math.max(NOTICE_LIMIT_MS, card.autoCloseMs + NOTICE_MARGIN_MS);
}

/** Verdict pur sur les relevés des sessions d'une étape. */
export function noticeVerdict(readings) {
  const offenders = [];
  const unmeasured = [];
  for (const reading of readings) {
    if (!reading.measured) { unmeasured.push(reading.error); continue; }
    if (reading.activeMs === 0 && reading.cards.some(card => noticeLimitMs(card) !== null)) {
      unmeasured.push('fenêtre jamais visible et focalisée : cartes vues, aucun temps mesuré');
    }
    for (const card of reading.cards) {
      const limitMs = noticeLimitMs(card);
      if (limitMs !== null && card.visibleMs > limitMs) {
        offenders.push({ text: card.text, surface: card.surface, severity: card.severity, visibleMs: card.visibleMs, limitMs, open: card.open });
      }
    }
  }
  const ok = offenders.length ? false : (readings.length && !unmeasured.length ? true : null);
  return { ok, offenders, unmeasured, sessions: readings.length };
}

function describe(offender) {
  return `« ${offender.text} » (${offender.severity}, ${offender.surface}, ${(offender.visibleMs / 1000).toFixed(1)} s > ${offender.limitMs / 1000} s)`;
}

/** Contrôle nommé : KO avec texte, surface et durée de chaque carte ; `null` si rien n'a pu être mesuré. */
export function checkNotices(ctx, readings, { label = 'cartes success/info fermées seules' } = {}) {
  const verdict = noticeVerdict(readings);
  const named = verdict.ok === false ? `${label} : ${verdict.offenders.map(describe).join(' ; ')}`
    : verdict.ok === null ? `${label} : non mesuré` : label;
  ctx.check(named, verdict.ok, verdict);
  return verdict.ok;
}
