import test from 'node:test';
import assert from 'node:assert/strict';
import { describeTooltip, tooltipTrigger, tooltipTriggerName } from '../src/components/common/tooltipDescription.js';

function trigger(attributes = {}, textContent = '') {
  return { textContent, ownerDocument: { getElementById: id => id === 'label' ? { textContent: 'Nom visible' } : null },
    getAttribute: name => attributes[name] ?? null,
    setAttribute: (name, value) => { attributes[name] = value; }, removeAttribute: name => { delete attributes[name]; } };
}

test('la description complète le nom sans le répéter et conserve les descriptions existantes', () => {
  const button = trigger({ 'aria-label': 'Copier', 'aria-describedby': 'aide-champ' }, 'Icône');
  const cleanup = describeTooltip(button, 'Copier', 'tooltip');
  assert.equal(button.getAttribute('aria-describedby'), 'aide-champ');
  cleanup();
  const close = describeTooltip(button, 'Copier le nom dans le presse-papiers', 'tooltip');
  assert.equal(button.getAttribute('aria-describedby'), 'aide-champ tooltip');
  button.setAttribute('aria-describedby', 'aide-champ tooltip ajout-externe');
  close();
  assert.equal(button.getAttribute('aria-describedby'), 'aide-champ ajout-externe');
});

test('texte visible, aria-label et aria-labelledby sont comparés avec espaces normalisés', () => {
  const visible = trigger({}, '  Enregistrer\n sous…  ');
  describeTooltip(visible, 'Enregistrer sous…', 'tooltip');
  assert.equal(visible.getAttribute('aria-describedby'), null);
  const labelled = trigger({ 'aria-labelledby': 'label', 'aria-label': 'Autre nom' }, 'Contenu');
  assert.equal(tooltipTriggerName(labelled), 'Nom visible');
  describeTooltip(labelled, 'Nom visible', 'tooltip');
  assert.equal(labelled.getAttribute('aria-describedby'), null);
  const close = describeTooltip(labelled, 'Conseil différent', 'tooltip');
  assert.equal(labelled.getAttribute('aria-describedby'), 'tooltip');
  close();
  assert.equal(labelled.getAttribute('aria-describedby'), null);
});

test('N5 : la description reste sur un contrôle de l’enveloppe, jamais sur un ancêtre focalisable', () => {
  const node = (name, parent = null) => {
    const value = { name, parent, firstElementChild: null };
    value.closest = () => { for (let at = value; at; at = at.parent) if (at.focusable) return at; return null; };
    value.contains = other => { for (let at = other; at; at = at.parent) if (at === value) return true; return false; };
    return value;
  };
  const row = Object.assign(node('ligne'), { focusable: true });
  const anchor = node('enveloppe', row);
  const text = node('texte', anchor);
  anchor.firstElementChild = text;
  assert.equal(tooltipTrigger(anchor, text), text, 'la ligne [tabindex] parente n’est pas décrite');
  const button = Object.assign(node('bouton', anchor), { focusable: true });
  const icon = node('icône', button);
  assert.equal(tooltipTrigger(anchor, icon), button, 'le bouton interne survolé par son icône');
  assert.equal(tooltipTrigger(anchor, icon, true), anchor, 'asChild : l’enfant lui-même');
  assert.equal(tooltipTrigger(anchor, null), text);
});
