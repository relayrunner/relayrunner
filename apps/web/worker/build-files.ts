/**
 * The dashboard's built files (/assets/*), including those of earlier builds. A deploy replaces
 * them, and their names change with their content, so a tab from before the deploy asks for names
 * the new version doesn't have. scripts/deploy.ts keeps a copy of every build's files in R2, and a
 * file missing from this version comes from there.
 */
export const isBuildFile = (pathname: string) => pathname.startsWith("/assets/");

export async function buildFile(
  request: Request,
  assets: Pick<Fetcher, "fetch">,
  files?: Pick<R2Bucket, "get">,
) {
  const response = await assets.fetch(request);
  // The assets layer answers a missing file with index.html, for client-side routes.
  if (!response.headers.get("content-type")?.includes("text/html")) return response;
  const reads = request.method === "GET" || request.method === "HEAD";
  const file = reads ? await files?.get(new URL(request.url).pathname.slice(1)) : null;
  if (!file)
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const headers = new Headers({ etag: file.httpEtag });
  file.writeHttpMetadata(headers);
  return new Response(request.method === "HEAD" ? null : file.body, { headers });
}
