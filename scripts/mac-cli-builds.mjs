// The backup for a CLI release that's stuck waiting for one of GitHub's Mac runners: builds the
// Mac binaries on a maintainer's Mac and hands them to the Release workflow (publish-npm.yml).
//
//   pnpm release:cli:mac            build, upload, and restart the waiting release
//   pnpm release:cli:mac:dry-run    build and check the commit you have checked out, nothing else
//   node scripts/mac-cli-builds.mjs restore <dir>    what the workflow runs
//
// The builds travel in a draft GitHub release named mac-cli-v<version>, which only people who can
// write to the repo can see. `restore` uses them only when an admin or maintainer uploaded every
// file, and they were built from the same CLI source as the commit being released. Otherwise it
// warns and the workflow waits for GitHub's Mac as usual. The workflow deletes the draft once the
// release is out.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

process.env.GH_REPO ??= "relayrunner/relayrunner";

const BINARIES = ["relayrunner-darwin-arm64", "relayrunner-darwin-x64"];
// The commit the binaries were built from, and their checksums. Uploaded beside them.
const MANIFEST = "builds.json";
// What the binaries are built from: the crate, the file it includes from outside
// (src/init/workflows.rs), and the build script.
const SOURCES = ["apps/cli", "packages/providers/src/relay.json", "scripts/build-mac-cli.sh"];
// The Release workflow's name for its Mac build job.
const MAC_JOB = "Build for macOS";

const root = resolve(import.meta.dirname, "..");
const draftName = (version) => `mac-cli-v${version}`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const step = (text) => console.log(`\n==> ${text}`);

const run = (command, args, options = {}) =>
  execFileSync(command, args, { cwd: root, encoding: "utf8", ...options });
const api = (path, ...args) => {
  const text = run("gh", ["api", `repos/{owner}/{repo}/${path}`, ...args]);
  return text.trim() ? JSON.parse(text) : null;
};

const cliVersion = (commit) =>
  JSON.parse(run("git", ["show", `${commit}:apps/cli/package.json`])).version;

function isMaintainer(login) {
  const { role_name: role } = api(`collaborators/${login}/permission`);
  return role === "admin" || role === "maintain";
}

/** The draft's binaries by name. Throws when they can't be released from this commit. */
function readDraft(draft) {
  const files = {};
  for (const name of [MANIFEST, ...BINARIES]) {
    const asset = draft.assets.find((candidate) => candidate.name === name);
    if (!asset) throw new Error(`there's no ${name}`);
    if (!isMaintainer(asset.uploader.login))
      throw new Error(`${name} wasn't uploaded by an admin or maintainer`);
    files[name] = run(
      "gh",
      [
        "api",
        "-H",
        "Accept: application/octet-stream",
        `repos/{owner}/{repo}/releases/assets/${asset.id}`,
      ],
      { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 },
    );
  }
  const { commit, sha256: checksums } = JSON.parse(files[MANIFEST].toString("utf8"));
  for (const name of BINARIES) {
    if (sha256(files[name]) !== checksums[name])
      throw new Error(`${name} doesn't match its checksum`);
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("they don't name their commit");
  try {
    run("git", ["diff", "--quiet", commit, "HEAD", "--", ...SOURCES], { stdio: "pipe" });
  } catch {
    throw new Error(`the CLI's source differs from ${commit}, which they were built from`);
  }
  return BINARIES.map((name) => [name, files[name]]);
}

const findDraft = (version) =>
  api("releases?per_page=100").find(
    (release) => release.draft && release.tag_name === draftName(version),
  );

/** Writes the draft's binaries to `dir`, or says why the release waits for GitHub's Mac instead. */
function restore(dir) {
  try {
    const draft = findDraft(cliVersion("HEAD"));
    if (!draft) {
      console.log("No maintainer uploaded Mac builds, so GitHub's Mac runner makes them.");
      return false;
    }
    const binaries = readDraft(draft);
    mkdirSync(dir, { recursive: true });
    for (const [name, bytes] of binaries) writeFileSync(join(dir, name), bytes);
    console.log(`::notice::Using the Mac builds a maintainer uploaded to ${draft.tag_name}.`);
    return true;
  } catch (error) {
    const reason = error.message.split("\n")[0];
    console.log(`::warning::Not using a maintainer's Mac builds: ${reason}`);
    return false;
  }
}

const macJob = (id) =>
  api(`actions/runs/${id}/jobs?per_page=100`).jobs.find((job) => job.name === MAC_JOB);

const releaseRuns = () =>
  api("actions/workflows/publish-npm.yml/runs?branch=main&per_page=100").workflow_runs;

function isPublished(version) {
  try {
    run("npm", ["view", `relayrunner@${version}`, "version"], { stdio: "pipe" });
    return true;
  } catch (error) {
    if (String(error.stderr).includes("E404")) return false;
    throw error;
  }
}

/** The newest run releasing main's version whose Mac build is waiting for a runner or failed. */
function findStuckRun() {
  const login = run("gh", ["api", "user", "--jq", ".login"]).trim();
  if (!isMaintainer(login))
    throw new Error(`${login} isn't an admin or maintainer, so the release would skip the builds.`);
  run("git", ["fetch", "--quiet", "origin", "main"]);
  const version = cliVersion("origin/main");
  for (const candidate of isPublished(version) ? [] : releaseRuns()) {
    if (cliVersion(candidate.head_sha) !== version) break;
    const job = macJob(candidate.id);
    if (!job || job.conclusion === "success" || job.conclusion === "skipped") continue;
    if (job.status === "in_progress")
      throw new Error(`GitHub is already building for macOS: ${candidate.html_url}`);
    return candidate;
  }
  throw new Error("No release is waiting for a Mac.");
}

/**
 * Stops the stuck run and starts it again. Release runs take turns, and GitHub drops a waiting one
 * when another arrives, so this lets the runs behind it finish first. One of those may publish the
 * version itself, because it finds the uploaded builds too.
 */
async function restart(stuck, version) {
  if (stuck.status !== "completed") api(`actions/runs/${stuck.id}/cancel`, "-X", "POST");
  const deadline = Date.now() + 20 * 60_000;
  while (releaseRuns().some((other) => other.status !== "completed")) {
    if (Date.now() > deadline)
      throw new Error(
        `Another release run is still going. Once it's done, rerun ${stuck.html_url}`,
      );
    await sleep(10_000);
  }
  if (isPublished(version)) {
    console.log(`A newer run published ${version} with these builds.`);
    return;
  }
  api(`actions/runs/${stuck.id}/rerun`, "-X", "POST");
  console.log(`It publishes ${version} with these builds: ${stuck.html_url}`);
}

async function build(dryRun) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error("This needs an Apple silicon Mac.");
  let stuck;
  if (!dryRun) {
    step("Looking for a release that's waiting for a Mac");
    stuck = findStuckRun();
    console.log(stuck.html_url);
  }
  const commit = stuck?.head_sha ?? run("git", ["rev-parse", "HEAD"]).trim();

  const temp = mkdtempSync(join(tmpdir(), "relayrunner-mac-cli-"));
  const worktree = join(temp, "source");
  const out = join(temp, "bins");
  try {
    step(`Building ${commit.slice(0, 8)} for macOS`);
    run("git", ["worktree", "add", "--quiet", "--detach", worktree, commit]);
    run("bash", [join(worktree, "scripts/build-mac-cli.sh"), out], { stdio: "inherit" });
    const checksums = Object.fromEntries(
      BINARIES.map((name) => [name, sha256(readFileSync(join(out, name)))]),
    );
    writeFileSync(
      join(out, MANIFEST),
      `${JSON.stringify({ commit, sha256: checksums }, null, 2)}\n`,
    );
    console.log(readFileSync(join(out, MANIFEST), "utf8"));
    if (!stuck) {
      console.log("Dry run: nothing was uploaded.");
      return;
    }

    // GitHub may have found a Mac while this one was building.
    const job = macJob(stuck.id);
    if (job && (job.status === "in_progress" || job.conclusion === "success")) {
      console.log("GitHub found a Mac in the meantime, so the release carries on without these.");
      return;
    }

    const version = cliVersion(commit);
    step(`Uploading to the ${draftName(version)} draft`);
    const old = findDraft(version);
    if (old) api(`releases/${old.id}`, "-X", "DELETE");
    run("gh", [
      "release",
      "create",
      draftName(version),
      "--draft",
      "--target",
      commit,
      "--title",
      `Mac builds of CLI ${version}`,
      "--notes",
      "Built with `pnpm release:cli:mac` for the Release workflow, which deletes this draft.",
      ...[MANIFEST, ...BINARIES].map((name) => join(out, name)),
    ]);

    step("Restarting the release");
    await restart(api(`actions/runs/${stuck.id}`), version);
  } finally {
    try {
      run("git", ["worktree", "remove", "--force", worktree], { stdio: "pipe" });
    } catch {
      // It was never added.
    }
    rmSync(temp, { recursive: true, force: true });
  }
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "restore" && args.length === 1) {
    const restored = restore(resolve(args[0]));
    appendFileSync(process.env.GITHUB_OUTPUT ?? "/dev/stdout", `restored=${restored}\n`);
  } else if (command === "build" && args.every((arg) => arg === "--dry-run"))
    await build(args.length > 0);
  else throw new Error("Usage: node scripts/mac-cli-builds.mjs build [--dry-run] | restore <dir>");
} catch (error) {
  console.error(`error: ${error.message}`);
  process.exit(1);
}
