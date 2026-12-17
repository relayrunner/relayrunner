// Calls to the provider. Every answer is kept, so the rules that look across the whole run (error
// shapes, a JIT config sent back) can check them at the end.

export interface Answer {
  status: number;
  body: unknown;
  text: string;
  ms: number;
}

export interface Seen extends Answer {
  method: string;
  path: string;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class Client {
  readonly seen: Seen[] = [];

  readonly base: string;
  private readonly key: string;
  private readonly fetcher: Fetch;
  private readonly now: () => number;

  constructor(base: string, key: string, fetcher: Fetch = fetch, now: () => number = Date.now) {
    this.base = base;
    this.key = key;
    this.fetcher = fetcher;
    this.now = now;
  }

  /** A call under `{base}/v1`. `key: null` sends no Authorization header. */
  async call(
    method: string,
    path: string,
    options: { body?: unknown; key?: string | null; idempotencyKey?: string } = {},
  ): Promise<Answer> {
    const headers: Record<string, string> = { accept: "application/json" };
    const key = options.key === undefined ? this.key : options.key;
    if (key !== null) headers.authorization = `Bearer ${key}`;
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;
    const started = this.now();
    const res = await this.fetcher(`${this.base}/v1${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const answer = { status: res.status, body, text, ms: this.now() - started };
    this.seen.push({ ...answer, method, path });
    return answer;
  }

  /** A plain GET of any URL, with no key: the public price file. */
  async get(url: string): Promise<Answer> {
    const started = this.now();
    const res = await this.fetcher(url, { headers: { accept: "application/json" } });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: res.status, body, text, ms: this.now() - started };
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One line describing an answer, for a failure's detail. */
export const describe = (a: Answer) =>
  `got ${a.status} ${a.text.length > 200 ? `${a.text.slice(0, 200)}…` : a.text}`.trim();
