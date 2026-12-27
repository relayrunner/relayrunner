# RelayRunner videos

A design system and component library for making RelayRunner videos with
[HyperFrames](https://hyperframes.heygen.com). The brand, the provider logos and the common
pictures (jobs, runners, the router) are built once in `design/`, so a new video is a few short
scene files that say what happens when, not a new design.

```
video/
  design/            shared by every video
    tokens.css       colours, type, spacing, motion (and the HyperFrames theme contract)
    components.css   the look of every component
    rr.js            the component library: window.RR
    providers.js     provider names, colours and logos (generated)
    providers/       provider logo tiles (generated, from apps/site/public/providers)
    brand/           mascot
    fonts/           Hanken Grotesk, JetBrains Mono
  videos/
    _template/       what new-video copies
    gallery/         every component in motion: the visual reference
    router/          a rough cut of the router video storyboard
  scripts/
    new-video.mjs    start a video
    render.mjs       render a video to renders/<name>.mp4
    sync-brand.mjs   refresh providers.js and the logos from the repo
```

## Make a video

```sh
node video/scripts/new-video.mjs launch-week
cd video/videos/launch-week
npx hyperframes@0.10.76 preview          # live preview in the browser
node ../../scripts/render.mjs launch-week  # MP4 in video/renders/
```

A video is an `index.html` that mounts one scene per beat, and a `compositions/<scene>.html` for
each. A scene file is a list of beats on one timeline:

```html
<template>
  <style>
    #root {
      position: absolute;
      inset: 0;
    }
  </style>
  <div id="root" data-composition-id="route" data-width="1920" data-height="1080"></div>
  <script>
    (() => {
      const st = RR.stage("route"); // the branded canvas for this scene
      const tl = gsap.timeline({ paused: true });

      const r = RR.routing(st, {
        targets: [
          { id: "mac", provider: "machines", title: "MacBook Pro", sub: "online", state: "online" },
          { id: "gh", provider: "github", title: "GitHub-hosted", sub: "billed per minute" },
        ],
      });
      r.enter(tl, 0.3);
      r.send(tl, 2.0, { to: "mac", label: "ci / test", kind: "test" });
      r.setState(tl, 5.0, "mac", "offline", { sub: "offline · lid closed" });
      r.stream(tl, 5.4, 9, { every: 0.5, pick: () => "gh" });

      window.__timelines["route"] = tl;
    })();
  </script>
</template>
```

To add a scene, add a file and a host `<div>` in `index.html` (copy one: the host's `id`, its
`data-composition-id` and the scene's id are the same word), then move the root's `data-duration`
to the new end. `videos/router` is a complete example.

## Components

Everything is on `window.RR`. Builders take plain data and return placed DOM; motion helpers take
the scene's timeline and a time in seconds. `videos/gallery` shows each one.

**Scenes** (higher-level pictures, each with its own motion):

|                        | What it draws                                                                   | Motion                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `RR.routing(st, cfg)`  | GitHub on the left, the router in the middle, places a job can run on the right | `enter`, `send` (one job rides to a target and its tally counts it), `stream` (many), `setState` (online, offline, depleted) |
| `RR.flood(st, cfg)`    | a run list filling with jobs, each billing minutes, under a quota meter         | `run(tl, from, to, { perSecond, meterTo })`                                                                                  |
| `RR.fallback(st, cfg)` | a job card and the runner order as lanes                                        | `enter`, `resolve(tl, at, [["skip", "offline"], ["take", "takes the job"]])`                                                 |
| `RR.title(st, d)`      | kicker, headline with `*highlight*`, sub, lockup                                | `enter`, `exit`                                                                                                              |
| `RR.endCard(st, d)`    | lockup, line, command, URL                                                      | `enter`                                                                                                                      |

**Primitives** (place them with a box `{ x, y, w, h }` in canvas pixels):

|                                                               |                                                                         |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `RR.logo(id, size)`                                           | a provider's logo tile                                                  |
| `RR.chip(text, tone)`                                         | status pill; tone `go`, `run`, `fail`, `idle` or a provider id          |
| `RR.status(s)`                                                | GitHub's job icon: `queued`, `running`, `success`, `failure`, `skipped` |
| `RR.job(d, box)`                                              | a workflow job card: workflow, event, name, status, `runs-on`, runner   |
| `RR.row(d, box)`                                              | one line of a run list: status, name, kind colour, runner, cost         |
| `RR.lane(d, box)`                                             | a runner as a wide card: logos, title, subtitle, meter, chip            |
| `RR.node(d, box)`                                             | a runner as a disc with a label and a job tally                         |
| `RR.hub(d, box)`                                              | the router disc with the mascot                                         |
| `RR.meter(d, box)`                                            | a quota bar with "2,520 of 3,000 min"                                   |
| `RR.terminal(d, box)`                                         | a terminal window; commands type, output prints                         |
| `RR.headline(d, box)`, `RR.stat(d, box)`, `RR.lockup(d, box)` | text blocks                                                             |
| `RR.wire(svg, a, b, { shape })`                               | a line, S-curve or elbow between two points                             |

**Motion**: `RR.enter`, `RR.exit`, `RR.pop`, `RR.count`, `RR.type`, `RR.print`, `RR.draw`,
`RR.travel`, `RR.setStatus`, `RR.spin`, `RR.setState`, `RR.fillMeter`, `RR.setText`. Things arrive
with `expo.out` and leave faster than they came. Nothing reads the clock or `Math.random`
(`RR.rng(seed)` gives repeatable randomness), so every render of a frame is identical.

## Rules

These keep the videos looking like one series. Most are already built into the components.

- **Colour has one meaning.** Green is your own machine, online, the router's pick. Amber is GitHub
  minutes being billed or a quota filling. Grey is GitHub-hosted and anything idle. A provider
  appears in its own brand colour and logo, never recoloured.
- **Type.** Hanken Grotesk for words, JetBrains Mono for anything a machine prints (job names,
  labels, commands, numbers in meters). Text someone has to read is at least 28 px; HyperFrames'
  `check` warns below that. Headlines highlight one phrase in green with `*…*`.
- **Layout.** 1920×1080 at 30 fps, 128 px side margins, dark theme unless a video asks for
  `RR.stage(id, { theme: "light" })`.
- **Real things.** Logos come from `providers.js`, job names look like real workflow jobs, and CLI
  output is copied from `apps/cli`. Numbers shown as facts come from real data.
- **Providers.** Be positive about every third-party provider and don't set them against each
  other. GitHub's limits (minutes, macOS capacity) are fair to show. Don't suggest using up a
  provider's free credits and moving on; only GitHub's included minutes are spent first.
- **Copy** follows the repo's writing rules in [AGENTS.md](../AGENTS.md#writing-copy).

## When a provider changes

```sh
node video/scripts/sync-brand.mjs
```

It reads names from `providers/catalog/*/provider.json`, colours from
`apps/site/src/lib/strengths.ts` and logos from `apps/site/public/providers/`, and rewrites
`design/providers.js` and `design/providers/`.
