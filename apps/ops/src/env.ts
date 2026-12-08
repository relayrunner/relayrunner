export interface Env {
  API: Fetcher;
  LIMITER: RateLimit;
  // This server's URL, the resource its tokens are issued for. Must match OPS_MCP_URL in
  // apps/api/wrangler.jsonc.
  MCP_URL: string;
  AUTH_ISSUER: string;
}
