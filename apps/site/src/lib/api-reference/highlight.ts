/*
 * Light syntax colors for the API reference's code panels: JSON and the curl examples. Returns
 * escaped HTML with <span class="t-…"> around keys, strings, numbers, literals and flags.
 */

const escape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const TOKENS =
  /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?\b)|(^|\s)(-[A-Za-z]\b|curl\b)/gm;

export const highlight = (code: string): string => {
  let out = "";
  let last = 0;
  for (const m of code.matchAll(TOKENS)) {
    const at = m.index ?? 0;
    out += escape(code.slice(last, at));
    if (m[1])
      out += `<span class="${m[2] ? "t-key" : "t-str"}">${escape(m[1])}</span>${m[2] ?? ""}`;
    else if (m[3]) out += `<span class="t-lit">${m[3]}</span>`;
    else if (m[4]) out += `<span class="t-num">${m[4]}</span>`;
    else out += `${m[5]}<span class="t-flag">${m[6]}</span>`;
    last = at + m[0].length;
  }
  return out + escape(code.slice(last));
};
