import { describe, expect, it, vi } from "vitest";
import { addLoopsContact, splitName } from "./loops.ts";

const contact = { id: "user_1", email: "a@example.com", name: "Ada Lovelace" };

describe("addLoopsContact", () => {
  it("does nothing without LOOPS_API_KEY", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await addLoopsContact({}, contact, fetcher);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("upserts the contact by user id and email, never setting subscribed", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
    await addLoopsContact({ LOOPS_API_KEY: "key" }, contact, fetcher);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://app.loops.so/api/v1/contacts/update");
    expect(init?.method).toBe("PUT");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer key");
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      email: "a@example.com",
      userId: "user_1",
      firstName: "Ada",
      lastName: "Lovelace",
      source: "signup",
      userGroup: "early-users",
    });
    expect(body).not.toHaveProperty("subscribed");
  });

  it("logs instead of throwing when Loops fails or can't be reached", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      addLoopsContact(
        { LOOPS_API_KEY: "key" },
        contact,
        vi.fn<typeof fetch>(async () => new Response("bad", { status: 400 })),
      ),
    ).resolves.toBeUndefined();
    await expect(
      addLoopsContact(
        { LOOPS_API_KEY: "key" },
        contact,
        vi.fn<typeof fetch>(async () => {
          throw new Error("offline");
        }),
      ),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe("splitName", () => {
  it("splits at the first space, leaving out a missing part", () => {
    expect(splitName("Ada Lovelace")).toEqual({ firstName: "Ada", lastName: "Lovelace" });
    expect(splitName("Mary Ann  Evans")).toEqual({ firstName: "Mary", lastName: "Ann Evans" });
    expect(splitName("octocat")).toEqual({ firstName: "octocat", lastName: undefined });
    expect(splitName("  ")).toEqual({ firstName: undefined, lastName: undefined });
    expect(splitName(null)).toEqual({ firstName: undefined, lastName: undefined });
  });
});
