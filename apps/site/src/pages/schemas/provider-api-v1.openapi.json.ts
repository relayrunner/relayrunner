// /schemas/provider-api-v1.openapi.json: the Provider API v1 contract, kept in providers/api.
import type { APIRoute } from "astro";
// Served as written, byte for byte.
import spec from "@relayrunner/provider-api/provider-api-v1.openapi.json?raw";

export const GET: APIRoute = () =>
  new Response(spec, {
    headers: { "Content-Type": "application/json" },
  });
