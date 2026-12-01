import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const json = (path: string) => JSON.parse(read(path));

const skillFiles = (dir: string) =>
  readdirSync(new URL(dir, root), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== "README.md")
    .map((entry) => {
      const path = `${entry.parentPath}/${entry.name}`.split(`${dir}/`).pop()!;
      return [path, read(`${dir}/${path}`)];
    })
    .sort(([a], [b]) => a.localeCompare(b));

// Hosts install plugins/relayrunner on its own, so it carries a copy of skills/.
test("the plugin's skills match skills/ (run `pnpm plugin:sync`)", () => {
  expect(skillFiles("plugins/relayrunner/skills")).toEqual(skillFiles("skills"));
});

test("the Claude Code and Codex manifests name the same plugin and MCP server", () => {
  const claude = json("plugins/relayrunner/.claude-plugin/plugin.json");
  const portable = json("plugins/relayrunner/plugin.json");
  const mcp = json("plugins/relayrunner/mcp.json");
  expect(portable.name).toBe(claude.name);
  expect(mcp.mcpServers.relayrunner.url).toBe(claude.mcpServers.relayrunner.url);
  for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    const [entry] = json(file).plugins;
    expect(entry.name).toBe(claude.name);
    expect(entry.source.path ?? entry.source).toBe("./plugins/relayrunner");
  }
});
