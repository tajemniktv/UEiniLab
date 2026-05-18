export function markdownToHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const html: string[] = [];
  let inList = false;
  let inTable = false;
  let inCodeBlock = false;
  const closeList = (): void => {
    if (inList) {
      html.push('</ul>');
      inList = false;
    }
  };
  const closeTable = (): void => {
    if (inTable) {
      html.push('</tbody></table>');
      inTable = false;
    }
  };
  for (const line of lines) {
    if (line.startsWith('```')) {
      closeList();
      closeTable();
      if (inCodeBlock) {
        html.push('</code></pre>');
        inCodeBlock = false;
      } else {
        html.push('<pre><code>');
        inCodeBlock = true;
      }
      continue;
    }
    if (inCodeBlock) {
      html.push(`${escapeHtml(line)}\n`);
      continue;
    }
    if (line.startsWith('# ')) {
      closeList();
      closeTable();
      html.push(`<h1>${inlineMarkdown(line.slice(2))}</h1>`);
      continue;
    }
    if (line.startsWith('## ')) {
      closeList();
      closeTable();
      html.push(`<h2>${inlineMarkdown(line.slice(3))}</h2>`);
      continue;
    }
    if (line.startsWith('### ')) {
      closeList();
      closeTable();
      html.push(`<h3>${inlineMarkdown(line.slice(4))}</h3>`);
      continue;
    }
    if (/^\s*\|/.test(line)) {
      closeList();
      const cells = parseTableCells(line);
      if (cells.length === 0 || cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()))) continue;
      if (!inTable) {
        html.push('<table><tbody>');
        inTable = true;
      }
      html.push(`<tr>${cells.map((cell) => `<td>${inlineMarkdown(cell.trim())}</td>`).join('')}</tr>`);
      continue;
    }
    const listItem = line.match(/^\s*-\s+(.+)$/);
    if (listItem) {
      closeTable();
      if (!inList) {
        html.push('<ul>');
        inList = true;
      }
      html.push(`<li>${inlineMarkdown(listItem[1])}</li>`);
      continue;
    }
    if (!line.trim()) {
      closeList();
      closeTable();
      continue;
    }
    closeList();
    closeTable();
    html.push(`<p>${inlineMarkdown(line)}</p>`);
  }
  closeList();
  closeTable();
  if (inCodeBlock) html.push('</code></pre>');
  return html.join('');
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);
}

function parseTableCells(line: string): string[] {
  const trimmed = line.trim();
  const withoutOuterPipes = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return withoutOuterPipes.split('|').map((cell) => cell.trim());
}

function inlineMarkdown(value: string): string {
  return escapeHtml(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, href: string) => renderMarkdownLink(label, href));
}

function renderMarkdownLink(label: string, href: string): string {
  const safeHref = toSafeMarkdownHref(href);
  if (!safeHref) return label;
  return `<a href="${safeHref}" rel="noopener noreferrer">${label}</a>`;
}

function toSafeMarkdownHref(href: string): string | undefined {
  const decoded = decodeHtmlEntities(href.trim());
  if (!/^https?:\/\//i.test(decoded)) return undefined;
  return escapeHtml(decoded);
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
