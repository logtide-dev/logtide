import { describe, it, expect } from 'vitest';
import { renderMarkdown } from './markdown';

function dom(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  return el;
}

describe('renderMarkdown', () => {
  it('renders common markdown', () => {
    const el = dom(renderMarkdown('**bold** and `code`\n\n- one\n- two\n\n## Title'));
    expect(el.querySelector('strong')?.textContent).toBe('bold');
    expect(el.querySelector('code')?.textContent).toBe('code');
    expect(el.querySelectorAll('li')).toHaveLength(2);
    expect(el.querySelector('h2')?.textContent).toBe('Title');
  });

  it('renders fenced code and tables', () => {
    const el = dom(renderMarkdown('```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |'));
    expect(el.querySelector('pre code')?.textContent).toContain('const a = 1;');
    expect(el.querySelectorAll('td')).toHaveLength(2);
  });

  it('escapes raw html and drops scripts and handlers', () => {
    const out = renderMarkdown('<script>alert(1)</script><img src=x onerror=alert(1)><b onclick="x()">hi</b>');
    const el = dom(out);
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('img')).toBeNull();
    expect(out).not.toMatch(/<script|<img/i);
    expect(el.querySelector('[onerror],[onclick]')).toBeNull();
    expect(el.textContent).toContain('alert(1)');
  });

  it('drops javascript: and data: links but keeps https links, opened safely', () => {
    const el = dom(renderMarkdown('[bad](javascript:alert(1)) [data](data:text/html,x) [ok](https://example.com)'));
    const links = [...el.querySelectorAll('a')];
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).not.toContain('javascript:alert(1)');
    expect(hrefs.some((h) => h?.startsWith('data:'))).toBe(false);
    const ok = links.find((a) => a.getAttribute('href') === 'https://example.com')!;
    expect(ok.getAttribute('target')).toBe('_blank');
    expect(ok.getAttribute('rel')).toContain('noopener');
  });

  it('never loads images, not even markdown ones', () => {
    const el = dom(renderMarkdown('![x](https://evil.example/pixel.png)'));
    expect(el.querySelector('img')).toBeNull();
  });

  it('keeps plain text and line breaks', () => {
    const el = dom(renderMarkdown('line one\nline two'));
    expect(el.querySelector('br')).not.toBeNull();
  });

  it('handles an unfinished fence from a truncated text', () => {
    const el = dom(renderMarkdown('text\n\n```py\nprint(1)'));
    expect(el.querySelector('pre')).not.toBeNull();
  });
});
