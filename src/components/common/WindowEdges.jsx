import './WindowEdges.css';

const EDGES = ['n', 'e', 's', 'w', 'ne', 'se', 'sw', 'nw'];

export function WindowEdges({ onResize }) {
  return EDGES.map(edge => (
    <div key={edge} aria-hidden="true" className={`aw-edge aw-edge-${edge}`}
      style={{ cursor: edge + '-resize' }} onPointerDown={event => onResize(event, edge)} />
  ));
}
