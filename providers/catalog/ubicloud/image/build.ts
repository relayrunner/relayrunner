// Builds the image Ubicloud jobs start from, in the project a key belongs to:
//
//   UBICLOUD_KEY=pj…:pat-… pnpm --filter @relayrunner/provider-catalog ubicloud-image
//
// It runs install.sh on a plain Ubuntu VM, captures the VM's disk as a new version of the image, and
// starts a VM from that to run check.sh on it. Ubicloud makes a version the latest as soon as it's
// captured, and new jobs start from the latest, so a version that fails its check is taken back.
// Both VMs are deleted however it ends. .github/workflows/ubicloud-image.yml runs it every week.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BASE_IMAGE, credentials, IMAGE, LOCATION, UBICLOUD_API } from "../adapter.ts";

const saved = credentials(process.env.UBICLOUD_KEY ?? "");
if (!saved) {
  console.error("UBICLOUD_KEY has to be the project ID and a personal access token: pj…:pat-…");
  process.exit(2);
}
const { project, token } = saved;

interface Vm {
  id: string;
  state: string;
  ip4: string | null;
}
interface Version {
  version: string;
  state: string | null;
  latest: boolean;
  created_at: string;
  archive_size_mib: number | null;
}

/** The answer's body, or null for a 404. */
async function ubicloud<T>(method: string, path: string, body?: unknown): Promise<T | null> {
  const url = `${UBICLOUD_API}/project/${project}/location/${LOCATION}/${path}`;
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : null) as T | null;
}

/** Asks every few seconds until there's an answer. A call that fails is asked again. */
async function until<T>(what: string, minutes: number, ask: () => Promise<T | null | false>) {
  const end = Date.now() + minutes * 60_000;
  let last: unknown;
  while (Date.now() < end) {
    const answer = await ask().catch((error: unknown) => void (last = error));
    if (answer) return answer;
    await sleep(5_000);
  }
  throw new Error(`${what} took more than ${minutes} minutes`, { cause: last });
}

const image = `machine-image/${IMAGE}`;
const versions = async () =>
  (await ubicloud<{ items: Version[] }>("GET", `${image}/version?page_size=100`))?.items ?? [];

const keys = mkdtempSync(join(tmpdir(), "ubicloud-image-"));
const key = join(keys, "key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "image", "-f", key]);

/**
 * Runs a script on a VM as the runner user, and says whether it passed. From a file, since a command
 * in it that reads its input would eat the rest of a script the shell reads from there.
 */
function run(vm: Vm, script: string, shell = "bash") {
  const options = [
    "BatchMode=yes",
    "ConnectTimeout=10",
    "ServerAliveInterval=15",
    // Each VM is new, so there's no host key to compare with yet.
    "StrictHostKeyChecking=accept-new",
    `UserKnownHostsFile=${key}.${vm.id}`,
  ].flatMap((option) => ["-o", option]);
  const command = `f=$(mktemp) && cat >$f && ${shell} $f </dev/null`;
  const { status } = spawnSync("ssh", ["-i", key, ...options, `runner@${vm.ip4}`, command], {
    input: script,
    stdio: ["pipe", "inherit", "inherit"],
  });
  return status === 0;
}

const made: string[] = [];
async function startVm(name: string, bootImage: string): Promise<Vm> {
  made.push(name);
  await ubicloud("POST", `vm/${name}`, {
    // An image can be captured from a disk of at most 40 GiB, which only the smallest size has.
    size: "standard-2",
    storage_size: 40,
    boot_image: bootImage,
    unix_user: "runner",
    public_key: readFileSync(`${key}.pub`, "utf8").trim(),
    enable_ip4: true,
  });
  const vm = await until(`${name} starting`, 10, async () => {
    const vm = await ubicloud<Vm>("GET", `vm/${name}`);
    return vm?.state === "running" && vm.ip4 ? vm : null;
  });
  await until(`${name} answering`, 5, async () => run(vm, "cloud-init status --wait >/dev/null"));
  return vm;
}

const script = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

// What has to differ between VMs, and the key that reached this one
// (https://www.ubicloud.com/docs/machine-images/generalize).
const GENERALIZE = `
sudo docker system prune --all --force >/dev/null
sudo cloud-init clean --logs --machine-id
sudo rm -f /etc/ssh/ssh_host_* /home/runner/.ssh/authorized_keys /root/.bash_history
sudo find /var/log -type f -delete
sudo sync
`;

async function build() {
  const version = new Date().toISOString().slice(0, 16).replace(/\D/g, "");
  const before = await versions();

  const builder = await startVm(`image-build-${version}`, BASE_IMAGE);
  if (!run(builder, script("install.sh"), "sudo bash")) throw new Error("install.sh failed");
  if (!run(builder, script("check.sh"))) throw new Error("check.sh failed before the capture");
  if (!run(builder, GENERALIZE)) throw new Error("couldn't clean the VM up for the capture");
  await ubicloud("POST", `vm/${made[0]}/stop`);
  await until("stopping the VM", 5, async () => {
    return (await ubicloud<Vm>("GET", `vm/${made[0]}`))?.state === "stopped";
  });

  const exists = await ubicloud("GET", image);
  if (exists) await ubicloud("POST", `${image}/version/${version}`, { vm: builder.id });
  else await ubicloud("POST", image, { vm: builder.id, version });
  const captured = await until("capturing the image", 30, async () => {
    const found = (await versions()).find((v) => v.version === version);
    if (found?.state === "failed") return found;
    return found?.state === "ready" && found;
  });
  if (captured.state === "failed") throw new Error("Ubicloud couldn't capture the image");
  console.log(`captured ${IMAGE}@${version}, ${captured.archive_size_mib} MiB`);

  try {
    const vm = await startVm(`image-check-${version}`, `${IMAGE}@${version}`);
    if (!run(vm, script("check.sh"))) throw new Error("check.sh failed on a VM from the image");
  } catch (error) {
    const previous = before.find((v) => v.latest);
    if (previous) await ubicloud("PATCH", image, { latest_version: previous.version });
    await ubicloud("DELETE", `${image}/version/${version}`);
    throw error;
  }

  // Ubicloud bills every version's storage. One older one stays, to go back to.
  const old = before.filter((v) => !v.latest);
  for (const { version } of old) await ubicloud("DELETE", `${image}/version/${version}`);
  console.log(`${IMAGE}@${version} is the latest. Deleted ${old.length} older.`);
}

try {
  await build();
} finally {
  for (const name of made)
    await ubicloud("DELETE", `vm/${name}`).catch((error: unknown) => {
      console.error(`Delete the VM ${name} in Ubicloud's console, it still bills:`, error);
      process.exitCode = 1;
    });
  rmSync(keys, { recursive: true, force: true });
}
