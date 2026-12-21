import { Marked } from 'marked';
import DOMPurify from 'dompurify';

// GitHub-flavoured subset: model answers use headings, lists, code, tables and links.
// Raw HTML in the source is escaped by the renderer below, then the result is sanitized again.
const parser = new Marked({ gfm: true, breaks: true, async: false });
parser.use({
  renderer: {
    html: ({ text }) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  },
});

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'hr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input',
];
// No img (a tracking pixel in a model answer would load on view), no style, no event handlers.
const ALLOWED_ATTR = ['href', 'title', 'type', 'checked', 'disabled', 'class'];

let hooked = false;
function ensureHook(): void {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer nofollow');
    }
    // Only checkboxes of task lists survive.
    if (node.tagName === 'INPUT' && node.getAttribute('type') !== 'checkbox') node.remove();
  });
}

/** Markdown to sanitized HTML, safe for `{@html}`. Needs a DOM (the app runs with ssr off). */
export function renderMarkdown(source: string): string {
  ensureHook();
  const html = parser.parse(source) as string;
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|#|\/)/i,
  });
}
