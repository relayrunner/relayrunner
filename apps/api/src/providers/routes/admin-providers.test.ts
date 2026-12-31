import { environmentFor } from "../../reports/environments.ts";
import { BASE_CATALOG, type CatalogProvider } from "@relayrunner/providers/catalog";
import { beforeAll, describe, expect, test } from "vitest";
import { app } from "../../app.ts";
import { createDb } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { placeHold } from "../../holds.ts";
import { forgetCatalog, loadCatalog } from "../catalog/provider-catalog.ts";
import * as testing from "../../testing.ts";
import { accessEnv, accessJwt } from "../../testing-access.ts";

let env: Env;

beforeAll(async () => {
  env = { ...(await testing.createTestEnv()), ...accessEnv };
});

async function call(path: string, cookie: string, init: RequestInit = {}, base = "providers") {
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  headers.set("Cf-Access-Jwt-Assertion", await accessJwt());
  if (init.body) headers.set("content-type", "application/json");
  return app.request(`/api/admin/${base}${path}`, { ...init, headers }, env);
}

const operator = () => testing.signInOperator(env);

const send = (cookie: string, method: string, path: string, body: object) =>
  call(path, cookie, { method, body: JSON.stringify(body) });

async function providers(cookie: string) {
  return ((await (await call("", cookie)).json()) as { providers: CatalogProvider[] }).providers;
}

const acme = {
  id: "acme",
  name: "Acme",
  summary: "Hosted runners for GitHub Actions.",
  labels: "acme-*",
  prefixes: ["acme-"],
  docsUrl: "https://acme.example/docs",
};

describe("/api/admin/providers", () => {
  test("is for operators only", async () => {
    const regular = await testing.signIn(env);
    expect((await call("", regular.cookie)).status).toBe(403);
    expect((await send(regular.cookie, "POST", "", acme)).status).toBe(403);
  });

  test("lists the code list, with Other last", async () => {
    const op = await operator();
    const list = await providers(op.cookie);
    expect(list[0]).toMatchObject({ id: "blacksmith", builtIn: true, updatedBy: null });
    expect(list.at(-1)?.id).toBe("other");
  });

  test("lists each Balance provider's limits, and what jobs use of them", async () => {
    const op = await operator();
    const balance = async () =>
      ((await (await call("", op.cookie)).json()) as { balance: Record<string, unknown> }).balance;
    expect(await balance()).toMatchObject({
      groundbox: { limits: { jobs: 20 }, used: { jobs: 0 } },
      mock: { limits: {}, used: null },
    });
    expect(await balance()).not.toHaveProperty("depot");
    await placeHold(createDb(env.DB), {
      holdId: "route:limits",
      requestId: null,
      workspaceId: "w-limits",
      provider: "groundbox",
      label: "limits",
      amountMicros: 0,
      vcpus: 4,
      at: Date.now(),
    });
    expect(await balance()).toMatchObject({
      groundbox: { used: { vcpus: 4, jobs: 1, startsPerHour: 1 } },
      ubicloud: { limits: { vcpus: 32 }, used: { vcpus: 0 } },
    });
  });

  test("editing a provider in code changes its text, and removing the row resets it", async () => {
    const op = await operator();
    const depot = (await providers(op.cookie)).find((p) => p.id === "depot")!;
    const res = await send(op.cookie, "PUT", "/depot", {
      ...depot,
      summary: "Fast hosted runners.",
      prefixes: ["nope-"],
    });
    expect(res.status).toBe(200);
    const edited = (await providers(op.cookie)).find((p) => p.id === "depot")!;
    expect(edited).toMatchObject({
      summary: "Fast hosted runners.",
      prefixes: ["depot-"],
      updatedBy: op.user.email,
    });

    expect((await call("/depot", op.cookie, { method: "DELETE" })).status).toBe(200);
    const reset = (await providers(op.cookie)).find((p) => p.id === "depot")!;
    expect(reset).toMatchObject({ summary: depot.summary, updatedBy: null });
  });

  test("an added provider is matched by its prefixes at once, and can be removed", async () => {
    const op = await operator();
    expect((await send(op.cookie, "POST", "", { ...acme, prefixes: ["depot-x"] })).status).toBe(
      409,
    );
    expect((await send(op.cookie, "POST", "", { ...acme, prefixes: ["ubuntu-"] })).status).toBe(
      409,
    );
    expect((await send(op.cookie, "POST", "", { ...acme, id: "depot" })).status).toBe(409);
    expect((await send(op.cookie, "POST", "", { ...acme, docsUrl: "http://x" })).status).toBe(400);

    expect((await send(op.cookie, "POST", "", acme)).status).toBe(201);
    expect((await send(op.cookie, "POST", "", acme)).status).toBe(409);
    const list = await providers(op.cookie);
    expect(list.at(-1)?.id).toBe("other");
    expect(list.find((p) => p.id === "acme")).toMatchObject({
      builtIn: false,
      prefixes: ["acme-"],
      status: "hidden",
      featured: false,
    });

    await loadCatalog(createDb(env.DB));
    expect(environmentFor(["acme-4cpu"], null, null)).toEqual({
      key: "acme:acme-4cpu",
      label: "acme-4cpu",
      detail: "Acme",
      size: { vcpus: 4 },
    });

    expect((await call("/acme", op.cookie, { method: "DELETE" })).status).toBe(200);
    expect((await providers(op.cookie)).some((p) => p.id === "acme")).toBe(false);
    expect(environmentFor(["acme-4cpu"], null, null).key).not.toMatch(/^acme:/);
  });

  test("an added provider keeps its logo, and has no price until it gets a copy in the catalog", async () => {
    const op = await operator();
    const logoUrl = "https://acme.example/logo.png";
    const added = { ...acme, id: "acme-two", name: "Acme Two", prefixes: ["acmetwo-"], logoUrl };
    expect((await send(op.cookie, "POST", "", added)).status).toBe(201);
    const depot = (await providers(op.cookie)).find((p) => p.id === "depot")!;
    expect((await send(op.cookie, "PUT", "/depot", { ...depot, logoUrl })).status).toBe(200);
    const list = await providers(op.cookie);
    expect(list.find((p) => p.id === "acme-two")?.logoUrl).toBe(logoUrl);
    expect(list.find((p) => p.id === "depot")?.logoUrl).toBeUndefined();

    const prices = (await (await call("", op.cookie, {}, "prices")).json()) as {
      rates: { provider: string; rate: string; current: number | null }[];
    };
    expect(prices.rates.find((r) => r.provider === "acme-two")).toMatchObject({
      rate: "runner",
      current: null,
    });
  });

  test("status and Featured change from the table, and edits keep them", async () => {
    const op = await operator();
    const flags = (id: string, body: object) => send(op.cookie, "PATCH", `/${id}`, body);
    const find = async (id: string) => (await providers(op.cookie)).find((p) => p.id === id)!;

    const zephyrBody = {
      id: "zephyr",
      name: "Zephyr",
      summary: "Hosted runners.",
      labels: "zephyr-*",
      prefixes: ["zephyr-"],
    };
    expect((await send(op.cookie, "POST", "", zephyrBody)).status).toBe(201);
    // A provider an operator adds starts Hidden.
    expect(await find("zephyr")).toMatchObject({ status: "hidden", featured: false });
    expect((await flags("zephyr", { status: "live", featured: true })).status).toBe(200);
    expect(await find("zephyr")).toMatchObject({ status: "live", featured: true });
    const zephyr = await find("zephyr");
    expect((await send(op.cookie, "PUT", "/zephyr", { ...zephyr, status: undefined })).status).toBe(
      200,
    );
    expect(await find("zephyr")).toMatchObject({ status: "live", featured: true });

    // A provider in code keeps its text when only its flags change, and can't be turned off.
    expect(await find("blacksmith")).toMatchObject({ status: "live", featured: true });
    expect((await flags("blacksmith", { featured: false })).status).toBe(200);
    expect((await flags("blacksmith", { status: "off" })).status).toBe(200);
    const blacksmith = await find("blacksmith");
    expect(blacksmith).toMatchObject({ status: "hidden", featured: false, builtIn: true });
    expect(blacksmith.summary).toBe(BASE_CATALOG.find((p) => p.id === "blacksmith")!.summary);
    expect((await flags("github", { status: "hidden" })).status).toBe(200);
    expect(await find("github")).toMatchObject({ status: "live" });

    expect((await flags("zephyr", {})).status).toBe(400);
    expect((await flags("zephyr", { status: "gone" })).status).toBe(400);
    expect((await flags("nobody", { status: "live" })).status).toBe(404);
  });

  test("an Off provider isn't recognised, so its jobs count as Other", async () => {
    const op = await operator();
    const sengi = { id: "sengi", name: "Sengi", summary: "Hosted runners.", labels: "sengi-*" };
    expect((await send(op.cookie, "POST", "", { ...sengi, prefixes: ["sengi-"] })).status).toBe(
      201,
    );
    await loadCatalog(createDb(env.DB));
    expect(environmentFor(["sengi-basic-2-ubuntu-2404"], null, null).key).toMatch(/^sengi:/);
    expect((await send(op.cookie, "PATCH", "/sengi", { status: "off" })).status).toBe(200);
    await loadCatalog(createDb(env.DB));
    expect(environmentFor(["sengi-basic-2-ubuntu-2404"], null, null).key).not.toMatch(/^sengi:/);
  });

  test("operators label a provider Verified or Community, and the site reads it", async () => {
    const op = await operator();
    const find = async (id: string) => (await providers(op.cookie)).find((p) => p.id === id)!;
    const trustOf = async () => {
      const res = await app.request("/api/provider-trust", {}, env);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      return ((await res.json()) as { providers: Record<string, { trust: string }> }).providers;
    };
    forgetCatalog();
    // Nothing is labelled until an operator says so.
    expect((await find("depot")).trust).toBeNull();
    expect((await trustOf()).depot).toBeUndefined();

    expect((await send(op.cookie, "PATCH", "/depot", { trust: "verified" })).status).toBe(200);
    expect(await find("depot")).toMatchObject({ trust: "verified", status: "live" });
    expect((await trustOf()).depot).toMatchObject({ trust: "verified", operatingSince: null });
    // Saving the listing keeps it.
    const depot = await find("depot");
    expect((await send(op.cookie, "PUT", "/depot", { ...depot, status: undefined })).status).toBe(
      200,
    );
    expect((await find("depot")).trust).toBe("verified");

    expect((await send(op.cookie, "PATCH", "/depot", { trust: "community" })).status).toBe(200);
    expect((await find("depot")).trust).toBe("community");
    // Hidden providers aren't on the site.
    expect((await send(op.cookie, "PATCH", "/depot", { status: "hidden" })).status).toBe(200);
    expect((await trustOf()).depot).toBeUndefined();
    expect((await send(op.cookie, "PATCH", "/depot", { trust: null })).status).toBe(200);
    expect((await find("depot")).trust).toBeNull();
    expect((await send(op.cookie, "PATCH", "/depot", { trust: "official" })).status).toBe(400);
  });

  test("operators turn a provider's methods on and off, keeping its status", async () => {
    const op = await operator();
    const find = async (id: string) => (await providers(op.cookie)).find((p) => p.id === id)!;
    const method = (id: string, body: object) =>
      send(op.cookie, "PATCH", `/${id}`, { method: body });
    forgetCatalog();
    // Boat has an adapter, so its balance method is built, off until an operator turns it on.
    expect((await find("boat")).methods).toEqual({ subscription: true, balance: false });
    expect((await method("boat", { method: "subscription", on: false })).status).toBe(200);
    expect((await method("boat", { method: "balance", on: true })).status).toBe(200);
    expect(await find("boat")).toMatchObject({
      status: "live",
      methods: { subscription: false, balance: true },
      methodOverrides: { subscription: false, balance: true },
    });
    // Status changes keep them, and null follows the code again.
    expect((await send(op.cookie, "PATCH", "/boat", { status: "hidden" })).status).toBe(200);
    expect((await find("boat")).methods).toEqual({ subscription: false, balance: true });
    expect((await method("boat", { method: "subscription", on: null })).status).toBe(200);
    expect(await find("boat")).toMatchObject({
      methods: { subscription: true, balance: true },
      methodOverrides: { balance: true },
    });
    // A method code hasn't built has no switch.
    expect((await method("blacksmith", { method: "balance", on: true })).status).toBe(400);
  });
});
