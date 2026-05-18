import { describe, expect, it } from 'vitest';
import { markdownToHtml } from '../src/webview/markdown';

describe('markdownToHtml', () => {
  it('emits a pending non-table pipe row before a following heading', () => {
    const html = markdownToHtml('| not | a table |\n# Next');

    expect(html.indexOf('<p>not | a table</p>')).toBeLessThan(html.indexOf('<h1>Next</h1>'));
  });

  it('emits a pending non-table pipe row before a following code block', () => {
    const html = markdownToHtml('| not | a table |\n```\ncode\n```');

    expect(html.indexOf('<p>not | a table</p>')).toBeLessThan(html.indexOf('<pre><code>'));
  });
});
