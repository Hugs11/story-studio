import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceHash } from './check-i18n.mjs';

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const meta = read('../src/locales/_meta/rust.json');
const fr = read('../src/locales/fr/rust.json');
const expected = {
  fr: 'Chiffrement indisponible : les métadonnées de cette Lunii sont invalides ou leur format n’est pas pris en charge.',
  en: 'Encryption unavailable: this Lunii’s metadata is invalid or its format is not supported.',
  it: 'Cifratura non disponibile: i metadati di questa Lunii non sono validi o il loro formato non è supportato.',
};

for (const language of ['fr', 'en', 'it']) {
  test(`Lunii ${language}: metadata refusal covers supported generations and image refusal is specific`, () => {
    const messages = read(`../src/locales/${language}/rust.json`);
    assert.equal(messages.STORYTELLER_CIPHER_METADATA_REFUSED, expected[language]);
    assert.match(messages.STORYTELLER_V2_IMAGE_REQUIRED, /Lunii V2/);
    for (const code of ['STORYTELLER_CIPHER_METADATA_REFUSED', 'STORYTELLER_V2_IMAGE_REQUIRED']) {
      assert.ok(meta[code].context.includes(code));
      if (language !== 'fr') assert.equal(meta[code][language].sourceHash, sourceHash(fr[code]));
    }
  });
}
