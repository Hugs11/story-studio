// Exécuté dans la page : le canvas Cytoscape peut déborder sous la liste.
// Ne cliquer que dans l'hôte visible, sur son canvas et hors des nœuds.
export function graphUndoPoint(host) {
  const origin = host.getBoundingClientRect();
  const left = Math.max(0, origin.left) + 12;
  const top = Math.max(0, origin.top) + 12;
  const right = Math.min(document.documentElement.clientWidth, origin.right) - 12;
  const bottom = Math.min(document.documentElement.clientHeight, origin.bottom) - 12;
  if (right <= left || bottom <= top) return null;
  const nodes = host._cyreg.cy.nodes().map(node => node.renderedBoundingBox());
  const overlays = [...host.closest('.advanced-canvas__stage').querySelectorAll(
    '.advanced-graph-overview, .advanced-graph-legend',
  )].map(el => el.getBoundingClientRect());
  for (let row = 0; row < 15; row += 1) {
    for (let col = 0; col < 15; col += 1) {
      const x = left + (col + 0.5) * (right - left) / 15;
      const y = top + (row + 0.5) * (bottom - top) / 15;
      const covered = nodes.some(box => x >= origin.left + box.x1 - 8 && x <= origin.left + box.x2 + 8
        && y >= origin.top + box.y1 - 8 && y <= origin.top + box.y2 + 8)
        || overlays.some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
      if (covered) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit?.tagName === 'CANVAS' && host.contains(hit)) return { x, y };
    }
  }
  return null;
}
