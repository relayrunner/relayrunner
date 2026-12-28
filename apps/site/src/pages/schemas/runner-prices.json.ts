// /schemas/runner-prices.json: the price file's JSON Schema, kept in providers/api.
import type { APIRoute } from "astro";
// Served as written, byte for byte.
import schema from "@relayrunner/provider-api/runner-prices.json?raw";

export const GET: APIRoute = () =>
  new Response(schema, {
    headers: { "Content-Type": "application/json" },
  });
