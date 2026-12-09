# @relayrunner/modal-launcher

The container that starts GitHub Actions runners in a workspace's own Modal account, and the protocol the API uses to talk to it.

Modal's JS SDK speaks gRPC over `node:http2`, which Workers don't have, so the API can't call Modal itself. The API's `ModalLauncher` Durable Object (one per workspace) starts this container (a Cloudflare Container with internet access) and POSTs requests to `/run`:

- `verify`: finds or creates the `relayrunner` app in the workspace's Modal account, to check the token.
- `start`: counts the workspace's running sandboxes against its limit, then starts a sandbox from GitHub's runner image with a one-job JIT config. The runner takes one job and exits, and the sandbox ends with it.
- `status`: whether a sandbox is still running.
- `stop`: stops a sandbox.

Every request carries the workspace's Modal token, and the server makes a fresh Modal client for it, so nothing outlives the request. The JIT config reaches the sandbox as a Modal secret, never on the command line.

## Files

- `src/protocol.ts` (exported as `@relayrunner/modal-launcher/protocol`): the port and the request and response types.
- `src/server.ts`: the HTTP server the container runs. Node runs it as TypeScript directly (type stripping), so it uses no TypeScript-only syntax.
- `Dockerfile`: the image, with Modal's SDK pinned. `apps/api/wrangler.jsonc` points at it, and deploying the API builds and pushes it when anything in this folder changed.
