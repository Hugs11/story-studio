import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { editAudio } from './c10-helpers.mjs';

// Pied observé dans les captures 009/013 de #44 : aucun bouton « Valider ».
const sharedButtons = ['Fermer', 'Seulement ici', 'Mettre à jour les 2 endroits'];

function audioPage(buttons) {
  const clicks = [];
  const disabledChecks = [];
  const button = (available, { name, exact } = {}) => {
    const matches = available.filter(text => name === undefined
      || (name instanceof RegExp ? name.test(text) : exact ? text === name : text.includes(name)));
    return {
      count: async () => matches.length,
      allTextContents: async () => matches,
      isDisabled: async () => {
        assert.equal(matches.length, 1, 'Ne jamais attendre isDisabled sur un bouton absent');
        disabledChecks.push(matches[0]);
        return false;
      },
      click: async () => {
        assert.equal(matches.length, 1);
        clicks.push(matches[0]);
      },
    };
  };
  const footer = { getByRole: (role, options) => {
    assert.equal(role, 'button');
    return button(buttons, options);
  } };
  const modal = {
    waitFor: async () => {},
    locator: selector => {
      if (selector === 'footer') return footer;
      if (selector === '.aw-tl-wave') return {
        waitFor: async () => {}, click: async () => { clicks.push('bloc'); },
      };
      assert.equal(selector, '.tl-sec .aw-wave-note');
      return { count: async () => 0 };
    },
    getByRole: (role, options) => {
      assert.equal(role, 'button');
      return button(['Fondu d’entrée', 'Fondu de sortie', 'Fermer', 'Fermer quand même'], options);
    },
  };
  const page = {
    locator: selector => {
      assert.equal(selector, '.audio-workshop');
      return modal;
    },
    waitForTimeout: setTimeout,
    on: () => {}, off: () => {},
  };
  const field = { getByRole: (role, options) => {
    assert.equal(role, 'button');
    return button(['Éditer l’audio'], options);
  } };
  return { page, field, clicks, disabledChecks };
}

for (const options of [{}, { scope: 'single' }, { scope: 'single', cancel: true }]) {
  test(`editAudio single sur pied partagé : échec immédiat nommé (${JSON.stringify(options)})`, async () => {
    const fake = audioPage(sharedButtons);
    await assert.rejects(editAudio(fake.page, fake.field, options), error => {
      assert.equal(error.name, 'EditAudioScopeError');
      assert.match(error.message, /editAudio scope=single.*Valider.*absent/);
      for (const label of sharedButtons) assert.ok(error.message.includes(label));
      return true;
    });
    assert.deepEqual(fake.clicks, ['Éditer l’audio', 'bloc', 'Fondu d’entrée']);
    assert.deepEqual(fake.disabledChecks, ['Fondu d’entrée']);
  });
}

test('editAudio here sur pied partagé : clique Seulement ici', async () => {
  const fake = audioPage(sharedButtons);
  await editAudio(fake.page, fake.field, { scope: 'here', fade: 'out' });
  assert.deepEqual(fake.clicks, ['Éditer l’audio', 'bloc', 'Fondu de sortie', 'Seulement ici']);
});

test('editAudio here avec annulation : attend Seulement ici puis ferme sans publier', async () => {
  const fake = audioPage(sharedButtons);
  await editAudio(fake.page, fake.field, { scope: 'here', cancel: true });
  assert.deepEqual(fake.disabledChecks, ['Fondu d’entrée', 'Seulement ici']);
  assert.deepEqual(fake.clicks, ['Éditer l’audio', 'bloc', 'Fondu d’entrée', 'Fermer', 'Fermer quand même']);
});

for (const count of [2, 17]) {
  test(`editAudio all : clique Mettre à jour les ${count} endroits`, async () => {
    const label = `Mettre à jour les ${count} endroits`;
    const fake = audioPage(['Fermer', 'Seulement ici', label]);
    await editAudio(fake.page, fake.field, { scope: 'all' });
    assert.equal(fake.clicks.at(-1), label);
  });
}

test('editAudio par défaut sur pied simple : clique Valider', async () => {
  const fake = audioPage(['Fermer', 'Valider']);
  await editAudio(fake.page, fake.field);
  assert.equal(fake.clicks.at(-1), 'Valider');
});

for (const scope of ['here', 'all']) {
  test(`editAudio ${scope} sur pied simple : aucun repli sur Valider`, async () => {
    const fake = audioPage(['Fermer', 'Valider']);
    await assert.rejects(editAudio(fake.page, fake.field, { scope }), {
      name: 'EditAudioScopeError', message: new RegExp(`scope=${scope}.*absent.*Fermer.*Valider`),
    });
    assert.ok(!fake.clicks.includes('Valider'));
  });
}
