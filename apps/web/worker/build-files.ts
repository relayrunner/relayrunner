/**
 * Earlier builds' files (/assets/*). A deploy replaces the built files, and their names change with
 * their content, so a tab from before the deploy asks for names the new version doesn't have.
 * scripts/deploy.ts keeps a copy of every build's files in R2, and those requests are answered from
 * there. The live build's own files never get here: the assets layer answers them.
 */
export const isBuildFile = (pathname: string) => pathname.startsWith("/assets/");

export async function buildFile(request: Request, files?: Pick<R2Bucket, "get">) {
  const reads = request.method === "GET" || request.method === "HEAD";
  const file = reads ? await files?.get(new URL(request.url).pathname.slice(1)) : null;
  if (!file)
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const headers = new Headers({ etag: file.httpEtag });
  file.writeHttpMetadata(headers);
  return new Response(request.method === "HEAD" ? null : file.body, { headers });
}
