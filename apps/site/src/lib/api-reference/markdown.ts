/*
 * The small Markdown subset OpenAPI descriptions use (paragraphs, headings, lists, tables, code,
 * bold and links), rendered to HTML for the API reference. Text is escaped before any markup is
 * added, so a description can't inject HTML.
 */

const escape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const inline = (s: string): string =>
  escape(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g, (_m, text, href) => {
      const url = href.replace(/^https:\/\/relayrunner\.dev(?=\/)/, "");
      return `<a href="${url}">${text}</a>`;
    })
    .replace(/(^|[\s(])(https:\/\/[^\s)<]+[^\s).,<])/g, '$1<a href="$2">$2</a>');

const cells = (row: string): string[] =>
  row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

export const markdown = (src: string | undefined, headingLevel = 3): string => {
  if (!src) return "";
  const out: string[] = [];
  const blocks = src.trim().split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n");
    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[0] ?? "");
    if (heading && lines.length === 1) {
      const level = Math.min(6, headingLevel + heading[1].length - 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (lines.every((l) => /^\s*[-*]\s+/.test(l) || /^\s{2,}\S/.test(l))) {
      const items = block
        .split(/\n(?=\s*[-*]\s+)/)
        .map((l) => `<li>${inline(l.replace(/^\s*[-*]\s+/, ""))}</li>`);
      out.push(`<ul>${items.join("")}</ul>`);
    } else if (
      lines.length >= 2 &&
      lines.every((l) => l.trim().startsWith("|")) &&
      /^\|?\s*-/.test(lines[1])
    ) {
      const head = cells(lines[0])
        .map((c) => `<th>${inline(c)}</th>`)
        .join("");
      const body = lines
        .slice(2)
        .map(
          (l) =>
            `<tr>${cells(l)
              .map((c) => `<td>${inline(c)}</td>`)
              .join("")}</tr>`,
        )
        .join("");
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
    } else {
      out.push(`<p>${inline(block.replace(/\n/g, " "))}</p>`);
    }
  }
  return out.join("\n");
};
