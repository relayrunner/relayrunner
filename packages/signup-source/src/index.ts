/** The query parameter that carries a source between our pages, as formatSource writes it. */
export const SOURCE_PARAM = "rr_from";

const FIELDS = ["utm_source", "utm_medium", "utm_campaign", "referrer", "page"] as const;
const MAX_VALUE = 100;
const MAX_LENGTH = 1000;

/** Where someone first arrived from. */
export interface SignupSource {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  /** The host of the site that linked to us. */
  referrer?: string;
  /** The page they arrived on, as host and path. */
  page?: string;
}

// Control characters would let a crafted link write lines into Slack or a log.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

const clean = (value: string | null | undefined) =>
  value?.replace(CONTROL, "").trim().slice(0, MAX_VALUE) || undefined;

/** Keeps the known fields that have a value, trimmed to a sane length. */
export function toSource(fields: Partial<Record<keyof SignupSource, string | null>>): SignupSource {
  const source: SignupSource = {};
  for (const field of FIELDS) {
    const value = clean(fields[field]);
    if (value) source[field] = value;
  }
  return source;
}

export function formatSource(source: SignupSource): string {
  return new URLSearchParams(Object.entries(toSource(source))).toString();
}

/** Reads formatSource's text. Anyone can write one in a link, so nothing in it is trusted. */
export function parseSource(value: unknown): SignupSource | null {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return null;
  const params = new URLSearchParams(value);
  const source = toSource(Object.fromEntries(FIELDS.map((field) => [field, params.get(field)])));
  return Object.keys(source).length > 0 ? source : null;
}

/** The one name to sort signups by: the campaign's source, else the linking site, else "direct". */
export const sourceName = (source: SignupSource) =>
  source.utm_source ?? source.referrer ?? "direct";
