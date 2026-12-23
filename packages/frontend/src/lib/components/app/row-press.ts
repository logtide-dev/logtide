/** Text in a row can be selected: a press that moves is a drag, not a click. Shared by the lists. */
const DRAG_PX = 4;

let start: { x: number; y: number } | null = null;

/** On `mousedown` of the rows. */
export function pressRow(event: MouseEvent) {
  start = { x: event.clientX, y: event.clientY };
  // A link would be dragged as a whole instead of having its text selected.
  const link = (event.target as HTMLElement | null)?.closest?.('a');
  if (link) link.draggable = false;
}

/** True for the click that ends a selection. A click from the keyboard or from code never is one. */
export function endsSelection(event: MouseEvent): boolean {
  if (!start || event.detail === 0) return false;
  const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_PX;
  return moved && !!window.getSelection()?.toString();
}

/** On `click`, in the capture phase: letting go over a link after a selection does not follow it. */
export function keepSelection(event: MouseEvent) {
  if (!endsSelection(event)) return;
  event.preventDefault();
  event.stopPropagation();
}

/** On `pointerover`: a text that is cut says all of it in its title. */
export function titleWhenCut(event: Event) {
  const el = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.truncate, [data-cut]');
  if (!el || (el.title && el.dataset.cutTitle === undefined)) return;
  if (el.scrollWidth > el.clientWidth) {
    el.title = el.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    el.dataset.cutTitle = '';
  } else if (el.dataset.cutTitle !== undefined) {
    el.removeAttribute('title');
    delete el.dataset.cutTitle;
  }
}
