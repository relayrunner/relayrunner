// Tags that start a new line, and the ones whose contents nobody reads.
const BREAKS = /^(?:address|blockquote|br|div|dl|h[1-6]|hr|li|ol|p|pre|section|table|tr|ul)$/;
const HIDDEN = /^(?:head|script|style|title)$/;
const ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

/**
 * The words of an HTML email, for one sent without a plain text version. Plain text, never safe to
 * use as HTML. Reads the input once from start to end, so no email can make it slow.
 */
export function htmlText(html: string) {
  let text = "";
  let hidden: string | null = null;
  const token = /<!--|<(\/?)([a-z][a-z0-9]*)[^<>]*>|<[^<>]*>?|[^<]+/gi;
  for (let match = token.exec(html); match; match = token.exec(html)) {
    const [part, close, tag] = match;
    const name = tag?.toLowerCase();
    if (part === "<!--") {
      const end = html.indexOf("-->", token.lastIndex);
      if (end < 0) break;
      token.lastIndex = end + 3;
    } else if (name) {
      if (hidden) hidden = close && name === hidden ? null : hidden;
      else if (HIDDEN.test(name)) hidden = close ? null : name;
      else if (BREAKS.test(name)) text += "\n";
    } else if (!hidden && !part.startsWith("<")) {
      text += part.replace(/\s+/g, " ");
    }
  }
  return text
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (all, decimal, hex, entity) => {
      if (entity) return ENTITIES[entity.toLowerCase()] ?? all;
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\n[ \t]+/g, "\n")
    .trim();
}
