---
"relayrunner": minor
---

Manage runner orders from the terminal with `relayrunner order`. Read a workspace or repository's order as text or JSON, replace its steps with `order set`, or put a repository back on the workspace's order with `order reset`. The first time, you approve the CLI in your browser and pick the workspaces it may use. It then shows in Settings › Agents, where you allow it to make changes or disconnect it.

Use `machine:personal` for Personal runners or `machine:shared` for Shared runners, optionally followed by `:skip`. Plain `machine` includes both kinds. Each kind can appear at most once. The CLI preserves these choices when reading and saving orders. The API validates provider keys and caps. The CLI prints its validation messages with each issue's path, and warns when the saved order dropped a cap the provider doesn't take.

On a Linux or Intel Mac runner, where jobs run on the host, sign-in warns that those jobs can use the CLI's sign-in once Allow changes is on.
