// AFD-464: what an approval or an end of a run told the person, as the server's pages show it
// (AFS-395, AFS-419): Markdown and HTML the flow's playbook rendered from the run's values, made
// HTML here and nowhere else, through an allowlist. Safe: text marks, lists, tables and links.
// Trusted (`afd.run.summaryHtml`, for flows from your own sources): also styles, classes and
// pictures. Never scripts, event handlers, forms, frames or <style> elements; the webview's
// content policy blocks them again.
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { type MouseEvent, useMemo } from 'react';
import type { SummaryHtml as Level } from '../../core/protocol';
import { send } from '../bus';

const TAGS = [
  ...['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'div', 'span'],
  ...['strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'code', 'kbd', 'sub', 'sup', 'small'],
  ...['mark', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'details', 'summary', 'a'],
  ...['table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
];
/** Not addresses: the sanitiser must not hold their values to the link rule below. */
const PLAIN_ATTRS = ['title', 'colspan', 'rowspan', 'align', 'start', 'open'];
const ATTRS = ['href', ...PLAIN_ATTRS];
const TRUSTED_TAGS = [...TAGS, 'img'];
const TRUSTED_PLAIN = [...PLAIN_ATTRS, 'style', 'class', 'alt', 'width', 'height'];
const TRUSTED_ATTRS = ['href', 'src', ...TRUSTED_PLAIN];

/** The summary as HTML that is safe to put in the panel at `level`. */
export function summaryHtml(text: string, level: Level = 'safe'): string {
  const html = marked.parse(text, { async: false, gfm: true }) as string;
  const trusted = level === 'trusted';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: trusted ? TRUSTED_TAGS : TAGS,
    ALLOWED_ATTR: trusted ? TRUSTED_ATTRS : ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ADD_URI_SAFE_ATTR: trusted ? TRUSTED_PLAIN : PLAIN_ATTRS,
    // A picture's data: address is DOMPurify's own allowance for img, never a link's.
    ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
  });
}

/** A link in a summary: the host opens it outside (only one the run's summaries hold). */
function open(e: MouseEvent<HTMLDivElement>) {
  const link = (e.target as Element).closest?.('a[href]');
  if (!link) return;
  e.preventDefault();
  e.stopPropagation();
  send({ type: 'openLink', url: link.getAttribute('href') ?? '' });
}

export function SummaryHtml({ text, level }: { text: string; level: Level }) {
  const html = useMemo(() => summaryHtml(text, level), [text, level]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: the clicks are on the links inside, which take the keyboard themselves
    <div
      className="afd-summary-html"
      onClick={open}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitised by summaryHtml just above; the one place a run's own HTML is shown
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
