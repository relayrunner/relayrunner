import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

// Runs `mac-cli-builds.mjs restore`, the way the Release workflow does, in a small git repo with a
// stand-in for `gh` that answers from files.
const script = join(import.meta.dirname, "../scripts/mac-cli-builds.mjs");
const ARM = "relayrunner-darwin-arm64";
const INTEL = "relayrunner-darwin-x64";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let dir: string;
let repo: string;
let commit: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();

function put(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
}

function save(message: string) {
  git("add", ".");
  git("commit", "--quiet", "--no-verify", "-m", message);
  return git("rev-parse", "HEAD");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mac-cli-builds-"));
  repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(script, join(repo, "scripts/mac-cli-builds.mjs"));
  put("apps/cli/package.json", JSON.stringify({ version: "1.2.3" }));
  put("apps/cli/src/main.rs", "fn main() {}");
  git("init", "--quiet");
  commit = save("release");
  writeFileSync(
    join(dir, "gh"),
    `#!/usr/bin/env node
const { readFileSync } = require("node:fs");
const path = process.argv.at(-1).replace("repos/{owner}/{repo}/", "");
const data = JSON.parse(readFileSync(${JSON.stringify(join(dir, "gh.json"))}, "utf8"));
if (!(path in data)) { console.error("unexpected " + path); process.exit(1); }
process.stdout.write(typeof data[path] === "string" ? data[path] : JSON.stringify(data[path]));
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function restore(change: { uploader?: string; manifest?: object; intel?: string } = {}) {
  const manifest = {
    commit,
    sha256: { [ARM]: sha256("arm build"), [INTEL]: sha256("intel build") },
    ...change.manifest,
  };
  const asset = (id: number, name: string, login = "maintainer") => ({
    id,
    name,
    uploader: { login },
  });
  return restoreFrom({
    "releases?per_page=100": [
      { draft: false, tag_name: "v1.2.2", assets: [] },
      {
        draft: true,
        tag_name: "mac-cli-v1.2.3",
        assets: [asset(1, "builds.json"), asset(2, ARM), asset(3, INTEL, change.uploader)],
      },
    ],
    "releases/assets/1": JSON.stringify(manifest),
    "releases/assets/2": "arm build",
    "releases/assets/3": change.intel ?? "intel build",
    "collaborators/maintainer/permission": { role_name: "maintain" },
    "collaborators/writer/permission": { role_name: "write" },
  });
}

function restoreFrom(responses: object) {
  writeFileSync(join(dir, "gh.json"), JSON.stringify(responses));
  const output = join(dir, "output");
  const result = spawnSync("node", ["scripts/mac-cli-builds.mjs", "restore", "bins"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output },
  });
  expect(result.status).toBe(0);
  return { log: result.stdout, output: readFileSync(output, "utf8").trim() };
}

test("uses a maintainer's builds of the same CLI source, even from an older commit", () => {
  put("apps/web/index.html", "a later change elsewhere");
  save("later");
  expect(restore().output).toBe("restored=true");
  expect(readFileSync(join(repo, "bins", ARM), "utf8")).toBe("arm build");
  expect(readFileSync(join(repo, "bins", INTEL), "utf8")).toBe("intel build");
});

test("leaves the build to GitHub when there's no draft", () => {
  expect(restoreFrom({ "releases?per_page=100": [] }).output).toBe("restored=false");
});

test.each([
  ["someone who isn't a maintainer uploaded one", { uploader: "writer" }, "admin or maintainer"],
  ["a file was swapped", { intel: "something else" }, "checksum"],
  ["the commit isn't one", { manifest: { commit: "--output=x" } }, "commit"],
])("refuses the builds when %s", (_, change, reason) => {
  const { log, output } = restore(change);
  expect(output).toBe("restored=false");
  expect(log).toContain("::warning::");
  expect(log).toContain(reason);
  expect(existsSync(join(repo, "bins"))).toBe(false);
});

test("leaves the build to GitHub when it can't read the draft", () => {
  const { log, output } = restoreFrom({});
  expect(output).toBe("restored=false");
  expect(log).toContain("::warning::");
});

test("refuses the builds when the CLI's source changed since", () => {
  put("apps/cli/src/main.rs", "fn main() { todo!() }");
  save("change the CLI");
  const { log, output } = restore();
  expect(output).toBe("restored=false");
  expect(log).toContain("source differs");
});

test("looks for the Release workflow's Mac job by its name", () => {
  const workflow = join(import.meta.dirname, "../.github/workflows/publish-npm.yml");
  const [, name] = /const MAC_JOB = "(.+)"/.exec(readFileSync(script, "utf8"))!;
  expect(readFileSync(workflow, "utf8")).toContain(`    name: ${name}\n`);
});

test("compares every file the CLI is built from", () => {
  const root = join(import.meta.dirname, "..");
  const sources = readFileSync(script, "utf8");
  for (const file of globSync("apps/cli/src/**/*.rs", { cwd: root })) {
    // Test modules come last in a file, and what they include isn't in the binary.
    const code = readFileSync(join(root, file), "utf8").split("#[cfg(test)]")[0]!;
    for (const [, path] of code.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"/g)) {
      const included = normalize(join(dirname(file), path!));
      if (!included.startsWith("apps/cli/")) expect(sources).toContain(`"${included}"`);
    }
  }
});
