import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CurrentWorkspace } from "@/lib/workspace";

const readSession = vi.fn();
const getCurrentWorkspace = vi.fn();
vi.mock("@/lib/api", () => ({ onApiError: vi.fn(), api: vi.fn() }));
vi.mock("@/lib/auth-client", () => ({
  authClient: {},
  organization: {},
  readSession: () => readSession(),
}));
vi.mock("@/lib/workspace", () => ({ getCurrentWorkspace: () => getCurrentWorkspace() }));
vi.mock("@/lib/analytics", () => ({ resetAnalytics: vi.fn(), stopAnalytics: vi.fn() }));

const DAY = 86_400_000;
const user = (name = "Ada", expiresAt = new Date(Date.now() + DAY)) => ({
  session: {
    id: "s1",
    token: "secret",
    ipAddress: "1.2.3.4",
    activeOrganizationId: "w1",
    expiresAt,
  },
  user: { id: "u1", name, email: "a@x" },
});
const workspace = { workspace: { id: "w1", name: "Acme" }, role: "owner" } as CurrentWorkspace;

let script = "/assets/index-a.js";

/** The app as a new page load has it: nothing in memory, only what the browser kept. */
async function load() {
  vi.resetModules();
  return import("./session.ts");
}

/** A visit that reads everything from the API and saves it. */
async function visit() {
  readSession.mockResolvedValue(user());
  getCurrentWorkspace.mockResolvedValue(workspace);
  const session = await load();
  await session.cachedSession();
  await session.cachedWorkspace("w1");
  readSession.mockReset();
  getCurrentWorkspace.mockReset();
}

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  });
  script = "/assets/index-a.js";
  vi.stubGlobal("document", {
    querySelector: () => ({ src: script }),
    addEventListener: () => undefined,
  });
  readSession.mockReset();
  getCurrentWorkspace.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("the copies a reload starts from", () => {
  test("answer the guards before the API does, and are checked behind", async () => {
    await visit();
    const session = await load();
    const onChange = vi.fn();
    session.setOnSessionChange(onChange);
    readSession.mockResolvedValue(user("Ada L."));
    getCurrentWorkspace.mockReturnValue(new Promise(() => undefined));
    session.restoreSession();
    const first = await Promise.all([session.cachedSession(), session.cachedWorkspace("w1")]);
    expect(first[0]?.user.name).toBe("Ada");
    expect(first[1]).toEqual(workspace);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect((await session.cachedSession())?.user.name).toBe("Ada L.");
  });

  test("leave out the session's token and address", async () => {
    await visit();
    const saved = localStorage.getItem("relayrunner:shell");
    expect(saved).toContain("Ada");
    expect(saved).not.toContain("secret");
    expect(saved).not.toContain("1.2.3.4");
  });

  test("aren't used by another build, for an expired session, or after signing out", async () => {
    await visit();
    script = "/assets/index-b.js";
    let session = await load();
    readSession.mockResolvedValue(null);
    session.restoreSession();
    expect(await session.cachedSession()).toBeNull();

    script = "/assets/index-a.js";
    readSession.mockResolvedValue(user("Ada", new Date(Date.now() - DAY)));
    session = await load();
    await session.cachedSession();
    session = await load();
    readSession.mockResolvedValue(null);
    session.restoreSession();
    expect(await session.cachedSession()).toBeNull();

    await visit();
    session = await load();
    session.forgetSession();
    readSession.mockResolvedValue(null);
    session.restoreSession();
    expect(await session.cachedSession()).toBeNull();
  });
});
