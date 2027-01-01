// Convention supportee :
// - prefixe age : N+]
// - titre : espaces encodes en underscores
// - bonus optionnel : _(bonus)
// - auteur optionnel : [by_auteur
// - version optionnelle : _Vn dans le bloc auteur ou apres le titre
// - producteur optionnel : Producteur_-_Titre quand producteur et auteur sont differents ;
//   seul `_-_` separe un producteur, un trait d'union simple appartient au titre
//   (« Arc-en-ciel », « RTL-Titre » d'un autre outil)

function toUnderscored(value) {
  return String(value || '').trim().replace(/\s+/g, '_');
}

function toIntVersion(value) {
  const number = Number.parseInt(String(value ?? '').replace(/\D/g, ''), 10);
  return Number.isFinite(number) && number > 0 ? number : 1;
}

export function parseConventionName(raw) {
  if (!raw) return null;
  const value = String(raw).trim().replace(/\.(zip|7z)$/i, '');
  const ageMatch = value.match(/^(?:(\d+)(?:-(\d+))?|-(\d+))\+\]/);
  if (!ageMatch && !/\[by_/i.test(value)) return null;
  const minAge = ageMatch?.[1] ?? '';
  const maxAge = ageMatch?.[2] ?? ageMatch?.[3];
  let rest = value.slice(ageMatch?.[0].length ?? 0);

  let author = '';
  let version = 1;
  const byIdx = rest.search(/\[by_/i);
  if (byIdx !== -1) {
    const byPart = rest.slice(byIdx + 4);
    const vMatch = byPart.match(/[_-][Vv](\d+)$/);
    if (vMatch) {
      version = toIntVersion(vMatch[1]);
      author = byPart.slice(0, byPart.length - vMatch[0].length).replace(/_/g, ' ').trim();
    } else {
      author = byPart.replace(/_/g, ' ').trim();
    }
    rest = rest.slice(0, byIdx);
  } else {
    const standaloneV = rest.match(/_[Vv](\d+)$/);
    if (standaloneV) {
      version = toIntVersion(standaloneV[1]);
      rest = rest.slice(0, rest.length - standaloneV[0].length);
    }
  }

  let producer = '';
  let core = rest;
  const prodSep = rest.indexOf('_-_');
  if (prodSep !== -1) {
    producer = rest.slice(0, prodSep).replace(/_/g, ' ').trim();
    core = rest.slice(prodSep + 3);
  }
  // Le générateur n'écrit jamais un producteur égal à l'auteur : devant un tel
  // séparateur, c'est le titre qui commence (« Jean - Le loup » par Jean). Le
  // lire comme producteur faisait perdre « Jean_-_ » à la génération suivante.
  if (producer && author && producer.replace(/\s+/g, ' ') === author.replace(/\s+/g, ' ')) {
    producer = '';
    core = rest;
  }

  let bonus = '';
  let title = core;
  const bonusParen = core.match(/_\((.+)\)$/);
  if (bonusParen) {
    bonus = bonusParen[1].replace(/_/g, ' ').trim();
    title = core.slice(0, core.length - bonusParen[0].length);
  } else {
    const lastDash = core.lastIndexOf('-');
    if (lastDash !== -1) {
      const potBonus = core.slice(lastDash + 1).replace(/_/g, ' ').trim();
      if (potBonus && /^\d/.test(potBonus)) {
        bonus = potBonus;
        title = core.slice(0, lastDash);
      }
    }
  }

  return {
    title: title.replace(/_/g, ' ').trim(),
    author,
    version,
    minAge,
    ...(maxAge ? { maxAge } : {}),
    producer,
    bonus,
    description: '',
    namingMode: 'convention',
    legacyExportName: '',
    legacyName: '',
  };
}

/**
 * Sépare un préfixe d'âge « N+ » en tête d'un titre (« 3+ Example »,
 * « 6+]Titre »). Sans séparateur — « 3+5 », « 3+Titre » —, ce n'est pas un
 * préfixe d'âge. Rend `null` quand le titre n'en porte pas.
 */
export function splitLeadingAge(name) {
  const match = String(name || '').match(/^\s*(\d{1,2})\s*\+(?:\]|\s)\s*(\S.*)$/);
  return match && match[2].trim() ? { minAge: match[1], title: match[2].trim() } : null;
}

function sameName(left, right) {
  const key = value => value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const expected = key(right);
  return !!expected && key(left) === expected;
}

export function generateConventionName(metadata = {}) {
  // Un titre qui porte déjà la convention complète (« 3+]Titre[by_Auteur_V5 »,
  // repris tel quel d'un pack produit) n'est composé qu'une fois : on repart de
  // ses champs, sans empiler l'âge, l'auteur ni la version. Les champs saisis
  // l'emportent ; la version est toujours celle demandée.
  const parsed = parseConventionName(metadata.title);
  if (parsed) {
    return generateConventionName({
      ...metadata,
      title: parsed.title,
      minAge: metadata.minAge || metadata.age || parsed.minAge,
      maxAge: metadata.maxAge || parsed.maxAge,
      author: metadata.author || parsed.author,
      producer: metadata.producer || parsed.producer,
      bonus: metadata.bonus || parsed.bonus,
    });
  }
  // Le préfixe `N+]` porte déjà l'âge : un titre qui le répète (« 3+ Example »,
  // tel qu'un pack FS le reçoit de son nom de fichier) ne le double pas.
  const leading = splitLeadingAge(metadata.title);
  const title = toUnderscored(leading?.title ?? metadata.title);
  if (!title) return '';

  const bonus = toUnderscored(metadata.bonus);
  const author = toUnderscored(metadata.author);
  const producer = toUnderscored(metadata.producer);
  const rawProducer = String(metadata.producer || '').trim();
  const rawAuthor = String(metadata.author || '').trim();
  // Sans âge saisi, celui que le titre porte en tête (« 5+ Le prince… ») :
  // retomber sur 3 renommait « 3+] » un pack importé de 5 ans.
  const minAge = String(metadata.minAge === 0 ? 0 : metadata.minAge || metadata.age || leading?.minAge || '').replace(/\D/g, '');
  const version = toIntVersion(metadata.version);
  const parts = title.split('_-_');
  const hasProducer = parts.length > 1 && sameName(parts[0], producer);
  const hasBonus = sameName(title.match(/\(([^()]+)\)$/)?.[1] ?? '', bonus)
    || (parts.length > 1 && sameName(parts.at(-1), bonus));
  const bonusPart = bonus && !hasBonus ? `_(${bonus})` : '';
  const maxAge = String(metadata.maxAge ?? '').replace(/\D/g, '');
  const prefixMin = maxAge && !metadata.minAge && !metadata.age && !leading?.minAge ? '' : minAge;
  const prefix = prefixMin || maxAge ? prefixMin + (maxAge ? '-' + maxAge : '') + '+]' : '';
  const titlePart = producer && (!author || rawProducer !== rawAuthor) && !hasProducer
    ? `${producer}_-_${title}${bonusPart}`
    : `${title}${bonusPart}`;
  const versionSuffix = version > 1 ? `_V${version}` : '';

  if (!author) return `${prefix}${titlePart}${versionSuffix}`;
  return `${prefix}${titlePart}[by_${author}${versionSuffix}`;
}

export function getExportPackName(metadata = {}) {
  const legacy = String(metadata.legacyExportName || '').trim();
  if (metadata.namingMode === 'legacy') return legacy || String(metadata.title || '').trim() || 'Story Studio';
  return generateConventionName(metadata) || legacy || String(metadata.title || '').trim() || 'Story Studio';
}
