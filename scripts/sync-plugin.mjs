// Copies the agent skills in skills/ into the plugin, which hosts install without the rest of the
// repo. Run `pnpm plugin:sync` after editing a skill; tests/plugin.test.ts fails until you do.
import { cpSync, rmSync } from "node:fs";
import { basename } from "node:path";

const target = new URL("../plugins/relayrunner/skills", import.meta.url);
rmSync(target, { recursive: true, force: true });
cpSync(new URL("../skills", import.meta.url), target, {
  recursive: true,
  filter: (source) => basename(source) !== "README.md",
});
