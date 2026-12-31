// `pnpm run deploy`, after the build: copies the build's files to R2, then deploys. The Worker
// serves them from there once a later deploy has replaced them (worker/build-files.ts), for 30 days
// after the last deploy that had them.
//
// The bucket deletes a file by the age of its copy, so a file still in use is copied again every
// week. Any other file already there is skipped: Cloudflare allows 1,200 API requests in 5 minutes,
// which three deploys copying everything would pass.
//
// The script creates the bucket and sets its rule: `wrangler deploy` would create it too, but only
// after the copy needs it, and never with the rule.
//
// The copy comes first, and a failed copy stops the deploy, so no build goes live without one.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";

const web = join(import.meta.dirname, "..");
// Copies to the local R2 that `wrangler dev` reads, and doesn't deploy.
const local = process.argv.includes("--local");
const CACHE = "public, max-age=31536000, immutable";

const DAY = 24 * 60 * 60;
const COPY_AGAIN_AFTER = 7 * DAY;
const EXPIRE_AFTER = 30 * DAY + COPY_AGAIN_AFTER;
/** In the bucket: when each file was last copied, in seconds. Files missing from it are copied. */
const RECORD = "copied.json";

const LIFECYCLE = {
  rules: [
    {
      id: "expire",
      enabled: true,
      conditions: { prefix: "" },
      deleteObjectsTransition: { condition: { type: "Age", maxAge: EXPIRE_AFTER } },
    },
  ],
};

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const wrangler = (...args: string[]) =>
  execFileSync("pnpm", ["exec", "wrangler", ...args], { cwd: web, stdio: "inherit" });

// The build writes the config `wrangler deploy` uses, for production or staging.
const pointer = join(web, ".wrangler", "deploy", "config.json");
const configPath = resolve(dirname(pointer), readJson(pointer).configPath);
const config = readJson(configPath);
const bucket = config.r2_buckets.find(
  ({ binding }: { binding: string }) => binding === "BUILD_FILES",
).bucket_name;
const assets = join(resolve(dirname(configPath), config.assets.directory), "assets");

const lists = mkdtempSync(join(tmpdir(), "build-files-"));

if (!local) {
  // Not `bucket info`, which also needs a token that can read analytics.
  const list = ["exec", "wrangler", "r2", "bucket", "lifecycle", "list", bucket];
  const { status } = spawnSync("pnpm", list, { cwd: web });
  if (status !== 0) wrangler("r2", "bucket", "create", bucket, "--update-config=false");
  const lifecycle = join(lists, "lifecycle.json");
  writeFileSync(lifecycle, JSON.stringify(LIFECYCLE));
  wrangler("r2", "bucket", "lifecycle", "set", bucket, "--file", lifecycle, "--force");
}

const where = local ? "--local" : "--remote";
const recordFile = join(lists, RECORD);
const get = ["r2", "object", "get", `${bucket}/${RECORD}`, "--file", recordFile, where];
const { status: found } = spawnSync("pnpm", ["exec", "wrangler", ...get], { cwd: web });
const now = Math.floor(Date.now() / 1000);
const copied: Record<string, number> = found === 0 ? readJson(recordFile) : {};
const built = readdirSync(assets);
const due = built.filter((name) => now - (copied[name] ?? 0) >= COPY_AGAIN_AFTER);
console.log(`Copying ${due.length} of ${built.length} files to ${bucket}.`);

// Wrangler takes one content type for each upload.
const byType = Map.groupBy(due, (name) => {
  const type = TYPES[extname(name)];
  if (!type) throw new Error(`Add ${name}'s content type to TYPES in scripts/deploy.ts.`);
  return type;
});
for (const [type, names] of byType) {
  const list = join(lists, `${extname(names[0]!).slice(1)}.json`);
  writeFileSync(
    list,
    JSON.stringify(names.map((name) => ({ key: `assets/${name}`, file: join(assets, name) }))),
  );
  const headers = ["--content-type", type, "--cache-control", CACHE];
  wrangler("r2", "bulk", "put", bucket, "--filename", list, ...headers, where);
}

// Only after the copies, so the record never names a file the bucket doesn't have.
for (const name of due) copied[name] = now;
const kept = Object.entries(copied).filter(([, at]) => now - at < EXPIRE_AFTER);
writeFileSync(recordFile, JSON.stringify(Object.fromEntries(kept)));
wrangler("r2", "object", "put", `${bucket}/${RECORD}`, "--file", recordFile, where, "--force");

if (!local) wrangler("deploy", ...process.argv.slice(2));
