// Starts a new video from videos/_template: its own folder with the design system linked in.
//
//   node video/scripts/new-video.mjs launch-week
//
// Then cd video/videos/launch-week and run `npx hyperframes preview`.

import { cpSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const name = process.argv[2];
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
  console.error(
    "Usage: node video/scripts/new-video.mjs <name>   (lowercase letters, digits and dashes)",
  );
  process.exit(1);
}

const videos = join(dirname(fileURLToPath(import.meta.url)), "..", "videos");
const dest = join(videos, name);
if (existsSync(dest)) {
  console.error(`videos/${name} already exists.`);
  process.exit(1);
}

cpSync(join(videos, "_template"), dest, { recursive: true, verbatimSymlinks: true });
// Each video reaches the shared design folder through a relative link, so every asset path stays
// project-relative (design/...) as HyperFrames requires.
rmSync(join(dest, "design"), { force: true });
symlinkSync("../../design", join(dest, "design"));
console.log(
  `Created video/videos/${name}. Next:\n  cd video/videos/${name}\n  npx hyperframes preview`,
);
