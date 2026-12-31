// Ubicloud starts a virtual machine per lease
// (https://www.ubicloud.com/docs/api-reference/virtual-machine/create-a-new-vm-in-a-specific-location-of-a-project).
// The VM is named after the lease id, which fits Ubicloud's rule for names, so every later call
// finds it by that name and the adapter keeps nothing.
//
// The VM starts from our own image (image/), which has GitHub's runner, Docker and the tools jobs
// expect. Its init script runs the runner with the lease's JIT config, after installing the runner
// and Docker where the image isn't there. The script can't hold the config: Ubicloud takes at most 2,000
// characters of it. The VM has to have an SSH public key though, and a key may end in a comment of
// any length, so the config travels as that comment and the script reads it from authorized_keys.
//
// A VM runs (and bills) until it's deleted, even when stopped, and Ubicloud never deletes one by
// itself. So the adapter has release(), and the script ends the runner at the lease's max runtime,
// which finishes the job and has RelayRunner release the VM.
//
// What a VM used is only on the project's invoice for the month so far, which has a line per VM.
import type {
  AdapterAccount,
  AdapterContext,
  CancelResult,
  ErrorCode,
  Lease,
  LeaseShape,
  LeaseStatus,
  ProviderAdapter,
  Refusal,
  StartResult,
  Usage,
} from "@relayrunner/provider-adapter";

export const UBICLOUD_API = "https://api.ubicloud.com";

// Leaseweb in Manassas, Virginia (https://www.ubicloud.com/docs/about/regions). prices.json has this
// location's prices, which differ from Germany's.
export const LOCATION = "us-east-a2";
export const BASE_IMAGE = "ubuntu-noble";
/** Our own image in the key's project, which image/build.ts makes: BASE_IMAGE with jobs' tools. */
export const IMAGE = "relayrunner-ubuntu-2404";

// Answer a start within this long: the pick waits on it.
const TIMEOUT_MS = 10_000;

/** The vCPUs of Ubicloud's standard VMs. Each has 4 GiB of memory a vCPU. Linux x64 only. */
const VCPUS = [2, 4, 8, 16, 30, 60] as const;
const MEMORY_GIB_PER_VCPU = 4;

// A real key whose private half was thrown away, so nobody can sign in with it.
const PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDn7TbBLUa9FjnS+AggIU/ciIGuE8gCdql99vNaSg/vT";

/** The smallest size with at least the lease's cpus and memory, or null when none fits. */
export function sizeFor(shape: LeaseShape) {
  if (shape.os.toLowerCase() !== "linux" || shape.arch.toLowerCase() !== "x64") return null;
  const vcpus = VCPUS.find((n) => n >= shape.cpus && n * MEMORY_GIB_PER_VCPU >= shape.memoryGib);
  return vcpus ? `standard-${vcpus}` : null;
}

/**
 * The init script, which runs as root once the VM is up. Docker and the runner download at the same
 * time, since the runner has to be online within 3 minutes; an image that has them skips that. The
 * runner is its own systemd unit, so a job that waits for the VM's setup to finish doesn't hang.
 * Docker is Ubuntu's own package: the firewall in front of Ubicloud's API answers 403 to a body that
 * pipes a download into a shell, as Docker's install script needs.
 * Packages come from the mirror GitHub's own runners use, then from Ubuntu's: from this location,
 * several of archive.ubuntu.com's addresses take a connection and send nothing. The script sets this
 * on every VM, for the job's own apt-get too.
 * The latest release's version comes from github.com's redirect, not GitHub's rate-limited API.
 */
export const initScript = (maxRuntimeSeconds: number) => `cd /home/runner || exit 1
K=.ssh/authorized_keys
JIT=$(awk '/^ssh-ed25519 /{print $3;exit}' $K)
rm -f $K
export DEBIAN_FRONTEND=noninteractive
M=/etc/apt/mirrors.txt
echo 'http://azure.archive.ubuntu.com/ubuntu/ priority:1
http://archive.ubuntu.com/ubuntu/ priority:2' | tr ' ' '\\t' >$M
sed -i "s|^URIs:.*|URIs: mirror+file:$M|" /etc/apt/sources.list.d/ubuntu.sources
A="apt-get -yqo DPkg::Lock::Timeout=60 -o Acquire::http::Timeout=10"
command -v docker >/dev/null || { $A update; $A install docker.io docker-buildx docker-compose-v2; } &
if [ ! -x actions-runner/run.sh ]; then
  R=https://github.com/actions/runner/releases
  V=$(curl -fsSLo /dev/null --retry 3 -w '%{url_effective}' $R/latest | sed 's|.*/v||')
  mkdir -p actions-runner
  curl -fsSL --retry 3 "$R/download/v$V/actions-runner-linux-x64-$V.tar.gz" | tar xz -C actions-runner
fi
wait
ldconfig -p | grep -q libicuuc || actions-runner/bin/installdependencies.sh
usermod -aG docker runner
chown -R runner: actions-runner
systemd-run --unit=actions-runner -p User=runner -p WorkingDirectory=/home/runner/actions-runner \\
  -p RuntimeMaxSec=${Math.max(60, Math.floor(maxRuntimeSeconds))} -E LANG=C.UTF-8 \\
  /home/runner/actions-runner/run.sh --jitconfig "$JIT"
`;

/** The body of the VM's create call for a lease, or null when Ubicloud has no machine that fits. */
export function vmBody(lease: Lease, image = `${IMAGE}@latest`) {
  const size = sizeFor(lease.shape);
  if (!size) return null;
  return {
    size,
    boot_image: image,
    unix_user: "runner",
    public_key: `${PUBLIC_KEY} ${lease.github.jitConfig}`,
    init_script: initScript(lease.maxRuntimeSeconds),
    // github.com has no IPv6.
    enable_ip4: true,
  };
}

const PROJECT = /(?:^|\/project\/)(pj[0-9a-hj-km-np-tv-z]{24})(?=$|[/?#:\s])/;
const TOKEN = /(?:^|[:\s])(pat-[^\s:]+)$/;

/**
 * The project and token in the key the console holds. Ubicloud's API needs both and the console
 * saves one key, so it's written `<project id>:<token>` (the project's console URL works too). Null
 * when either is missing.
 */
export function credentials(key: string) {
  const project = PROJECT.exec(key.trim())?.[1];
  const token = TOKEN.exec(key.trim())?.[1];
  return project && token ? { project, token } : null;
}

const NO_CREDENTIALS =
  "Ubicloud's key has to be the project ID and a personal access token, as pj…:pat-…";

const isState = (body: unknown): body is { state: string } =>
  typeof (body as { state?: unknown } | null)?.state === "string";

/** Where a VM is, in the v1 contract's words. Ubicloud can't say whether the runner still runs. */
export function leaseStatus(state: string): LeaseStatus {
  switch (state) {
    case "running":
    case "restarting":
      return "running";
    case "deleting":
    case "deleted":
      return "ended";
    // After 15 minutes without room for it, or when the VM stopped or broke: no job finishes there.
    case "no capacity available":
    case "stopped":
    case "stopping":
    case "stopped by admin":
    case "unavailable":
    case "failed":
      return "failed";
    default:
      return "starting";
  }
}

interface Answer {
  status: number;
  body: unknown;
  retryAfter: string | null;
}

const CODES: Record<number, ErrorCode> = {
  401: "unauthenticated",
  403: "forbidden",
  409: "conflict",
  // An unknown or expired token.
  419: "unauthenticated",
  429: "rate_limited",
  503: "unavailable",
};

type ErrorBody = { error?: { type?: unknown; details?: unknown } } | null;

/** Ubicloud's word on each field it refused. */
const detailsOf = ({ body }: Pick<Answer, "body">) =>
  ((body as ErrorBody)?.error?.details ?? {}) as Record<string, unknown>;

/** The v1 error a Ubicloud answer to a start means. */
export function startRefusal(answer: Answer): Refusal {
  const { status, retryAfter } = answer;
  const error = (answer.body as ErrorBody)?.error;
  const details = detailsOf(answer);
  const wait = retryAfter === null ? Number.NaN : Number(retryAfter);
  const refusal = (code: ErrorCode, detailCode: string | null, outcome: Refusal["outcome"]) => ({
    code,
    detailCode,
    outcome,
    retryAfterSeconds: Number.isFinite(wait) && wait >= 0 ? wait : null,
  });
  if (status === 400) {
    // The project's running VMs are at its vCPU quota: full for now, not a bad request.
    if (/insufficient quota/i.test(String(details.size ?? "")))
      return refusal("rate_limited", "vcpu_quota", "failed");
    if ("billing_info" in details) return refusal("quota_exceeded", "billing_info", "failed");
    // The lease's name is taken, so an earlier try at this start may have made its VM.
    if ("name" in details || /already|taken|unique/i.test(JSON.stringify(details)))
      return refusal("conflict", "name_taken", "unknown");
  }
  return refusal(
    CODES[status] ?? (status >= 400 && status < 500 ? "invalid_request" : "provider_error"),
    typeof error?.type === "string" ? error.type : null,
    status === 409 || (status >= 500 && status !== 503) ? "unknown" : "failed",
  );
}

async function call(
  ctx: AdapterContext,
  account: AdapterAccount,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Answer> {
  const saved = credentials(account.key);
  if (!saved) throw new Error(NO_CREDENTIALS);
  // Not AbortSignal.timeout: its timer can't be cancelled, so it would keep the caller awake.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The call timed out.", "TimeoutError")),
    TIMEOUT_MS,
  );
  try {
    const response = await ctx.fetch(`${UBICLOUD_API}/project/${saved.project}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${saved.token}`,
        accept: "application/json",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json().catch(() => null),
      retryAfter: response.headers.get("retry-after"),
    };
  } finally {
    clearTimeout(timer);
  }
}

const pathOf = (leaseId: string) => `/location/${LOCATION}/vm/${encodeURIComponent(leaseId)}`;

// Ubicloud answers 204 whether or not it had the VM.
const deleteVm = (ctx: AdapterContext, account: AdapterAccount, leaseId: string) =>
  call(ctx, account, "DELETE", pathOf(leaseId)).then(
    ({ status }) => status === 204 || status === 404,
    () => false,
  );

const ULID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** When a lease was made (epoch ms), from the ULID in its id. */
const leaseTime = (leaseId: string) =>
  Array.from(leaseId.slice(4, 14)).reduce((ms, char) => ms * 32 + ULID_ALPHABET.indexOf(char), 0);

/** Ubicloud's invoice for the month so far (the fields the adapter reads). */
interface Invoice {
  begin_time?: string;
  items?: { resource_name?: string; resource_type?: string; duration?: number }[];
}

const ubicloudAdapter: ProviderAdapter<AdapterAccount> = {
  // A new project's quota. Ubicloud raises it for a verified one.
  limits: { vcpus: 32 },
  async start(ctx, account, lease): Promise<StartResult> {
    const refuse = (code: ErrorCode, detailCode: string, message: string): StartResult => ({
      ok: false,
      refusal: { code, detailCode, outcome: "failed", retryAfterSeconds: null },
      message,
    });
    const body = vmBody(lease);
    const { os, arch, cpus, memoryGib } = lease.shape;
    if (!body)
      return refuse(
        "unsupported",
        "size_unavailable",
        `Ubicloud has no ${os}/${arch} machine with ${cpus} vCPUs and ${memoryGib} GiB of memory`,
      );
    if (!credentials(account.key))
      return refuse("unauthenticated", "project_missing", NO_CREDENTIALS);
    let answer: Answer;
    try {
      answer = await call(ctx, account, "POST", pathOf(lease.leaseId), body);
      // A project without our image, or without a ready version of it: plain Ubuntu, where the init
      // script installs what's missing. The API names the first `boot_image`, the second `machine_image`.
      const details = answer.status === 400 ? detailsOf(answer) : {};
      if ("boot_image" in details || "machine_image" in details)
        answer = await call(ctx, account, "POST", pathOf(lease.leaseId), vmBody(lease, BASE_IMAGE));
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { ok: false, refusal: null, message: `no answer from Ubicloud: ${text}` };
    }
    if (answer.status < 200 || answer.status > 299) {
      const refusal = startRefusal(answer);
      return {
        ok: false,
        refusal,
        message: `Ubicloud answered ${answer.status} (${refusal.detailCode ?? refusal.code})`,
      };
    }
    if (!isState(answer.body))
      return { ok: false, refusal: null, message: "Ubicloud answered without a VM" };
    return {
      ok: true,
      providerRef: lease.leaseId,
      acceptedAt: new Date(ctx.now()).toISOString(),
    };
  },

  // With a ref the VM existed, so one Ubicloud no longer has was deleted.
  async status(ctx, account, leaseId, ref) {
    const { status, body } = await call(ctx, account, "GET", pathOf(leaseId));
    if (status === 404) return ref ? "ended" : "unknown";
    if (status !== 200 || !isState(body))
      throw new Error(`Ubicloud answered ${status} to a VM read`);
    return leaseStatus(body.state);
  },

  // Without a ref the start never answered, so the VM may not be there yet. Deleting says nothing
  // about that, so look first.
  async cancel(ctx, account, leaseId, _reason, ref): Promise<CancelResult> {
    if (!ref) {
      const read = await call(ctx, account, "GET", pathOf(leaseId)).catch(() => null);
      if (read?.status === 404) return "unknown";
    }
    return (await deleteVm(ctx, account, leaseId)) ? "cancelled" : false;
  },

  release: (ctx, account, leaseId) => deleteVm(ctx, account, leaseId),

  // Ubicloud bills a VM by the minute, from when it's up until it's gone, and its line stops
  // changing then. A deleted VM without a line never came up, so it used nothing.
  async usage(ctx, account, leaseId): Promise<Usage | null> {
    const vm = await call(ctx, account, "GET", pathOf(leaseId)).catch(() => null);
    if (vm?.status !== 404) return null;
    const answer = await call(ctx, account, "GET", "/billing/invoice/current").catch(() => null);
    const invoice = answer?.body as Invoice | null | undefined;
    if (answer?.status !== 200 || !Array.isArray(invoice?.items)) return null;
    // A lease from before this invoice's month may have minutes on the last one.
    const begin = Date.parse(invoice.begin_time ?? "");
    if (!(leaseTime(leaseId) >= begin)) return null;
    const minutes = invoice.items
      .filter((item) => item.resource_name === leaseId && item.resource_type === "VmVCpu")
      .map((item) => item.duration);
    if (!minutes.every((n): n is number => typeof n === "number" && n >= 0)) return null;
    const seconds = minutes.reduce((sum, n) => sum + n, 0) * 60;
    return {
      status: "final",
      as_of: new Date(ctx.now()).toISOString(),
      lines:
        seconds > 0 ? [{ item: "machine", quantity: String(seconds), unit: "machine_second" }] : [],
    };
  },
};

export default ubicloudAdapter;
