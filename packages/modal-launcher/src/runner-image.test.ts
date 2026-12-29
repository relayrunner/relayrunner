import { describe, expect, it } from "vitest";
import type { App, ModalClient } from "modal";
import { DEFAULT_BASE, runnerImage } from "./runner-image.ts";

// A Modal client whose named image can be republished: each build returns a new layer id for the
// base it was built on, and counts how many builds ran.
function fakeModal() {
  let current = "im-base1";
  const builds: string[] = [];
  const layers: string[] = [];
  const image = (imageId: string) => ({
    imageId,
    dockerfileCommands: (commands: string[]) => ({
      build: async () => {
        layers.push(commands.join("\n"));
        builds.push(imageId);
        return { imageId: `im-layer-on-${imageId}` };
      },
    }),
  });
  const modal = {
    images: {
      fromName: async () => image(current),
      fromId: async (id: string) => image(id),
      fromRegistry: (tag: string) => image(`registry:${tag}`),
    },
  } as unknown as ModalClient;
  return { modal, builds, layers, republish: (id: string) => (current = id) };
}

describe("runnerImage", () => {
  it("reuses the layer for the same Modal image, and builds again once the name is republished", async () => {
    const { modal, builds, republish } = fakeModal();
    const app = {} as App;
    const env = { environment: "republish-test" };
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base1");
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base1");
    expect(builds).toEqual(["im-base1"]);
    republish("im-base2");
    expect((await runnerImage(modal, app, "team-ci", env)).imageId).toBe("im-layer-on-im-base2");
    expect(builds).toEqual(["im-base1", "im-base2"]);
  });

  it("reads a Modal name:tag as a Modal Image when the source says so", async () => {
    const { modal, builds } = fakeModal();
    const app = {} as App;
    const env = { environment: "source-test" };
    // Without a source the colon reads as a registry tag.
    expect((await runnerImage(modal, app, "team-ci:v2", env)).imageId).toBe(
      "im-layer-on-registry:team-ci:v2",
    );
    expect((await runnerImage(modal, app, "team-ci:v2", env, "modal")).imageId).toBe(
      "im-layer-on-im-base1",
    );
    expect((await runnerImage(modal, app, "plain", env, "registry")).imageId).toBe(
      "im-layer-on-registry:plain",
    );
    expect(builds).toEqual(["registry:team-ci:v2", "im-base1", "registry:plain"]);
  });

  it("adds the common tools to the default image, and leaves a workspace's own image without them", async () => {
    const { modal, layers } = fakeModal();
    const app = {} as App;
    const env = { environment: "tools-test" };
    await runnerImage(modal, app, null, env);
    await runnerImage(modal, app, "team-ci", env);
    // The same base set by hand is the workspace's own choice, so it gets a layer of its own.
    await runnerImage(modal, app, DEFAULT_BASE, env);
    expect(layers.map((layer) => layer.includes("/usr/local/bin/kubectl"))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("lets root use sudo on every image", async () => {
    const { modal, layers } = fakeModal();
    const env = { environment: "sudo-test" };
    await runnerImage(modal, {} as App, null, env);
    await runnerImage(modal, {} as App, "team-ci", env);
    expect(layers.map((layer) => layer.includes("root ALL=(ALL:ALL) NOPASSWD:ALL"))).toEqual([
      true,
      true,
    ]);
  });
});
