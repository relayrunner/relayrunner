// Renders one video to video/renders/<name>.mp4.
//
//   node video/scripts/render.mjs router
//
// Each video reaches design/ through a symlink, which HyperFrames treats as a file outside the
// project: preview follows it, but a render only does with --include-outside-files.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HYPERFRAMES = "hyperframes@0.10.76";
const name = process.argv[2];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(root, "videos", name ?? "");
if (!name || !existsSync(join(dir, "index.html"))) {
  console.error("Usage: node video/scripts/render.mjs <name>   (a folder in video/videos)");
  process.exit(1);
}
mkdirSync(join(root, "renders"), { recursive: true });
const out = join(root, "renders", `${name}.mp4`);
const args = [
  "--yes",
  HYPERFRAMES,
  "render",
  "--include-outside-files",
  "-o",
  out,
  ...process.argv.slice(3),
];
const { status } = spawnSync("npx", args, { cwd: dir, stdio: "inherit" });
process.exit(status ?? 1);
