import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { B1_IPC_ALLOW } from './b1-audio.mjs';
import { checkNoIpcErrors } from './strict-oracles.mjs';

// Extraits du run menus b1-atelier-champ-2026-12-06T10-31-41-428Z :
// monter/ipc.jsonl:61–63, ecouter/ipc.jsonl:67–69, events.jsonl:1 de chacun.
// Source versionnée : git show d816dbc5:e2e/lib/fixtures/b1-cancellation/<étape>.json.
// requestId ajouté à l'erreur depuis le premier appel de ces extraits : les
// anciennes traces ne collectaient pas ce champ. collect.test vérifie sa capture.
const fixture = step => JSON.parse(readFileSync(new URL(`./fixtures/b1-cancellation/${step}.json`, import.meta.url), 'utf8'));
function verdict({ events, ipc }) {
  let detail;
  const ok = checkNoIpcErrors({ check: (_label, _ok, data) => { detail = data; } }, {
    all: () => events, ipc: () => ipc,
  }, { allow: B1_IPC_ALLOW });
  return { ok, detail };
}

for (const step of ['monter', 'ecouter']) {
  test(`B1 ${step} : annulation StrictMode observée admise et motivée`, () => {
    const { ok, detail } = verdict(fixture(step));
    assert.equal(ok, true);
    assert.equal(detail.allowed.length, 1);
    assert.match(detail.allowed[0].reason, /StrictMode.*sans borne de temps/);
  });
}

const refusals = {
  'sans relance': trace => { trace.ipc.pop(); },
  'sans annulation explicite': trace => { trace.ipc.splice(1, 1); },
  'autre source': trace => { trace.ipc[2].body.source.path = 'B.wav'; },
  'autre argument de vérification': trace => { trace.ipc[2].body.source.stream = 1; },
  'autre commande': trace => { trace.ipc[2].cmd = 'audio_workshop_inspect_source'; },
  'même jeton réutilisé': trace => { trace.ipc[2].body.requestId = trace.ipc[0].body.requestId; },
  'mauvais jeton annulé': trace => { trace.ipc[1].body.requestId = 'inconnu'; },
  'annulation après relance': trace => { [trace.ipc[1], trace.ipc[2]] = [trace.ipc[2], trace.ipc[1]]; },
  'erreur sans jeton (remplace le refus hors délai)': trace => { delete trace.events[0].requestId; },
  'relance après erreur': trace => { trace.ipc[2].at += 100; },
  'autre étape': trace => { trace.ipc[2].step = 'monter'; },
  'relance elle aussi annulée': trace => {
    trace.ipc.push({ ...trace.ipc[1], body: { requestId: trace.ipc[2].body.requestId } });
  },
  'plusieurs erreurs ambiguës': trace => { trace.events.push({ ...trace.events[0] }); },
  'plusieurs requêtes ambiguës': trace => { trace.ipc.push({ ...trace.ipc[2] }); },
  'autre code': trace => { trace.events[0].text = '{"code":"FILES_TASK_ABANDONED_OTHER"}'; },
  'autre commande en erreur': trace => { trace.events[0].cmd = 'audio_workshop_apply_gesture'; },
  'erreur du jeton relancé': trace => { trace.events[0].requestId = trace.ipc[2].body.requestId; },
  'erreur avec un jeton inconnu': trace => { trace.events[0].requestId = 'inconnu'; },
};
for (const [name, alter] of Object.entries(refusals)) {
  test(`B1 : annulation refusée — ${name}`, () => {
    const trace = fixture('ecouter');
    alter(trace);
    const { ok, detail } = verdict(trace);
    assert.equal(ok, false);
    assert.equal(detail.allowed.length, 0);
    assert.deepEqual(detail.unexpected, trace.events);
  });
}

test('B1 : réponse tardive et appel légitime suivant ne changent pas le jeton annulé', () => {
  const trace = fixture('ecouter');
  trace.events[0].at = '2026-12-06T10:42:57.686Z';
  trace.ipc.push({ ...trace.ipc[2], at: trace.ipc[0].at + 136,
    body: { ...trace.ipc[2].body, requestId: 'requete-suivante' } });
  assert.equal(verdict(trace).ok, true);
});
