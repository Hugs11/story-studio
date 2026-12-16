import { menuInventoryStep } from './menu-inventory.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSteps, sha256File } from './steps.mjs';

export function attributionSteps(ctx, { stepMinutes = 12 } = {}) {
  const head = ctx.binary;
  const reference = ctx.referenceBinary;
  if (!head || !existsSync(head)) throw new Error('binaire tête précompilé requis (--binary-a)');
  if (!ctx.smoke && (!reference || !existsSync(reference))) throw new Error('binaire 160f120e précompilé requis (--binary-reference)');
  const make = overrides => buildSteps({ ...ctx, attributionSession: true, ...overrides });
  const headSteps = make({ binary: head, binaryB: undefined });
  const refSteps = make({ binary: reference ?? head, binaryB: undefined });
  const cross = make({ binary: reference ?? head, binaryB: head });
  const get = (steps, name) => {
    const step = steps.find(s => s.name === name);
    if (!step) throw new Error(`étape absente : ${name}`);
    return { ...step, timeoutMin: stepMinutes };
  };
  const steps = [
    { name: 'build', preflight: true, always: true, needs: [], timeoutMin: 1, run: async () => {
      const identity = { head: sha256File(head), reference: reference ? sha256File(reference) : null,
        ffmpeg: sha256File(ctx.ffmpeg), settings: JSON.stringify({ rayon: ctx.rayon, corpus: ctx.corpusEnv }) };
      const previous = ctx.state?.build?.result;
      if (previous && JSON.stringify(previous) !== JSON.stringify(identity)) throw new Error('binaires, ffmpeg ou entr?es chang?s : utiliser un nouveau --campaign');
      if (ctx.reference) {
        const env = JSON.parse(readFileSync(join(ctx.reference, 'env.json'), 'utf8'));
        if (env.ffmpeg.sha256 !== identity.ffmpeg) throw new Error('ffmpeg diff?rent de la r?f?rence');
      }
      return identity;
    } },
    get(headSteps, 'setup'),
  ];
  const noises = ctx.smoke ? [] : ['noise:pastille-4min', 'noise:menus'];
  for (const name of noises) steps.push(get(refSteps, name));
  const gates = [...noises, ...(ctx.smoke ? [] : ['bench:mono-bruit-4min'])];
  const names = ctx.smoke ? ['bench:clip-4min', 'bench:pastille-hmoins-hplus'] : ['bench:mono-bruit-4min', 'bench:mono-4min',
    'bench:a-residuel-4min', 'bench:clip-4min', 'bench:pastille-r-hmoins', 'bench:pastille-hmoins-hplus',
    'bench:menus-r-hmoins', 'bench:menus-hmoins-hplus'];
  for (const name of names) {
    const selected = name.includes('-r-hmoins') ? cross : headSteps;
    const step = get(selected, name);
    if (ctx.smoke) {
      // La fumée vérifie les vrais processus sur le WAV court généré par setup.
      // Remplacement explicite, réservé à cette fumée, aucun résultat consommateur.
      const short = make({ binary: head, binaryB: undefined,
        attributionSmoke: true });
      Object.assign(step, get(short, name));
    }
    if (!ctx.smoke) step.needs = [...new Set([...step.needs, ...(name === 'bench:mono-bruit-4min' ? noises : gates)])];
    steps.push(step);
  }
  if (!ctx.smoke) {
    const inventory = menuInventoryStep(ctx, head);
    inventory.needs.push(...gates);
    steps.push(inventory);
  }
  steps.push(get(headSteps, 'report'));
  return steps;
}

export function attributionSummary(state) {
  const fmt = n => Number.isFinite(n) ? n.toFixed(3) : '?';
  return Object.entries(state).filter(([name]) => /^(bench|noise):/.test(name)).map(([name, entry]) => {
    const parts = ['cold', 'warm'].map(k => {
      const r = entry.result?.result?.[k];
      if (!r) return `${k}: ${entry.error ?? entry.status}`;
      const d = r.differenceMs;
      return `${k}: ${r.verdict ?? (r.quiet ? 'ok' : 'bruit non qualifié')}, médiane ratio ${fmt(r.medianRatio)}, IC95 ratio [${fmt(r.ratioLow)}, ${fmt(r.ratioHigh)}], Δ médian ${fmt(d?.median)} ms, IC95 Δ moyen [${fmt(d?.low)}, ${fmt(d?.high)}] ms (n=${r.n})`;
    });
    return `${name}${name === 'bench:menus-hmoins-hplus' ? ' (co\u00fbt global du d\u00e9tecteur (mono et st\u00e9r\u00e9o))' : ''}${entry.result?.incomplete || entry.status === 'failed' ? ' incomplet' : ''} — ${parts.join(' ; ')}`;
  }).join('\n');
}
