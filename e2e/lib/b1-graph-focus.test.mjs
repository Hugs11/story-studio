import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { graphUndoPoint } from './b1-graph-focus.mjs';

test('graphe:annuler : canvas 541×737 débordant, centre intercepté par la poignée', () => {
  const canvas = { tagName: 'CANVAS', width: 541, height: 737 };
  const separator = { tagName: 'DIV', role: 'separator', className: 'resize-handle',
    ariaLabel: 'Redimensionner la liste des nœuds' };
  const origin = { left: 480, top: 60, right: 900, bottom: 797 };
  const overview = { left: 700, top: 650, right: 900, bottom: 797 };
  const legend = { left: 490, top: 70, right: 850, bottom: 130 };
  const node = { x1: 20, y1: 80, x2: 300, y2: 440 };
  const contains = (box, x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  const document = {
    documentElement: { clientWidth: 1000, clientHeight: 800 },
    elementFromPoint(x, y) {
      if (x >= 474 && x <= 492) return separator;
      // Légende transparente aux événements : le hit-test seul ne suffit pas.
      if (contains(overview, x, y)) return { tagName: 'svg' };
      return canvas;
    },
  };
  const host = {
    getBoundingClientRect: () => origin,
    _cyreg: { cy: { nodes: () => [{ renderedBoundingBox: () => node }] } },
    closest: () => ({ querySelectorAll: () => [overview, legend].map(box => ({ getBoundingClientRect: () => box })) }),
    contains: el => el === canvas,
  };
  // Signal fourni : locator.click attend 30 s, la poignée intercepte le
  // centre du canvas layer2-node (541×737), qui déborde sous la liste.
  assert.equal(document.elementFromPoint(214 + canvas.width / 2, 60 + canvas.height / 2), separator);
  const point = runInNewContext(`(${graphUndoPoint})(host)`, { host, document });
  assert(point);
  assert(contains(origin, point.x, point.y));
  assert.equal(document.elementFromPoint(point.x, point.y), canvas);
  assert(!contains(overview, point.x, point.y));
  assert(!contains(legend, point.x, point.y));
  assert(!contains({ left: origin.left + node.x1, right: origin.left + node.x2,
    top: origin.top + node.y1, bottom: origin.top + node.y2 }, point.x, point.y));
});

test('aucun fond accessible : refuser le clic plutôt que viser un élément recouvrant le canvas', () => {
  const host = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 541, bottom: 737 }),
    _cyreg: { cy: { nodes: () => [] } },
    closest: () => ({ querySelectorAll: () => [] }),
    contains: () => false,
  };
  const document = {
    documentElement: { clientWidth: 1000, clientHeight: 800 },
    elementFromPoint: () => ({ tagName: 'DIV', className: 'resize-handle' }),
  };
  assert.equal(runInNewContext(`(${graphUndoPoint})(host)`, { host, document }), null);
});
