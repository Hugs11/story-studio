// Exécuté dans <head>, avant tout module frontend. Tauri initialise ses
// internals avant le document ; aucun appel de l'application ne précède ceci.
export function installCollector(workspace) {
  const queue = window.__E2E_WD_EVENTS__ = [];
  const push = (kind, data) => queue.push({ kind, at: Date.now(), ...data });
  let nextRequestId = 0;
  const startRequest = (cmd, body) => {
    const id = ++nextRequestId;
    push('request', { id, cmd, body });
    return id;
  };
  localStorage.setItem('storyStudio.releaseCheckEnabled', 'false');
  if (workspace) localStorage.setItem('storyStudioWorkspaceDir', workspace);
  for (const type of ['log', 'info', 'debug', 'warn', 'error']) {
    const original = console[type].bind(console);
    console[type] = (...args) => {
      push('console', { type: type === 'warn' ? 'warning' : type, text: args.map(String).join(' ') });
      original(...args);
    };
  }
  window.addEventListener('error', e => push('pageerror', { text: e.error?.stack || e.message }));
  window.addEventListener('unhandledrejection', e => push('pageerror', { text: String(e.reason?.stack || e.reason) }));
  const internals = window.__TAURI_INTERNALS__;
  if (!internals?.invoke) throw new Error('Collecteur e2e : internals Tauri absents avant le frontend');
  // Les méthodes Tauri sont non modifiables. Observer le transport fetch,
  // sans toucher aux clés d'invocation ni changer la réponse consommée.
  const originalFetch = window.fetch.bind(window);
  const observeResponse = async (response, id, cmd, refused) => {
    try {
      const copy = response.clone();
      if (refused) {
        push('response', { cmd, status: response.status, text: await copy.text() });
      } else if (copy.body) {
        // fetch est résolu dès les en-têtes. Attendre le corps et lire par
        // morceaux pour éviter d'assembler une seconde copie en mémoire.
        const reader = copy.body.getReader();
        while (!(await reader.read()).done) { /* évacuer le morceau */ }
      }
      push('requestfinished', { id });
    } catch {
      push('requestfailed', { id });
    }
  };
  window.fetch = async (input, options) => {
    const url = String(input?.url || input);
    if (!/^(ipc:\/\/localhost\/|https?:\/\/ipc\.localhost\/)/.test(url)) return originalFetch(input, options);
    const cmd = decodeURIComponent(new URL(url).pathname.slice(1));
    let body = options?.body ?? null;
    // Le plugin fs envoie le texte du projet comme Uint8Array. Ne pas
    // transporter ses millions d'indices via le clone objet de WebDriver.
    if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) {
      try { body = new TextDecoder('utf-8', { fatal: true }).decode(body); }
      catch {
        const bytes = ArrayBuffer.isView(body)
          ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength) : new Uint8Array(body);
        let encoded = '';
        for (let offset = 0; offset < bytes.length; offset += 16_384) {
          encoded += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
        }
        body = { encoding: 'base64', byteLength: bytes.length, data: btoa(encoded) };
      }
    }
    try { body = JSON.parse(body); } catch { /* texte brut ou corps base64 */ }
    const id = startRequest(cmd, body);
    let response;
    try {
      response = await originalFetch(input, options);
    } catch (error) {
      push('requestfailed', { id });
      throw error;
    }
    const refused = response.headers.get('Tauri-Response') !== 'ok';
    const observation = observeResponse(response, id, cmd, refused);
    // Le refus reste journalisé avant de rendre la réponse à Tauri.
    if (refused) await observation;
    return response;
  };
  // Le repli postMessage est également observable. Les callbacks restent
  // ceux de Tauri. Les refus métiers restent des réponses du transport.
  const handler = window.webkit?.messageHandlers?.ipc;
  const originalPost = handler?.postMessage;
  if (originalPost) {
    handler.postMessage = function(data) {
      const message = JSON.parse(data);
      const id = startRequest(message.cmd, message.payload);
      for (const [callbackId, rejected] of [[message.callback, false], [message.error, true]]) {
        const callback = internals.callbacks.get(callbackId);
        if (callback) internals.callbacks.set(callbackId, value => {
          if (rejected) push('response', { cmd: message.cmd, status: 500, text: String(value) });
          push('requestfinished', { id });
          return callback(value);
        });
      }
      try { return originalPost.call(this, data); }
      catch (error) {
        push('requestfailed', { id });
        throw error;
      }
    };
    if (handler.postMessage === originalPost) throw new Error('Transport postMessage non observable');
  }
  window.__E2E_WD_COLLECTOR_READY__ = true;
}
