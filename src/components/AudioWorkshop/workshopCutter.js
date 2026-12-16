import { scissorsLineDashedNode } from '../icons/scissorsLineDashed.js';

const cutterMarkup = scissorsLineDashedNode.map(([tag, attrs]) => {
  const attributes = Object.entries(attrs).map(([key, value]) => `${key}="${value}"`).join(' ');
  return `<${tag} ${attributes}/>`;
}).join('');

// Pointeur lisible sur fond clair comme sombre : trait sombre large dessous, trait clair dessus.
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 24 24" fill="none" '
  + 'stroke-linecap="round" stroke-linejoin="round">'
  + `<g stroke="#252333" stroke-width="4">${cutterMarkup}</g><g stroke="white" stroke-width="2">${cutterMarkup}</g></svg>`;
export const CUTTER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 14 14, crosshair`;
