import assert from 'node:assert/strict';
import { parseStepArgs } from './steps.mjs';

export const B1_STEP_NAMES = ['preparer', 'monter', 'ecouter', 'rouvrir', 'annuler', 'generer'];

// Les clés d'état restent identiques entre une variante seule et « tout ».
// Un nom simple reste accepté lorsqu'une seule variante est demandée.
export function b1VariantPlan(args) {
  const parsed = parseStepArgs(args);
  const requested = parsed.rest[0] ?? 'tout';
  assert(parsed.rest.length <= 1 && ['menus', 'graphe', 'tout'].includes(requested), 'variante : menus | graphe | tout');
  const variants = requested === 'tout' ? ['menus', 'graphe'] : [requested];
  const names = variants.flatMap(variant => B1_STEP_NAMES.map(name => `${variant}:${name}`));
  const qualify = name => requested !== 'tout' && B1_STEP_NAMES.includes(name) ? `${requested}:${name}` : name;
  const redo = parsed.redo.map(qualify);
  const from = parsed.from === null ? null : qualify(parsed.from);
  for (const name of [...redo, ...(from === null ? [] : [from])]) {
    assert(names.includes(name), `étape inconnue : ${name}`);
  }
  return variants.map(variant => {
    const ownNames = B1_STEP_NAMES.map(name => `${variant}:${name}`);
    const ownArgs = [requested];
    if (parsed.fresh) ownArgs.push('--fresh');
    for (const name of redo.filter(name => ownNames.includes(name))) ownArgs.push('--redo', name);
    if (from !== null && names.indexOf(ownNames.at(-1)) >= names.indexOf(from)) {
      ownArgs.push('--from', ownNames.includes(from) ? from : ownNames[0]);
    }
    return { variant, args: ownArgs };
  });
}
