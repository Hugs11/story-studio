import { createElement } from 'react';
import { scissorsLineDashedNode } from './scissorsLineDashed.js';

const DEFAULT_ATTRS = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
};

function renderNode(node, index) {
  const [tag, attrs] = node;
  const elementAttrs = { ...attrs };
  delete elementAttrs.key;
  return createElement(tag, { key: attrs.key ?? `${tag}-${index}`, ...DEFAULT_ATTRS, ...elementAttrs });
}

function LocalIcon({
  className,
  strokeWidth = 2,
  absoluteStrokeWidth = false,
  children,
  ...props
}) {
  const computedStrokeWidth = absoluteStrokeWidth ? strokeWidth * 24 / 24 : strokeWidth;

  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth={computedStrokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      {...props}
    >
      {children.map(renderNode)}
    </svg>
  );
}

function createLocalLucideIcon(iconNode) {
  return function Icon(props) {
    return <LocalIcon {...props}>{iconNode}</LocalIcon>;
  };
}

const filePenNode = [
  ['path', { d: 'M12.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v9.34' }],
  ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }],
  ['path', { d: 'M10.378 12.622a1 1 0 0 1 3 3.003L8.36 20.637a2 2 0 0 1-.854.506l-2.867.837a.5.5 0 0 1-.62-.62l.836-2.869a2 2 0 0 1 .506-.853z' }],
];

// L'archive — un pack déposé dans l'arbre.
const fileArchiveNode = [
  ['path', { d: 'M13.659 22H18a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v11.5' }],
  ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }],
  ['path', { d: 'M8 12v-1' }],
  ['path', { d: 'M8 18v-2' }],
  ['path', { d: 'M8 7V6' }],
  ['circle', { cx: '8', cy: '20', r: '2' }],
];

const panelLeftNode = [
  ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2' }],
  ['path', { d: 'M9 3v18' }],
];

const micNode = [
  ['path', { d: 'M12 19a7 7 0 0 0 7-7v-2' }],
  ['path', { d: 'M5 10v2a7 7 0 0 0 7 7' }],
  ['rect', { x: '9', y: '2', width: '6', height: '11', rx: '3' }],
  ['path', { d: 'M12 19v3' }],
  ['path', { d: 'M8 22h8' }],
];

const networkNode = [
  ['rect', { x: '16', y: '16', width: '6', height: '6', rx: '1' }],
  ['rect', { x: '2', y: '16', width: '6', height: '6', rx: '1' }],
  ['rect', { x: '9', y: '2', width: '6', height: '6', rx: '1' }],
  ['path', { d: 'M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3' }],
  ['path', { d: 'M12 12V8' }],
];

// L'aiguillage — l'icône d'une Action.
//
// Une Action *est* un aiguillage ; lui donner l'icône du réseau la confondait
// avec le panneau Graphe, juste au-dessus dans la même colonne.
//
// `cytoscapeEngine` peint **ce même tracé** dans le losange d'une Action, aux
// mêmes coordonnées, simplement ramené au carré de 52 unités du canvas. Toute
// retouche ici doit y être reportée : ce sont deux dessins du même motif.
const waypointsNode = [
  ['path', { d: 'm10.586 5.414-5.172 5.172' }],
  ['path', { d: 'm18.586 13.414-5.172 5.172' }],
  ['path', { d: 'M6 12h12' }],
  ['circle', { cx: '12', cy: '20', r: '2' }],
  ['circle', { cx: '12', cy: '4', r: '2' }],
  ['circle', { cx: '20', cy: '12', r: '2' }],
  ['circle', { cx: '4', cy: '12', r: '2' }],
];

const wrenchNode = [
  ['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z' }],
];

const settingsNode = [
  ['path', { d: 'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915' }],
  ['circle', { cx: '12', cy: '12', r: '3' }],
];

const circleHelpNode = [
  ['circle', { cx: '12', cy: '12', r: '10' }],
  ['path', { d: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3' }],
  ['path', { d: 'M12 17h.01' }],
];

const filePlusNode = [
  ['path', { d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z' }],
  ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }],
  ['path', { d: 'M9 15h6' }],
  ['path', { d: 'M12 18v-6' }],
];

// Le Dossier fermé — le même tracé que `folderPlus`, sans le plus. Il vivait
// dans le jeu de l'arbre, seul endroit de l'application qui distinguait un
// Dossier replié d'un Dossier ouvert.
const folderNode = [
  ['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
];

const folderOpenNode = [
  ['path', { d: 'm6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2' }],
];

const saveNode = [
  ['path', { d: 'M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z' }],
  ['path', { d: 'M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7' }],
  ['path', { d: 'M7 3v4a1 1 0 0 0 1 1h7' }],
];

const downloadNode = [
  ['path', { d: 'M12 15V3' }],
  ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
  ['path', { d: 'm7 10 5 5 5-5' }],
];

const uploadNode = [
  ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
  ['polyline', { points: '17 8 12 3 7 8' }],
  ['line', { x1: '12', y1: '3', x2: '12', y2: '15' }],
];

const folderPlusNode = [
  ['path', { d: 'M12 10v6' }],
  ['path', { d: 'M9 13h6' }],
  ['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
];

const packageNode = [
  ['path', { d: 'M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z' }],
  ['path', { d: 'M12 22V12' }],
  ['polyline', { points: '3.29 7 12 12 20.71 7' }],
  ['path', { d: 'm7.5 4.27 9 5.15' }],
];

const slidersHorizontalNode = [
  ['path', { d: 'M10 5H3' }],
  ['path', { d: 'M12 19H3' }],
  ['path', { d: 'M14 3v4' }],
  ['path', { d: 'M16 17v4' }],
  ['path', { d: 'M21 12h-9' }],
  ['path', { d: 'M21 19h-5' }],
  ['path', { d: 'M21 5h-7' }],
  ['path', { d: 'M8 10v4' }],
  ['path', { d: 'M8 12H3' }],
];

const swatchBookNode = [
  ['path', { d: 'M11 17a4 4 0 0 1-8 0V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2Z' }],
  ['path', { d: 'M16.7 13H19a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H7' }],
  ['path', { d: 'M7 17h.01' }],
  ['path', { d: 'm11 8 2.3-2.3a2.4 2.4 0 0 1 3.404.004L18.6 7.6a2.4 2.4 0 0 1 .026 3.434L9.9 19.8' }],
];

const playNode = [
  ['polygon', { points: '6 3 20 12 6 21 6 3' }],
];

const pauseNode = [
  ['rect', { x: '14', y: '4', width: '4', height: '16', rx: '1' }],
  ['rect', { x: '6', y: '4', width: '4', height: '16', rx: '1' }],
];

const circleStopNode = [
  ['circle', { cx: '12', cy: '12', r: '10' }],
  ['rect', { x: '9', y: '9', width: '6', height: '6', rx: '1' }],
];

const squareNode = [
  ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2' }],
];

// L'Écran du graphe : le cadre distingue ce pictogramme d'une case à cocher.
// Le canvas reprend ce tracé dans la texture de ses nœuds.
const fullscreenNode = [
  ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
  ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
  ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
  ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
  ['rect', { width: '10', height: '8', x: '7', y: '8', rx: '1' }],
];

const squareStackNode = [
  ['path', { d: 'M4 10c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h4c1.1 0 2 .9 2 2' }],
  ['path', { d: 'M10 16c-1.1 0-2-.9-2-2v-4c0-1.1.9-2 2-2h4c1.1 0 2 .9 2 2' }],
  ['rect', { width: '8', height: '8', x: '14', y: '14', rx: '2' }],
];

const skipBackNode = [
  ['polygon', { points: '19 20 9 12 19 4 19 20' }],
  ['line', { x1: '5', y1: '19', x2: '5', y2: '5' }],
];

const skipForwardNode = [
  ['polygon', { points: '5 4 15 12 5 20 5 4' }],
  ['line', { x1: '19', y1: '5', x2: '19', y2: '19' }],
];

const scissorsNode = [
  ['circle', { cx: '6', cy: '6', r: '3' }],
  ['path', { d: 'M8.12 8.12 12 12' }],
  ['path', { d: 'M20 4 8.12 15.88' }],
  ['circle', { cx: '6', cy: '18', r: '3' }],
  ['path', { d: 'M14.8 14.8 20 20' }],
];

const cropNode = [
  ['path', { d: 'M6 2v14a2 2 0 0 0 2 2h14' }],
  ['path', { d: 'M18 22V8a2 2 0 0 0-2-2H2' }],
];

// Lucide « arrow-right-left » : échanger le fichier de l'emplacement.
const arrowRightLeftNode = [
  ['path', { d: 'm16 3 4 4-4 4' }],
  ['path', { d: 'M20 7H4' }],
  ['path', { d: 'm8 21-4-4 4-4' }],
  ['path', { d: 'M4 17h16' }],
];

// Lucide « case-upper » : l'image-titre, fabriquée à partir d'un texte.
const caseUpperNode = [
  ['path', { d: 'M15 11h4.5a1 1 0 0 1 0 5h-4a.5.5 0 0 1-.5-.5v-9a.5.5 0 0 1 .5-.5h3a1 1 0 0 1 0 5' }],
  ['path', { d: 'm2 16 4.039-9.69a.5.5 0 0 1 .923 0L11 16' }],
  ['path', { d: 'M3.304 13h6.392' }],
];

// Lucide « paw-print » (lucide 1.8.0, ISC) : la patte qui ouvre la bibliothèque de pictogrammes.
const pawPrintNode = [
  ['circle', { cx: '11', cy: '4', r: '2' }],
  ['circle', { cx: '18', cy: '8', r: '2' }],
  ['circle', { cx: '20', cy: '16', r: '2' }],
  ['path', { d: 'M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1-6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z' }],
];

// Lucide « square-pen » : ouvrir un pack ou un projet dans un éditeur.
const squarePenNode = [
  ['path', { d: 'M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7' }],
  ['path', { d: 'M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z' }],
];

// Lucide « pencil » : retoucher un champ.
const pencilNode = [
  ['path', { d: 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z' }],
  ['path', { d: 'm15 5 4 4' }],
];

const rotateCcwNode = [
  ['path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }],
  ['path', { d: 'M3 3v5h5' }],
];

const iterationCcwNode = [
  ['polyline', { points: '9 10 4 15 9 20' }],
  ['path', { d: 'M20 4v7a4 4 0 0 1-4 4H4' }],
];

const focusNode = [
  ['circle', { cx: '12', cy: '12', r: '3' }],
  ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2' }],
  ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2' }],
  ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2' }],
  ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2' }],
];

const arrowRightNode = [
  ['path', { d: 'M5 12h14' }],
  ['path', { d: 'm12 5 7 7-7 7' }],
];

const arrowUpRightNode = [
  ['path', { d: 'M7 7h10v10' }],
  ['path', { d: 'M17 7 7 17' }],
];

const cornerUpLeftNode = [
  ['polyline', { points: '9 14 4 9 9 4' }],
  ['path', { d: 'M20 20v-7a4 4 0 0 0-4-4H4' }],
];

// Le losange — la nature Action du graphe, et le renvoi vers un graphe dans les
// pastilles de navigation de l'arbre.
const diamondNode = [
  ['path', { d: 'M2.7 10.3a2.41 2.41 0 0 0 0 3.41l7.59 7.59a2.41 2.41 0 0 0 3.41 0l7.59-7.59a2.41 2.41 0 0 0 0-3.41l-7.59-7.59a2.41 2.41 0 0 0-3.41 0Z' }],
];

const penLineNode = [
  ['path', { d: 'M12 20h9' }],
  ['path', { d: 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z' }],
];

const chevronRightNode = [
  ['path', { d: 'm9 18 6-6-6-6' }],
];

const chevronLeftNode = [
  ['path', { d: 'm15 18-6-6 6-6' }],
];

const chevronDownNode = [
  ['path', { d: 'm6 9 6 6 6-6' }],
];

const chevronUpNode = [
  ['path', { d: 'm18 15-6-6-6 6' }],
];

const moveUpNode = [
  ['path', { d: 'M8 6 12 2 16 6' }],
  ['path', { d: 'M12 2v20' }],
];

const moveDownNode = [
  ['path', { d: 'M8 18 12 22 16 18' }],
  ['path', { d: 'M12 2v20' }],
];

const undo2Node = [
  ['path', { d: 'M9 14 4 9l5-5' }],
  ['path', { d: 'M4 9h10.5a5.5 5.5 0 1 1 0 11H11' }],
];

const copyNode = [
  ['rect', { width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' }],
  ['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
];

const clipboardPasteNode = [
  ['path', { d: 'M15 2H9a1 1 0 0 0-1 1v2c0 .6.4 1 1 1h6c.6 0 1-.4 1-1V3c0-.6-.4-1-1-1Z' }],
  ['path', { d: 'M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4' }],
  ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v2' }],
  ['path', { d: 'M11 14h10' }],
  ['path', { d: 'm17 10 4 4-4 4' }],
];

const trash2Node = [
  ['path', { d: 'M3 6h18' }],
  ['path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
  ['path', { d: 'M19 6 18 20a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }],
  ['path', { d: 'M10 11v6' }],
  ['path', { d: 'M14 11v6' }],
];

const musicNode = [
  ['path', { d: 'M9 18V5l12-2v13' }],
  ['circle', { cx: '6', cy: '18', r: '3' }],
  ['circle', { cx: '18', cy: '16', r: '3' }],
];

const imageNode = [
  ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', ry: '2' }],
  ['circle', { cx: '9', cy: '9', r: '2' }],
  ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
];

const moonNode = [
  ['path', { d: 'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401' }],
];

const houseNode = [
  ['path', { d: 'M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8' }],
  ['path', { d: 'M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }],
];

const folderInputNode = [
  ['path', { d: 'M2 9V5c0-1.1.9-2 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-2' }],
  ['path', { d: 'M2 13h10' }],
  ['path', { d: 'm9 16 3-3-3-3' }],
];

const sparklesNode = [
  ['path', { d: 'M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z' }],
  ['path', { d: 'M20 3v4' }],
  ['path', { d: 'M22 5h-4' }],
  ['path', { d: 'M4 17v2' }],
  ['path', { d: 'M5 18H3' }],
];

const dicesNode = [
  ['rect', { width: '12', height: '12', x: '2', y: '10', rx: '2', ry: '2' }],
  ['path', { d: 'm17.92 14 3.5-3.5a2.24 2.24 0 0 0 0-3l-5-4.92a2.24 2.24 0 0 0-3 0L10 6' }],
  ['path', { d: 'M6 18h.01' }],
  ['path', { d: 'M10 14h.01' }],
  ['path', { d: 'M15 6h.01' }],
  ['path', { d: 'M18 9h.01' }],
];

const eyeNode = [
  ['path', { d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0' }],
  ['circle', { cx: '12', cy: '12', r: '3' }],
];

const link2Node = [
  ['path', { d: 'M9 17H7A5 5 0 0 1 7 7h2' }],
  ['path', { d: 'M15 7h2a5 5 0 1 1 0 10h-2' }],
  ['line', { x1: '8', x2: '16', y1: '12', y2: '12' }],
];

const loader2Node = [
  ['path', { d: 'M21 12a9 9 0 1 1-6.219-8.56' }],
];

const circleCheckNode = [
  ['circle', { cx: '12', cy: '12', r: '10' }],
  ['path', { d: 'm9 12 2 2 4-4' }],
];

const circleXNode = [
  ['circle', { cx: '12', cy: '12', r: '10' }],
  ['path', { d: 'm15 9-6 6' }],
  ['path', { d: 'm9 9 6 6' }],
];

const checkNode = [
  ['path', { d: 'M20 6 9 17l-5-5' }],
];

const starNode = [
  ['path', { d: 'M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z' }],
];

const wifiOffNode = [
  ['path', { d: 'M12 20h.01' }],
  ['path', { d: 'M8.5 16.429a5 5 0 0 1 7 0' }],
  ['path', { d: 'M5 12.859a10 10 0 0 1 5.17-2.69' }],
  ['path', { d: 'M19 12.859a10 10 0 0 0-2.007-1.523' }],
  ['path', { d: 'M2 8.82a15 15 0 0 1 4.177-2.643' }],
  ['path', { d: 'M22 8.82a15 15 0 0 0-11.288-3.764' }],
  ['path', { d: 'm2 2 20 20' }],
];

// Lucide `arrow-up-narrow-wide` et `arrow-down-wide-narrow` (sens du tri).
const arrowUpNarrowWideNode = [
  ['path', { d: 'm3 8 4-4 4 4' }],
  ['path', { d: 'M7 4v16' }],
  ['path', { d: 'M11 12h4' }],
  ['path', { d: 'M11 16h7' }],
  ['path', { d: 'M11 20h10' }],
];

const arrowDownWideNarrowNode = [
  ['path', { d: 'm3 16 4 4 4-4' }],
  ['path', { d: 'M7 20V4' }],
  ['path', { d: 'M11 4h10' }],
  ['path', { d: 'M11 8h7' }],
  ['path', { d: 'M11 12h4' }],
];

const fileXNode = [
  ['path', { d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z' }],
  ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5' }],
  ['path', { d: 'm14.5 12.5-5 5' }],
  ['path', { d: 'm9.5 12.5 5 5' }],
];

const xNode = [
  ['path', { d: 'M18 6 6 18' }],
  ['path', { d: 'm6 6 12 12' }],
];

const triangleAlertNode = [
  ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }],
  ['path', { d: 'M12 9v4' }],
  ['path', { d: 'M12 17h.01' }],
];

const speechNode = [
  ['path', { d: 'M8.8 20v-4.1l1.9.2a2.3 2.3 0 0 0 2.164-2.1V8.3A5.37 5.37 0 0 0 2 8.25c0 2.8.656 3.054 1 4.55a5.77 5.77 0 0 1 .029 2.758L2 20' }],
  ['path', { d: 'M19.8 17.8a7.5 7.5 0 0 0 .003-10.603' }],
  ['path', { d: 'M17 15a3.5 3.5 0 0 0-.025-4.975' }],
];

const infoNode = [
  ['circle', { cx: '12', cy: '12', r: '10' }],
  ['path', { d: 'M12 16v-4' }],
  ['path', { d: 'M12 8h.01' }],
];

const bookOpenTextNode = [
  ['path', { d: 'M12 5v16' }],
  ['path', { d: 'M16 13h2' }],
  ['path', { d: 'M16 9h2' }],
  ['path', { d: 'M20.001 19A2 2 0 0 0 22 17V5a2 2 0 0 0-1.999-2L16 3.002A5 5 0 0 0 12 5a5 5 0 0 0-4-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 1.999 2H8a5 5 0 0 1 4 2 5 5 0 0 1 4-2z' }],
  ['path', { d: 'M6 13h2' }],
  ['path', { d: 'M6 9h2' }],
];

const searchNode = [
  ['circle', { cx: '11', cy: '11', r: '8' }],
  ['path', { d: 'm21 21-4.3-4.3' }],
];

const rssNode = [
  ['path', { d: 'M4 11a9 9 0 0 1 9 9' }],
  ['path', { d: 'M4 4a16 16 0 0 1 16 16' }],
  ['circle', { cx: '5', cy: '19', r: '1' }],
];

const youtubeNode = [
  ['path', { d: 'M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17' }],
  ['path', { d: 'm10 15 5-3-5-3z' }],
];

const gripVerticalNode = [
  ['circle', { cx: '9', cy: '12', r: '1' }],
  ['circle', { cx: '9', cy: '5', r: '1' }],
  ['circle', { cx: '9', cy: '19', r: '1' }],
  ['circle', { cx: '15', cy: '12', r: '1' }],
  ['circle', { cx: '15', cy: '5', r: '1' }],
  ['circle', { cx: '15', cy: '19', r: '1' }],
];

const ellipsisNode = [
  ['circle', { cx: '5', cy: '12', r: '1' }],
  ['circle', { cx: '12', cy: '12', r: '1' }],
  ['circle', { cx: '19', cy: '12', r: '1' }],
];

const shieldCheckNode = [
  ['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
  ['path', { d: 'm9 12 2 2 4-4' }],
];

const layersNode = [
  ['path', { d: 'M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z' }],
  ['path', { d: 'M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12' }],
  ['path', { d: 'M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17' }],
];

const unfoldVerticalNode = [
  ['path', { d: 'M12 22v-6' }],
  ['path', { d: 'M12 8V2' }],
  ['path', { d: 'M4 12H2' }],
  ['path', { d: 'M10 12H8' }],
  ['path', { d: 'M16 12h-2' }],
  ['path', { d: 'M22 12h-2' }],
  ['path', { d: 'm15 19-3 3-3-3' }],
  ['path', { d: 'm15 5-3-3-3 3' }],
];

const listTreeNode = [
  ['path', { d: 'M8 5h13' }],
  ['path', { d: 'M13 12h8' }],
  ['path', { d: 'M13 19h8' }],
  ['path', { d: 'M3 10a2 2 0 0 0 2 2h3' }],
  ['path', { d: 'M3 5v12a2 2 0 0 0 2 2h3' }],
];

// `rows-2` et `columns-2` de Lucide. Elles disent le **résultat** du repli —
// deux bandes empilées, ou deux colonnes voisines — et non le geste, ce qui
// est ce que l'auteur choisit.
const rows2Node = [
  ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2' }],
  ['path', { d: 'M3 12h18' }],
];

const columns2Node = [
  ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2' }],
  ['path', { d: 'M12 3v18' }],
];

const plusNode = [
  ['path', { d: 'M5 12h14' }],
  ['path', { d: 'M12 5v14' }],
];

// La Vue d'ensemble du graphe : une carte, qu'on ouvre ou qu'on replie.
const mapNode = [
  ['path', { d: 'M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z' }],
  ['path', { d: 'M15 5.764v15' }],
  ['path', { d: 'M9 3.236v15' }],
];

// Le rangement du graphe : un balai, parce qu'il remet de l'ordre sans rien
// changer à l'histoire.
const broomNode = [
  ['path', { d: 'M13.5 10.5 22 2' }],
  ['path', { d: 'M14.734 13.841a2 2 0 00-.314-2.42L12.58 9.58a2 2 0 00-2.421-.314l-7.657 4.461A1 1 0 002.3 15.3l6.403 6.403a1 1 0 001.571-.204z' }],
  ['path', { d: 'm5 18 2-2' }],
  ['path', { d: 'm7.699 10.7 5.602 5.601' }],
];

const broomSparklesNode = [
  ['path', { d: 'M11 2v2' }],
  ['path', { d: 'M12 3h-2' }],
  ['path', { d: 'M13.5 10.5 22 2' }],
  ['path', { d: 'M14.734 13.841a2 2 0 00-.314-2.42L12.58 9.58a2 2 0 00-2.421-.314l-7.657 4.461A1 1 0 002.3 15.3l6.403 6.403a1 1 0 001.571-.204z' }],
  ['path', { d: 'M20 15v4' }],
  ['path', { d: 'M22 17h-4' }],
  ['path', { d: 'M4 4v4' }],
  ['path', { d: 'm5 18 2-2' }],
  ['path', { d: 'M6 6H2' }],
  ['path', { d: 'm7.699 10.7 5.602 5.601' }],
];

export const FilePen = createLocalLucideIcon(filePenNode);
export const FileArchive = createLocalLucideIcon(fileArchiveNode);
export const PanelLeft = createLocalLucideIcon(panelLeftNode);
export const Mic = createLocalLucideIcon(micNode);
export const Network = createLocalLucideIcon(networkNode);
// `MapIcon` et non `Map` : un import nommé `Map` masquerait le `Map` natif
// dans le module qui l'importe.
export const MapIcon = createLocalLucideIcon(mapNode);
export const Broom = createLocalLucideIcon(broomNode);
export const BroomSparkles = createLocalLucideIcon(broomSparklesNode);
export const Waypoints = createLocalLucideIcon(waypointsNode);
export const Wrench = createLocalLucideIcon(wrenchNode);
export const Settings = createLocalLucideIcon(settingsNode);
export const CircleHelp = createLocalLucideIcon(circleHelpNode);
export const FilePlus = createLocalLucideIcon(filePlusNode);
export const Folder = createLocalLucideIcon(folderNode);
export const FolderOpen = createLocalLucideIcon(folderOpenNode);
export const Save = createLocalLucideIcon(saveNode);
export const Download = createLocalLucideIcon(downloadNode);
export const Upload = createLocalLucideIcon(uploadNode);
export const FolderPlus = createLocalLucideIcon(folderPlusNode);
export const Package = createLocalLucideIcon(packageNode);
export const SlidersHorizontal = createLocalLucideIcon(slidersHorizontalNode);
export const SwatchBook = createLocalLucideIcon(swatchBookNode);
export const Play = createLocalLucideIcon(playNode);
export const Pause = createLocalLucideIcon(pauseNode);
export const CircleStop = createLocalLucideIcon(circleStopNode);
export const Square = createLocalLucideIcon(squareNode);
export const Fullscreen = createLocalLucideIcon(fullscreenNode);
export const SquareStack = createLocalLucideIcon(squareStackNode);
export const SkipBack = createLocalLucideIcon(skipBackNode);
export const SkipForward = createLocalLucideIcon(skipForwardNode);
export const Scissors = createLocalLucideIcon(scissorsNode);
export const Crop = createLocalLucideIcon(cropNode);
export const ArrowRightLeft = createLocalLucideIcon(arrowRightLeftNode);
export const SquarePen = createLocalLucideIcon(squarePenNode);
export const Pencil = createLocalLucideIcon(pencilNode);
export const CaseUpper = createLocalLucideIcon(caseUpperNode);
export const PawPrint = createLocalLucideIcon(pawPrintNode);
export const RotateCcw = createLocalLucideIcon(rotateCcwNode);
export const IterationCcw = createLocalLucideIcon(iterationCcwNode);
export const Focus = createLocalLucideIcon(focusNode);
export const ArrowRight = createLocalLucideIcon(arrowRightNode);
export const ArrowUpRight = createLocalLucideIcon(arrowUpRightNode);
export const CornerUpLeft = createLocalLucideIcon(cornerUpLeftNode);
export const Diamond = createLocalLucideIcon(diamondNode);
export const PenLine = createLocalLucideIcon(penLineNode);
export const ChevronRight = createLocalLucideIcon(chevronRightNode);
export const ChevronLeft = createLocalLucideIcon(chevronLeftNode);
export const ChevronDown = createLocalLucideIcon(chevronDownNode);
export const ChevronUp = createLocalLucideIcon(chevronUpNode);
export const MoveUp = createLocalLucideIcon(moveUpNode);
export const MoveDown = createLocalLucideIcon(moveDownNode);
export const Undo2 = createLocalLucideIcon(undo2Node);
export const Copy = createLocalLucideIcon(copyNode);
export const ClipboardPaste = createLocalLucideIcon(clipboardPasteNode);
export const Trash2 = createLocalLucideIcon(trash2Node);
export const Music = createLocalLucideIcon(musicNode);
export const Image = createLocalLucideIcon(imageNode);
export const Moon = createLocalLucideIcon(moonNode);
export const House = createLocalLucideIcon(houseNode);
export const FolderInput = createLocalLucideIcon(folderInputNode);
export const Sparkles = createLocalLucideIcon(sparklesNode);
export const Dices = createLocalLucideIcon(dicesNode);
export const Eye = createLocalLucideIcon(eyeNode);
export const Link2 = createLocalLucideIcon(link2Node);
export const Loader2 = createLocalLucideIcon(loader2Node);
export const CircleCheck = createLocalLucideIcon(circleCheckNode);
export const CircleX = createLocalLucideIcon(circleXNode);
export const Check = createLocalLucideIcon(checkNode);
export const X = createLocalLucideIcon(xNode);
export const TriangleAlert = createLocalLucideIcon(triangleAlertNode);
export const Speech = createLocalLucideIcon(speechNode);
export const Info = createLocalLucideIcon(infoNode);
export const BookOpenText = createLocalLucideIcon(bookOpenTextNode);
export const Search = createLocalLucideIcon(searchNode);
export const ArrowUpNarrowWide = createLocalLucideIcon(arrowUpNarrowWideNode);
export const ArrowDownWideNarrow = createLocalLucideIcon(arrowDownWideNarrowNode);
export const Rss = createLocalLucideIcon(rssNode);
export const Youtube = createLocalLucideIcon(youtubeNode);
export const Ellipsis = createLocalLucideIcon(ellipsisNode);
export const GripVertical = createLocalLucideIcon(gripVerticalNode);
export const ShieldCheck = createLocalLucideIcon(shieldCheckNode);
export const Layers = createLocalLucideIcon(layersNode);
export const UnfoldVertical = createLocalLucideIcon(unfoldVerticalNode);
export const ListTree = createLocalLucideIcon(listTreeNode);
export const Rows2 = createLocalLucideIcon(rows2Node);
export const Columns2 = createLocalLucideIcon(columns2Node);
export const Plus = createLocalLucideIcon(plusNode);
export const Star = createLocalLucideIcon(starNode);
export const WifiOff = createLocalLucideIcon(wifiOffNode);
export const FileX = createLocalLucideIcon(fileXNode);

// Deux vues du catalogue : grille de vignettes et liste à puces.
export const Grid2X2 = createLocalLucideIcon([
  ['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '3', y: '14', width: '7', height: '7', rx: '1' }],
  ['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1' }],
]);
export const List = createLocalLucideIcon([
  ['path', { d: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' }],
]);

export const Tag = createLocalLucideIcon([
  ['path', { d: 'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z' }],
  ['circle', { cx: '7.5', cy: '7.5', r: '.5', fill: 'currentColor' }],
]);

export const PanelRight = createLocalLucideIcon([['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', { d: 'M15 3v18' }]]);
export const ListFilter = createLocalLucideIcon([['path', { d: 'M3 6h18M6 12h12M10 18h4' }]]);
export const Columns3 = createLocalLucideIcon([['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', { d: 'M9 3v18M15 3v18' }]]);
export const SearchX = createLocalLucideIcon([['circle', { cx: 11, cy: 11, r: 8 }], ['path', { d: 'm21 21-4.3-4.3M8 8l6 6m0-6-6 6' }]]);
export const Library = createLocalLucideIcon([['path', { d: 'M4 4v16M8 4v16m4-16 5-1 4 16-5 1z' }]]);
export const CircleDashed = createLocalLucideIcon([
  ['path', { d: 'M10.1 2.182a10 10 0 0 1 3.8 0' }], ['path', { d: 'M13.9 21.818a10 10 0 0 1-3.8 0' }],
  ['path', { d: 'M17.609 3.721a10 10 0 0 1 2.69 2.7' }], ['path', { d: 'M2.182 13.9a10 10 0 0 1 0-3.8' }],
  ['path', { d: 'M20.279 17.609a10 10 0 0 1-2.7 2.69' }], ['path', { d: 'M21.818 10.1a10 10 0 0 1 0 3.8' }],
  ['path', { d: 'M3.721 6.391a10 10 0 0 1 2.7-2.69' }], ['path', { d: 'M6.391 20.279a10 10 0 0 1-2.69-2.7' }],
]);
export const Languages = createLocalLucideIcon([
  ['path', { d: 'm5 8 6 6' }], ['path', { d: 'm4 14 6-6 2-3' }], ['path', { d: 'M2 5h12' }], ['path', { d: 'M7 2h1' }],
  ['path', { d: 'm22 22-5-10-5 10' }], ['path', { d: 'M14 18h6' }],
]);
export const Maximize2 = createLocalLucideIcon([
  ['path', { d: 'M15 3h6v6' }],
  ['path', { d: 'm21 3-7 7' }],
  ['path', { d: 'm3 21 7-7' }],
  ['path', { d: 'M9 21H3v-6' }],
]);

export const ArrowUp = createLocalLucideIcon([
  ['path', { d: 'm5 12 7-7 7 7', key: 'head' }],
  ['path', { d: 'M12 19V5', key: 'shaft' }],
]);
export const ArrowDown = createLocalLucideIcon([
  ['path', { d: 'M12 5v14', key: 'shaft' }],
  ['path', { d: 'm19 12-7 7-7-7', key: 'head' }],
]);

export const Speaker = createLocalLucideIcon([
  ['rect', { x: 4, y: 2, width: 16, height: 20, rx: 2 }],
  ['circle', { cx: 12, cy: 14, r: 4 }], ['circle', { cx: 12, cy: 6, r: .5 }],
]);
export const Eject = createLocalLucideIcon([
  ['path', { d: 'M4 13a1 1 0 0 1-.72-1.695l7.257-7.668a2 2 0 0 1 2.926 0l7.256 7.668A1 1 0 0 1 20 13z', key: 'triangle' }],
  ['rect', { x: 3, y: 17, width: 18, height: 4, rx: 1, key: 'bar' }],
]);
export const PanelLeftClose = createLocalLucideIcon([
  ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
  ['path', { d: 'M9 3v18m7-13-4 4 4 4' }],
]);
export const PanelLeftOpen = createLocalLucideIcon([
  ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }],
  ['path', { d: 'M9 3v18m4-13 4 4-4 4' }],
]);
export const EyeOff = createLocalLucideIcon([
  ['path', { d: 'm3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8M9.9 5.2A10 10 0 0 1 12 5c7 0 10 7 10 7a15 15 0 0 1-3 4M6.6 6.6A17 17 0 0 0 2 12s3 7 10 7a11 11 0 0 0 5.4-1.4' }],
]);
export const BadgeCheck = createLocalLucideIcon([
  ['path', { d: 'm12 2 3 2 4 1 1 4 2 3-2 3-1 4-4 1-3 2-3-2-4-1-1-4-2-3 2-3 1-4 4-1z' }],
  ['path', { d: 'm8 12 3 3 5-6' }],
]);
export const Lock = createLocalLucideIcon([
  ['rect', { x: 4, y: 10, width: 16, height: 12, rx: 2 }], ['path', { d: 'M8 10V6a4 4 0 0 1 8 0v4' }],
]);
export const CircleAlert = createLocalLucideIcon([
  ['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M12 8v4m0 4h.01' }],
]);
export const History = createLocalLucideIcon([
  ['path', { d: 'M3 3v6h6M3 9a9 9 0 1 1 0 6m9-9v6l4 2' }],
]);
export const Unplug = createLocalLucideIcon([
  ['path', { d: 'm3 21 4-4m-2-4 6 6m-5-5 3-3 4 4-3 3m5-13 6 6m-5-5-3 3 4 4 3-3m-1-5 2-2M9 3v2m12 10h-2' }],
]);
export const Send = createLocalLucideIcon([
  ['path', { d: 'M22 2 11 13' }], ['path', { d: 'M22 2 15 22l-4-9-9-4z' }],
]);

// Atelier audio : équivalents Lucide.
export const Rewind = createLocalLucideIcon([
  ['polygon', { points: '11 19 2 12 11 5 11 19' }], ['polygon', { points: '22 19 13 12 22 5 22 19' }],
]);
export const FastForward = createLocalLucideIcon([
  ['polygon', { points: '13 19 22 12 13 5 13 19' }], ['polygon', { points: '2 19 11 12 2 5 2 19' }],
]);
export const Flag = createLocalLucideIcon([
  ['path', { d: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z' }], ['path', { d: 'M4 22v-7' }],
]);
export const Link2Off = createLocalLucideIcon([
  ['path', { d: 'M9 17H7A5 5 0 0 1 7 7' }], ['path', { d: 'M15 7h2a5 5 0 0 1 4 8' }],
  ['path', { d: 'M8 12h4' }], ['path', { d: 'm2 2 20 20' }],
]);
export const ZoomIn = createLocalLucideIcon([
  ['circle', { cx: 11, cy: 11, r: 8 }], ['path', { d: 'm21 21-4.3-4.3' }], ['path', { d: 'M11 8v6M8 11h6' }],
]);
export const ZoomOut = createLocalLucideIcon([
  ['circle', { cx: 11, cy: 11, r: 8 }], ['path', { d: 'm21 21-4.3-4.3' }], ['path', { d: 'M8 11h6' }],
]);
export const MoveHorizontal = createLocalLucideIcon([
  ['path', { d: 'm18 8 4 4-4 4' }], ['path', { d: 'M2 12h20' }], ['path', { d: 'm6 8-4 4 4 4' }],
]);
export const PanelBottom = createLocalLucideIcon([
  ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], ['path', { d: 'M3 15h18' }],
]);
export const ArrowDownToLine = createLocalLucideIcon([
  ['path', { d: 'M12 17V3' }], ['path', { d: 'm6 11 6 6 6-6' }], ['path', { d: 'M19 21H5' }],
]);
export const ListMusic = createLocalLucideIcon([
  ['path', { d: 'M21 15V6' }], ['circle', { cx: 18.5, cy: 15.5, r: 2.5 }],
  ['path', { d: 'M12 12H3M16 6H3M12 18H3' }],
]);

// Atelier audio : glyphes du métier, au trait Lucide (grille de 24, trait de 2).
// Entrée / Sortie : un crochet de borne et la flèche qui entre ou sort.
export const MarkIn = createLocalLucideIcon([['path', { d: 'M15 4H8v16h7' }], ['path', { d: 'M8 12h11' }]]);
export const MarkOut = createLocalLucideIcon([['path', { d: 'M9 4h7v16H9' }], ['path', { d: 'M5 12h11' }]]);

// Accès à l'atelier audio, le même partout ; les ciseaux restent à « Couper ».
export const AudioLines = createLocalLucideIcon([
  ['path', { d: 'M2 10v3' }], ['path', { d: 'M6 6v11' }], ['path', { d: 'M10 3v18' }],
  ['path', { d: 'M14 8v7' }], ['path', { d: 'M18 5v13' }], ['path', { d: 'M22 10v3' }],
]);

export const ScissorsLineDashed = createLocalLucideIcon(scissorsLineDashedNode);
// Couper la plage : les crochets de la plage et la croix qui la retire.
export const CutRange = createLocalLucideIcon([
  ['path', { d: 'M7 4H3v16h4M17 4h4v16h-4' }], ['path', { d: 'm10 9 4 6M14 9l-4 6' }],
]);
// Rogner : les mêmes crochets, la plage gardée pleine entre eux.
export const KeepRange = createLocalLucideIcon([
  ['path', { d: 'M7 4H3v16h4M17 4h4v16h-4' }], ['path', { d: 'M9 12h6', strokeWidth: 5 }],
]);
// Fondus : entrée, sortie, enchaîné.
export const FadeIn = createLocalLucideIcon([
  ['path', { d: 'M3 19 17 5' }], ['path', { d: 'M17 5v14', opacity: 0.45 }],
]);
export const FadeOut = createLocalLucideIcon([
  ['path', { d: 'm7 5 14 14' }], ['path', { d: 'M7 5v14', opacity: 0.45 }],
]);
export const Crossfade = createLocalLucideIcon([['path', { d: 'm4 5 16 14M20 5 4 19' }]]);
