// Shared right-click menu behaviour: every menu is a `.ctx-menu` element shown
// with the `show` class. Only one top-level menu is open at a time, menus are
// kept inside the window, and Escape / window blur / resize close them.

const MARGIN = 6;

/** Close every open menu (or every one except `keep`). */
export function closeMenus(keep = null) {
  document.querySelectorAll('.ctx-menu.show').forEach(m => { if (m !== keep) m.classList.remove('show'); });
}

/** Open `el` at the pointer (x, y), shifted/flipped so it stays on screen. */
export function placeMenu(el, x, y) {
  closeMenus(el);
  el.style.left = '0px';
  el.style.top = '0px';
  el.classList.add('show');
  const r = el.getBoundingClientRect();
  const left = x + r.width + MARGIN > window.innerWidth ? x - r.width : x;
  const top = y + r.height + MARGIN > window.innerHeight ? y - r.height : y;
  el.style.left = Math.max(MARGIN, Math.min(left, window.innerWidth - r.width - MARGIN)) + 'px';
  el.style.top = Math.max(MARGIN, Math.min(top, window.innerHeight - r.height - MARGIN)) + 'px';
}

/** Open submenu `sub` beside the menu item `item` (right side, or left if no room). */
export function placeSubmenu(sub, item) {
  sub.style.left = '0px';
  sub.style.top = '0px';
  sub.classList.add('show');
  const a = item.getBoundingClientRect();
  const parent = item.closest('.ctx-menu')?.getBoundingClientRect() || a;
  const r = sub.getBoundingClientRect();
  let left = parent.right + 2;
  if (left + r.width + MARGIN > window.innerWidth) left = parent.left - r.width - 2;
  const top = Math.min(a.top - 4, window.innerHeight - r.height - MARGIN);
  sub.style.left = Math.max(MARGIN, left) + 'px';
  sub.style.top = Math.max(MARGIN, top) + 'px';
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.querySelector('.ctx-menu.show')) {
    closeMenus();
    e.stopPropagation();
  }
}, true);
window.addEventListener('blur', () => closeMenus());
window.addEventListener('resize', () => closeMenus());
