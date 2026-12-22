/**
 * jsdom has no layout. This gives it just enough for the tables: the card has a width, and a table is
 * as wide as the columns it shows. `tableWidth` and `cardWidth` then read what a browser would say.
 */
export const WIDTHS = [390, 480, 640, 768, 834, 1024, 1180, 1280, 1366, 1440, 1536, 1680, 1920];

const SIDEBAR = 256;

/** The room of a table in a page: the window less the sidebar (from 1024) and the paddings. */
export const roomAt = (viewport: number) => viewport - (viewport >= 1024 ? SIDEBAR : 0) - 74;

function widthOf(th: Element, column: number): number {
  const has = (name: string) => th.classList.contains(name);
  if (has('max-w-0')) return has('min-w-0') ? 0 : 224;
  // A checkbox, a chevron, a menu.
  if (!th.textContent?.trim()) return 40;
  return th.querySelector(':scope > .sr-only') ? 56 : column;
}

const sum = (box: Element, column: number) =>
  [...box.querySelectorAll('thead th')].reduce((total, th) => total + widthOf(th, column), 0);

/** Makes every card `room()` wide with columns of `column` pixels. Returns the undo. */
export function layoutTables(room: () => number, column = 130): () => void {
  const isBox = (el: Element) => el.firstElementChild?.tagName === 'TABLE';
  const client = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth')!;
  Object.defineProperty(Element.prototype, 'clientWidth', {
    configurable: true,
    get(this: Element) {
      return isBox(this) ? room() : client.get!.call(this);
    },
  });
  Object.defineProperty(Element.prototype, 'scrollWidth', {
    configurable: true,
    get(this: Element) {
      return isBox(this) ? Math.max(room(), sum(this, column)) : scroll.get!.call(this);
    },
  });
  return () => {
    Object.defineProperty(Element.prototype, 'clientWidth', client);
    Object.defineProperty(Element.prototype, 'scrollWidth', scroll);
  };
}

/** True when no table of the page is wider than its card. */
export const tablesFit = () =>
  [...document.querySelectorAll('table')].every((t) => t.parentElement!.scrollWidth <= t.parentElement!.clientWidth);
