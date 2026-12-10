// Tear runs the models in Bun, where only workerd's `cloudflare:workers` is missing: give them the
// stand-in Vitest uses (vitest.config.ts). Imported first by each *.tear.ts file.
declare const Bun: {
  plugin(plugin: {
    name: string;
    setup(build: {
      module(id: string, load: () => Promise<{ exports: object; loader: "object" }>): void;
    }): void;
  }): void;
};

Bun.plugin({
  name: "cloudflare-workers",
  setup(build) {
    build.module("cloudflare:workers", async () => ({
      exports: await import("../../../../tests/cloudflare-workers.ts"),
      loader: "object",
    }));
  },
});
