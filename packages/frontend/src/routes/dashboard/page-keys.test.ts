// @vitest-environment node
//
// Walks the pages: what a common shortcut acts on must carry it (see utils/page-shortcuts).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const files = (readdirSync(HERE, { recursive: true }) as string[])
  .filter((f) => f.endsWith('.svelte'))
  .map((f) => f.replace(/\\/g, '/'));
const read = (f: string) => readFileSync(path.join(HERE, f), 'utf8');

/** Buttons with a plus that are not the main one of their page, by the text on them. */
const NOT_MAIN = [
  'Create receiver', // C is for the API key above it
  'Invite someone', // the same as the button of the header
  'Add', // submits the form it is in
];

/** Every button that shows a plus, with its opening tag and its text. */
function createButtons(source: string) {
  return source
    .split('<Button')
    .slice(1)
    .map((rest) => rest.split('</Button>')[0])
    .filter((button) => /<(Plus|UserPlus)\b/.test(button))
    // One that is always off has nothing to press.
    .filter((button) => !/\sdisabled(\s|>)/.test(button.split('<Plus')[0]))
    .map((button) => ({
      keyed: button.includes('PAGE_KEYS.create'),
      text: button.split(/<(?:Plus|UserPlus)\b[^>]*>/)[1].trim(),
    }));
}

describe('keys of the pages', () => {
  it('finds the pages', () => expect(files.filter((f) => f.endsWith('+page.svelte')).length).toBeGreaterThan(60));

  it('the button that creates something has C', () => {
    const missing = files.flatMap((f) =>
      createButtons(read(f)).filter((b) => !b.keyed && !NOT_MAIN.includes(b.text)).map((b) => `${f}: ${b.text}`),
    );
    expect(missing).toEqual([]);
  });

  it('a search field is a ListSearch or has /', () => {
    const missing = files.filter((f) => /<Input[^>]*(type="search"|placeholder="Search)/.test(read(f)) && !read(f).includes('PAGE_KEYS.search'));
    expect(missing).toEqual([]);
  });

  it('a page inside another one leads back with U: its header has breadcrumbs', () => {
    const inside = files.filter((f) => f.includes(']/+page.svelte') || f.endsWith('/new/+page.svelte'));
    const missing = inside.filter((f) => /<(PageHeader|SecurityHeader)\b/.test(read(f)) && !read(f).includes('breadcrumbs'));
    expect(missing).toEqual([]);
  });
});
