// The image a routed job's sandbox starts from: the workspace's own base image (or GitHub's runner
// image) with RelayRunner's runner setup added on top. Any base works if it has GitHub's runner at
// /home/runner (built FROM ghcr.io/actions/actions-runner, say) and is Debian or Ubuntu based. The
// layer adds what's missing of Docker, Buildx, zstd and iptables, and the start script
// (images/ci-docker), so a workspace never has to publish anything itself. The default image also gets
// the tools jobs most often expect from GitHub's hosted Ubuntu (TOOLS). A workspace's own image
// doesn't: it holds what the workspace chose.
//
// Modal keys built layers by their definition, so after the first job builds it, every later start
// on the same base reuses it.
import { readFileSync } from "node:fs";
import type { App, Image, ModalClient } from "modal";
import type { ImageSource } from "./protocol.ts";

export const DEFAULT_BASE = "ghcr.io/actions/actions-runner:2.338.2";
const DOCKER = "27.5.1";
const BUILDX = "0.21.2";
const FILES = ["start.sh", "dockerd.sh"];

const APT_TOOLS =
  "build-essential git-lfs python-is-python3 python3-pip python3-venv rsync skopeo wget xz-utils zip";

// The versions GitHub's ubuntu-24.04 image has. `path` is the binary inside a .tar.gz.
// https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md
const TOOLS: { name: string; url: string; sha256: string; path?: string }[] = [
  {
    name: "kubectl",
    url: "https://dl.k8s.io/release/v1.37.3/bin/linux/amd64/kubectl",
    sha256: "9a1b55af2795b25dd288dbef62387db9b5530087ab918d28c6ad067f2e3cb07c",
  },
  {
    name: "helm",
    url: "https://get.helm.sh/helm-v3.22.1-linux-amd64.tar.gz",
    sha256: "896cf63684a42a723d61c980369d6e588330927deb13676ca0d85006dd6da0ea",
    path: "linux-amd64/helm",
  },
  {
    name: "yq",
    url: "https://github.com/mikefarah/yq/releases/download/v4.54.3/yq_linux_amd64",
    sha256: "129534601871538efe0ba4c5e62a34fb1d5f469bcb975c4fddeb467d82974973",
  },
  {
    name: "gh",
    url: "https://github.com/cli/cli/releases/download/v2.106.0/gh_2.106.0_linux_amd64.tar.gz",
    sha256: "a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033",
    path: "gh_2.106.0_linux_amd64/bin/gh",
  },
];

const NO_RUNNER =
  "The image has no GitHub runner at /home/runner/run.sh. Build it FROM ghcr.io/actions/actions-runner.";

function toolLayer(): string[] {
  const installs = TOOLS.map(({ name, url, sha256, path }) =>
    [
      `curl -fsSL --retry 3 -o /tmp/tool ${url}`,
      `echo "${sha256}  /tmp/tool" | sha256sum -c -`,
      path
        ? `tar -xzOf /tmp/tool ${path} > /usr/local/bin/${name} && chmod 755 /usr/local/bin/${name}`
        : `install -m 755 /tmp/tool /usr/local/bin/${name}`,
    ].join(" && "),
  );
  return [
    `RUN apt-get update && apt-get install -y --no-install-recommends ${APT_TOOLS} && rm -rf /var/lib/apt/lists/*`,
    `RUN ${installs.join(" && ")} && rm /tmp/tool`,
  ];
}

/** `tools`: also add the common tools, for the default image. */
export function runnerLayer(tools: boolean): string[] {
  const dir = new URL("../images/ci-docker/", import.meta.url);
  const copy = FILES.map((file) => {
    const body = readFileSync(new URL(file, dir)).toString("base64");
    return `RUN echo ${body} | base64 -d > /opt/relayrunner/${file} && chmod +x /opt/relayrunner/${file}`;
  });
  return [
    "USER root",
    `RUN test -x /home/runner/run.sh || { echo "${NO_RUNNER}"; exit 1; }`,
    // Only what the base lacks, so a base that already has Docker keeps its own.
    "RUN set -e; need=''; for t in curl:curl zstd:zstd iptables:iptables bc:bc; do command -v ${t%%:*} >/dev/null || need=\"$need ${t#*:}\"; done; " +
      'if [ -n "$need" ]; then apt-get update && apt-get install -y --no-install-recommends ca-certificates $need && rm -rf /var/lib/apt/lists/*; fi',
    `RUN command -v dockerd >/dev/null || curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER}.tgz | tar -xz --strip-components=1 -C /usr/local/bin`,
    `RUN docker buildx version >/dev/null 2>&1 || { mkdir -p /usr/local/lib/docker/cli-plugins && curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-buildx https://github.com/docker/buildx/releases/download/v${BUILDX}/buildx-v${BUILDX}.linux-amd64 && chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx; }`,
    // Jobs run as root here, and GitHub's runner image only lets the sudo group use sudo.
    "RUN ! command -v sudo >/dev/null || sudo -n true 2>/dev/null || echo 'root ALL=(ALL:ALL) NOPASSWD:ALL' >> /etc/sudoers",
    ...(tools ? toolLayer() : []),
    "RUN mkdir -p /opt/relayrunner",
    ...copy,
  ];
}

/**
 * The base an image setting names: a Modal Image id (`im-…`), a registry tag, or a Modal Image name
 * (`name` or `name:tag`) in the account. Without a source, anything with a `/` or `:` is a registry
 * tag.
 */
export async function baseImage(
  modal: ModalClient,
  ref: string | null | undefined,
  environment: { environment?: string },
  source?: ImageSource | null,
): Promise<Image> {
  const value = ref?.trim();
  if (!value) return modal.images.fromRegistry(DEFAULT_BASE);
  if (sourceOf(value, source) === "registry") return modal.images.fromRegistry(value);
  if (isImageId(value)) return modal.images.fromId(value);
  return modal.images.fromName(value, environment);
}

const isImageId = (value: string) => /^im-[A-Za-z0-9]+$/.test(value);

/** Where an image setting points, from its source or else its text. */
export function sourceOf(value: string, source?: ImageSource | null): ImageSource {
  if (source) return source;
  return !isImageId(value) && isRegistryTag(value) ? "registry" : "modal";
}

/** Whether an image setting is a registry tag rather than a Modal Image. */
export const isRegistryTag = (value: string) => value.includes("/") || value.includes(":");

// Built image ids by base, for as long as this container lives. A Modal Image name is keyed by the
// version it resolves to now, so republishing under the same name builds the new one on the next
// job rather than reusing the old layer.
const built = new Map<string, Promise<string>>();

/** The base with the runner layer, built in the workspace's app (fast once Modal has it). */
export async function runnerImage(
  modal: ModalClient,
  app: App,
  ref: string | null | undefined,
  environment: { environment?: string },
  source?: ImageSource | null,
): Promise<Image> {
  const own = ref?.trim();
  const value = own || DEFAULT_BASE;
  const named = !!own && sourceOf(value, source) === "modal" && !isImageId(value);
  // Only a name can point somewhere new; resolving it is one quick lookup.
  const base = named ? await baseImage(modal, ref, environment, source) : null;
  const key = `${environment.environment ?? ""}|${own ? "" : "default|"}${base ? base.imageId : `${sourceOf(value, source)}:${value}`}`;
  let id = built.get(key);
  if (!id) {
    id = (base ? Promise.resolve(base) : baseImage(modal, ref, environment, source)).then(
      async (image) => {
        try {
          return (await image.dockerfileCommands(runnerLayer(!own)).build(app)).imageId;
        } catch (error) {
          // Modal's build error leaves out the build's output, so say why when it's the usual reason.
          if (!(await hasRunner(modal, app, image))) throw new Error(NO_RUNNER, { cause: error });
          throw error;
        }
      },
    );
    built.set(key, id);
    id.catch(() => built.delete(key));
  }
  return modal.images.fromId(await id);
}

// Whether the base has GitHub's runner, checked in a short sandbox. Counts as yes when the check
// itself can't run, so the build's own error is reported instead.
async function hasRunner(modal: ModalClient, app: App, base: Image) {
  try {
    const sandbox = await modal.sandboxes.create(app, base, {
      command: ["test", "-x", "/home/runner/run.sh"],
      timeoutMs: 60_000,
    });
    return (await sandbox.wait()) === 0;
  } catch {
    return true;
  }
}
