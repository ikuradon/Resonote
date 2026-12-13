import { describe, expect, it } from 'vitest';

import { htmlToMarkdown, renderMarkdown, stripHtmlTags } from '$shared/utils/html.js';

describe('htmlToMarkdown', () => {
  it('converts links', () => {
    expect(htmlToMarkdown('<a href="https://example.com">click</a>')).toBe(
      '[click](https://example.com)'
    );
  });

  it('converts bold and italic', () => {
    expect(htmlToMarkdown('<strong>bold</strong> and <em>italic</em>')).toBe(
      '**bold** and *italic*'
    );
  });

  it('converts br to newline', () => {
    expect(htmlToMarkdown('line1<br>line2')).toBe('line1\nline2');
  });

  it('strips CDATA markers', () => {
    expect(htmlToMarkdown('<![CDATA[hello world]]>')).toBe('hello world');
  });

  it('decodes XML entities before converting', () => {
    expect(htmlToMarkdown('&lt;p&gt;text&lt;/p&gt;')).toBe('text');
  });

  it('converts list items', () => {
    expect(htmlToMarkdown('<li>item one</li><li>item two</li>')).toBe('- item one\n- item two');
  });
});

describe('renderMarkdown', () => {
  it('converts links to anchor tags', () => {
    const result = renderMarkdown('[click](https://example.com)');
    expect(result).toBe(
      '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">click</a>'
    );
  });

  it('does not double-encode & in URLs', () => {
    const result = renderMarkdown('[video](https://example.com/watch?v=abc&t=42)');
    expect(result).toContain('href="https://example.com/watch?v=abc&amp;t=42"');
    expect(result).not.toContain('&amp;amp;');
  });

  it('preserves & in URL with multiple params', () => {
    const result = renderMarkdown('[link](https://x.com?a=1&b=2&c=3)');
    expect(result).toContain('href="https://x.com/?a=1&amp;b=2&amp;c=3"');
    expect(result).not.toContain('&amp;amp;');
  });

  it('escapes & in plain text correctly', () => {
    const result = renderMarkdown('A & B');
    expect(result).toBe('A &amp; B');
  });

  it('escapes < and > in plain text', () => {
    const result = renderMarkdown('a < b > c');
    expect(result).toBe('a &lt; b &gt; c');
  });

  it('converts bold syntax', () => {
    expect(renderMarkdown('**bold**')).toBe('<strong>bold</strong>');
  });

  it('converts italic syntax', () => {
    expect(renderMarkdown('*italic*')).toBe('<em>italic</em>');
  });

  it('converts newlines to br', () => {
    expect(renderMarkdown('line1\nline2')).toBe('line1<br>line2');
  });

  it('converts list items', () => {
    expect(renderMarkdown('- item')).toBe('<li>item</li>');
  });

  it('blocks javascript: URLs', () => {
    const result = renderMarkdown('[xss](javascript:alert(1))');
    expect(result).not.toContain('href');
    expect(result).not.toContain('javascript:');
  });

  it('blocks obfuscated javascript: URLs with control characters', () => {
    const result = renderMarkdown('[xss](java\tscript:alert(1))');
    expect(result).not.toContain('href');
  });

  it('blocks data: URLs', () => {
    const result = renderMarkdown('[xss](data:text/html;base64,PHNjcmlwdD4=)');
    expect(result).not.toContain('href');
  });

  it('escapes HTML in link text', () => {
    const result = renderMarkdown('[<script>](https://example.com)');
    expect(result).toContain('&lt;script&gt;');
    expect(result).not.toContain('<script>');
  });
});

describe('stripHtmlTags', () => {
  it('should strip HTML tags from text', () => {
    expect(stripHtmlTags('<b>bold</b> text')).toBe('bold text');
  });

  it('should decode HTML entities', () => {
    expect(stripHtmlTags('Tom &amp; Jerry')).toBe('Tom & Jerry');
  });

  it('should strip XSS payloads', () => {
    expect(stripHtmlTags('<img src=x onerror="alert(1)">My Podcast')).toBe('My Podcast');
  });

  it('should handle CDATA wrappers', () => {
    expect(stripHtmlTags('<![CDATA[My Title]]>')).toBe('My Title');
  });

  it('should return empty string for empty input', () => {
    expect(stripHtmlTags('')).toBe('');
  });

  it('should preserve plain text', () => {
    expect(stripHtmlTags('Hello World')).toBe('Hello World');
  });

  it('should strip entity-encoded HTML tags', () => {
    expect(stripHtmlTags('&lt;script&gt;alert(1)&lt;/script&gt;Safe')).toBe('alert(1)Safe');
  });
});

describe('renderMarkdown link hardening', () => {
  const hrefOf = (html: string): string | null => {
    const match = html.match(/href="([^"]*)"/);
    return match ? match[1] : null;
  };

  it.each([
    ['tab inside scheme', 'java\tscript:alert(1)'],
    ['LF inside scheme', 'java\nscript:alert(1)'],
    ['CR inside scheme', 'java\rscript:alert(1)'],
    ['leading NUL', '\x00javascript:alert(1)'],
    ['leading C0 control', '\x01javascript:alert(1)'],
    ['leading unit separator', '\x1fjavascript:alert(1)'],
    ['leading space', ' javascript:alert(1)'],
    ['mixed case', 'JaVaScRiPt:alert(1)'],
    ['vbscript', 'vbscript:msgbox(1)'],
    ['data', 'data:text/html,hi'],
    ['file', 'file:///etc/passwd'],
    ['blob', 'blob:https://example.com/uuid'],
    ['unlisted scheme', 'intent://example'],
    ['relative path', '/settings'],
    ['bare relative', 'page.html'],
    ['fragment', '#top'],
    ['protocol-relative', '//evil.example'],
    ['backslash protocol-relative', '\\\\evil.example'],
    ['schemeless host', 'example.com/a'],
    ['numeric entity colon', 'javascript&#58;alert(1)'],
    ['hex entity letter', '&#x6A;avascript:alert(1)'],
    ['named entity colon', 'javascript&colon;alert(1)'],
    ['empty host', 'http://']
  ])('renders %s as plain text', (_name, url) => {
    const result = renderMarkdown(`[label](${url})`);
    expect(result).not.toContain('<a ');
    expect(result).not.toContain('href');
    expect(result).toContain('label');
  });

  it.each([
    '<a href="javascript&#58;alert(1)">x</a>',
    '<a href="&#x6A;avascript:alert(1)">x</a>',
    '<a href="&amp;#106;avascript:alert(1)">x</a>',
    '&lt;a href=&quot;java\tscript:alert(1)&quot;&gt;x&lt;/a&gt;',
    '<a href="java\nscript:alert(1)">x</a>',
    '<a href="\x01javascript:alert(1)">x</a>'
  ])('does not link %j converted from HTML', (html) => {
    const result = renderMarkdown(htmlToMarkdown(html));
    expect(result).not.toContain('href');
  });

  it.each([
    ['http://example.com', 'http://example.com/'],
    ['HTTPS://Example.COM/Path', 'https://example.com/Path'],
    ['https://example.com/a b', 'https://example.com/a%20b'],
    ['https://exa\tmple.com/a\nb', 'https://example.com/ab'],
    ['https://example.com/?a=1&b=2', 'https://example.com/?a=1&amp;b=2']
  ])('links %j with a canonical href', (url, expected) => {
    expect(hrefOf(renderMarkdown(`[label](${url})`))).toBe(expected);
  });

  it.each([
    'https://example.com/"onmouseover="alert(1)',
    "https://example.com/'onmouseover='alert(1)",
    'https://example.com/"><img src=x onerror=alert(1>',
    'https://example.com/?q="><script>',
    'https://example.com/#"\'><b>'
  ])('keeps %j inside the href attribute', (url) => {
    const container = renderMarkdown(`[label](${url})`);
    expect(container).toMatch(
      /^<a href="[^"'<>]*" target="_blank" rel="noopener noreferrer">label<\/a>/
    );
  });

  it.each([
    '[label](https://example.com/*a*/**b**)',
    '**[label](https://example.com/a**)**',
    '*before [label](https://example.com/*) after',
    '- [label](https://example.com/*x)\\nnext*'
  ])('never injects markup into the href for %j', (markdown) => {
    const href = hrefOf(renderMarkdown(markdown));
    expect(href).not.toBeNull();
    expect(href).not.toMatch(/[<>*]/);
  });

  it('keeps emphasis inside link text', () => {
    expect(renderMarkdown('[**bold**](https://example.com)')).toContain(
      '><strong>bold</strong></a>'
    );
  });
});
