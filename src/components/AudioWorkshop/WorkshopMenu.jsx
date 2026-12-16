// Menu flottant de l'atelier (maquette `.menu`) : clic droit sur la ligne de temps et « Poser ▾ ». Les items sont des
// données (`workshopMenus.js`) ; Échap, un appui ailleurs ou le redimensionnement le ferment.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { menuItemKey } from './workshopMenus.js';

/**
 * @param {{ menu: { items: object[], x: number, y: number, anchor?: DOMRect|null }, onPick: (item: object) => void,
 *   onClose: () => void }} props
 */
export function WorkshopMenu({ menu, onPick, onClose }) {
  const ref = useRef(null);
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // Borné à la fenêtre de l'atelier, comme la maquette (`placeFloat`).
    const frame = element.closest('.atelier')?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth };
    const { width, height } = element.getBoundingClientRect();
    let left = menu.anchor ? menu.anchor.left : menu.x;
    let top = menu.anchor ? menu.anchor.bottom + 4 : menu.y;
    if (left + width > frame.right - 8) left = frame.right - 8 - width;
    if (top + height > frame.bottom - 6) top = menu.anchor ? menu.anchor.top - height - 4 : frame.bottom - 6 - height;
    setPosition({ left: Math.max(frame.left + 6, left), top: Math.max(frame.top + 6, top) });
  }, [menu]);

  useEffect(() => {
    const away = (event) => { if (!ref.current?.contains(event.target)) onClose(); };
    const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } };
    window.addEventListener('pointerdown', away, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('pointerdown', away, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return (
    <div ref={ref} className="aw-menu" role="menu" style={position} onContextMenu={(event) => event.preventDefault()}>
      {menu.items.map((item, index) => (item.sep ? (
        <div key={menuItemKey(item, index)} className="sep" role="separator" />
      ) : item.head ? (
        <div key={menuItemKey(item, index)} className="hd">{item.head}</div>
      ) : (
        <button
          key={menuItemKey(item, index)}
          type="button"
          role="menuitem"
          className={`it${item.disabled ? ' dis' : ''}`}
          aria-disabled={item.disabled ? 'true' : undefined}
          onClick={() => { if (!item.disabled) onPick(item); }}
        >
          <span className="tt">{item.label}{item.sub ? <span className="sb">{item.sub}</span> : null}</span>
          {item.key ? <span className="k">{item.key}</span> : null}
        </button>
      )))}
    </div>
  );
}
