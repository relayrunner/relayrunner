import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { eq } from "drizzle-orm";
import { app } from "./app.ts";
import { createDb, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import { signupSources } from "./signup-source.ts";
import { createTestEnv } from "./testing.ts";

const production = "https://app.relayrunner.dev";

let env: Env;

beforeAll(async () => {
  env = await createTestEnv({ env: { BETTER_AUTH_URL: production } });
});

afterEach(() => vi.unstubAllGlobals());

/** Signs in with GitHub as `id`, the way the sign-in page does, and returns the user's id. */
async function signIn(id: number, additionalData?: Record<string, unknown>) {
  const started = await app.request(
    `${production}/api/auth/sign-in/social`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: production },
      body: JSON.stringify({ provider: "github", callbackURL: "/overview", additionalData }),
    },
    env,
  );
  const { url } = (await started.json()) as { url: string };
  const cookie = started.headers
    .getSetCookie()
    .map((set) => set.split(";")[0])
    .join("; ");
  const realFetch = globalThis.fetch;
  const email = `person${id}@example.com`;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const { href } = new URL(input instanceof Request ? input.url : input.toString());
    if (href === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "gho_new", token_type: "bearer" });
    if (href === "https://api.github.com/user")
      return Response.json({ id, login: `person${id}`, name: "Person", email: null });
    if (href === "https://api.github.com/user/emails")
      return Response.json([{ email, primary: true, verified: true }]);
    if (href.startsWith("https://api.github.com/user/installations"))
      return Response.json({ total_count: 0, installations: [] });
    return realFetch(input, init);
  });
  const state = new URL(url).searchParams.get("state")!;
  const back = await app.request(
    `${production}/api/auth/callback/github?code=abc&state=${encodeURIComponent(state)}`,
    { headers: { cookie } },
    env,
  );
  vi.unstubAllGlobals();
  expect(back.headers.get("location")).toBe("/overview");
  const [user] = await createDb(env.DB)
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  return user!.id;
}

const sourceFor = async (userId: string) =>
  (await signupSources(createDb(env.DB), [userId])).get(userId);

test("a new user keeps the source their sign-in carried, and later sign-ins don't change it", async () => {
  const id = await signIn(1, { source: "utm_source=producthunt&page=relayrunner.dev%2F" });
  expect(await sourceFor(id)).toEqual({ utm_source: "producthunt", page: "relayrunner.dev/" });
  await signIn(1, { source: "referrer=t.co" });
  expect(await sourceFor(id)).toEqual({ utm_source: "producthunt", page: "relayrunner.dev/" });
});

test("signs up without a source, or with one that isn't a source", async () => {
  expect(await sourceFor(await signIn(2))).toBeUndefined();
  expect(await sourceFor(await signIn(3, { source: { nested: true } }))).toBeUndefined();
  expect(await sourceFor(await signIn(4, { source: "x".repeat(5000) }))).toBeUndefined();
});
