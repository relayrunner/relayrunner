// RelayRunner video components for HyperFrames. Load after GSAP and providers.js (see videos/_template/index.html). Everything hangs off window.RR:
//
//   RR.stage(id, opts)        the scene's root, sized and themed, ready to fill
//   primitives                RR.logo, RR.chip, RR.status, RR.job, RR.row, RR.lane, RR.node,
//                             RR.hub, RR.meter, RR.terminal, RR.lockup, RR.headline, RR.stat
//   motion                    RR.enter, RR.exit, RR.pop, RR.count, RR.type, RR.draw, RR.travel,
//                             RR.setStatus, RR.spin, RR.setState, RR.fillMeter
//   scenes                    RR.routing, RR.flood, RR.fallback, RR.title, RR.endCard
//
// Every builder takes plain data and returns DOM it has already placed; every motion helper takes
// the scene's timeline and a time in seconds, so a scene file reads as a list of beats. Nothing
// here reads the clock or Math.random: the same seek always draws the same frame.

(() => {
  const W = 1920;
  const H = 1080;
  const P = () => window.RR_PROVIDERS || {};
  const asset = (path) => path; // assets are project-relative: design/...

  // ── DOM helpers ──────────────────────────────────────────────
  function h(tag, cls, html) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (html != null) el.innerHTML = html;
    return el;
  }
  const esc = (s) =>
    String(s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  // `*word*` → highlighted, the one emphasis the headlines use.
  const rich = (s) => esc(s).replace(/\*([^*]+)\*/g, "<em>$1</em>");

  /** Absolutely position an element: place(el, {x, y, w, h}) in canvas pixels. */
  function place(el, box = {}) {
    el.classList.add("rr-abs");
    if (box.x != null) el.style.left = `${box.x}px`;
    if (box.y != null) el.style.top = `${box.y}px`;
    if (box.w != null) el.style.width = `${box.w}px`;
    if (box.h != null) el.style.height = `${box.h}px`;
    return el;
  }
  function put(parent, el, box) {
    if (box) place(el, box);
    parent.appendChild(el);
    return el;
  }

  /** A seeded random number generator (mulberry32), for crowds that look random but never change. */
  function rng(seed = 1) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const fmt = (n) => Math.round(n).toLocaleString("en-US");

  /** A provider's facts: name, brand colour and logo, from providers.js. */
  function provider(id) {
    const p = P()[id];
    if (!p) throw new Error(`Unknown provider "${id}". Run node video/scripts/sync-brand.mjs?`);
    return { id, ...p };
  }

  const JOB_KINDS = ["test", "build", "lint", "e2e", "deploy", "other"];
  const kindColor = (k) => `var(--rr-job-${JOB_KINDS.includes(k) ? k : "other"})`;

  // ── Stage ────────────────────────────────────────────────────
  /**
   * The scene's root element, turned into a branded stage. Call once at the top of a scene file
   * with the scene's data-composition-id. opts.theme: "dark" (default) or "light"; opts.plain
   * leaves out the backdrop glow.
   */
  function stage(id, opts = {}) {
    // Filter rather than interpolate a selector: HyperFrames' bundler rejects templated selectors.
    const all = [...document.querySelectorAll("[data-composition-id]")].filter(
      (el) => el.dataset.compositionId === id,
    );
    const root = all[all.length - 1];
    if (!root) throw new Error(`No element with data-composition-id="${id}"`);
    const el = h("div", "rr-stage");
    el.dataset.theme = opts.theme || "dark";
    if (opts.plain) el.style.background = "var(--rr-bg)";
    root.appendChild(el);
    el.svg = svgLayer(el);
    return el;
  }

  function svgLayer(parent) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "rr-wires");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    parent.appendChild(svg);
    return svg;
  }

  // ── Primitives ───────────────────────────────────────────────

  /** A provider's logo tile. */
  function logo(id, size = 56) {
    const img = h("img", "rr-logo");
    img.src = asset(provider(id).logo);
    img.alt = "";
    img.style.setProperty("--size", `${size}px`);
    return img;
  }

  /** A status pill. tone: "go" | "run" | "fail" | "idle" | a provider id. */
  function chip(text, tone = "idle") {
    const el = h("span", "rr-chip", esc(text));
    if (P()[tone]) {
      el.dataset.tone = "provider";
      el.style.setProperty("--p", provider(tone).color || "var(--rr-ink-2)");
    } else el.dataset.tone = tone;
    return el;
  }

  const CHECK = `<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#03140a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const CROSS = `<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7m0-7l-7 7" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>`;
  const SKIP = `<svg viewBox="0 0 16 16"><path d="M4 12L12 4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" style="color:var(--rr-idle)"/></svg>`;

  /** GitHub Actions' job status icon: queued, running, success, failure or skipped. */
  function status(s = "queued", size) {
    const el = h(
      "span",
      "rr-status",
      `<i class="q"></i><i class="r"></i><i class="ok">${CHECK}</i><i class="x">${CROSS}</i><i class="sk">${SKIP}</i>`,
    );
    el.dataset.s = s;
    if (size) el.style.setProperty("--size", `${size}px`);
    return el;
  }

  /**
   * A workflow job card.
   * job({ name: "ci / test", workflow: "ci.yml", event: "push", runsOn: "ubuntu-latest",
   *       status: "running", runner: "blacksmith" }, { x, y, w: 560 })
   */
  function job(d, box) {
    const el = h("div", "rr-job");
    const meta = h("div", "meta");
    meta.append(
      logo("github", 26),
      h("span", "", esc(`${d.workflow || "ci.yml"} · ${d.event || "push"}`)),
    );
    const name = h("div", "name");
    const st = status(d.status || "queued", 32);
    name.append(st, h("span", "", esc(d.name)));
    el.append(meta, name);
    if (d.runsOn !== false) {
      const ro = h("div", "ro", `runs-on: <b>${esc(d.runsOn || "relay")}</b>`);
      if (d.runner) {
        const where = h("span", "where");
        where.style.cssText = "margin-left:auto;display:flex;align-items:center;gap:10px";
        where.append(logo(d.runner, 26), h("span", "", esc(provider(d.runner).name)));
        ro.append(where);
      }
      el.append(ro);
      el.ro = ro;
    }
    el.statusEl = st;
    return box ? place(el, { w: 560, ...box }) : el;
  }

  /**
   * One line of a run list.
   * row({ name: "ci / test", kind: "test", status: "success", runner: "github", cost: "2 min",
   *       costTone: "run" }, { x, y, w: 820 })
   */
  function row(d, box) {
    const el = h("div", "rr-row");
    el.style.setProperty("--k", kindColor(d.kind));
    const st = status(d.status || "queued");
    const label = h("span", "label", esc(d.name));
    el.append(st, h("i", "kind"), label);
    if (d.runner) {
      const where = h("span", "where");
      where.append(logo(d.runner, 28), h("span", "", esc(d.where || provider(d.runner).name)));
      el.append(where);
      el.where = where;
    }
    if (d.cost != null) {
      const cost = h("span", `cost${d.costTone ? ` is-${d.costTone}` : ""}`, esc(d.cost));
      el.append(cost);
      el.cost = cost;
    }
    el.statusEl = st;
    return box ? place(el, { w: 820, ...box }) : el;
  }

  /**
   * A place a job can run, as a wide card (the fallback-chain look).
   * lane({ providers: ["groundbox", "instabox"], title, sub, chip: ["takes the job", "go"],
   *        meter: { used, total }, state: "online" }, { x, y, w: 980, h: 150 })
   */
  function lane(d, box) {
    const el = h("div", "rr-lane");
    const ids = d.providers || (d.provider ? [d.provider] : []);
    if (ids.length) {
      const logos = h("div", "rr-logos");
      ids.forEach((id) => logos.append(logo(id, ids.length > 1 ? 64 : 76)));
      el.append(logos);
    }
    const text = h("div", "text");
    const title = h("div", "title", rich(d.title || provider(ids[0]).name));
    text.append(title);
    if (d.sub) text.append(h("div", "subtitle", esc(d.sub)));
    el.append(text);
    if (d.meter) {
      el.meter = meter(d.meter);
      el.append(el.meter);
    }
    if (d.chip) {
      el.chip = chip(...[].concat(d.chip));
      el.append(el.chip);
    }
    if (d.state) el.dataset.state = d.state;
    el.titleEl = title;
    return box ? place(el, { w: 980, h: 150, ...box }) : el;
  }

  /**
   * A place a job can run, as a disc with a label (the router-diagram look).
   * node({ provider: "machines", title: "MacBook Pro", sub: "online", state: "online", tally: true,
   *        d: 116 }, { x, y })   x, y is the disc's centre.
   */
  function node(d, box = {}) {
    const el = h("div", "rr-node");
    const D = d.d || 116;
    el.style.setProperty("--d", `${D}px`);
    const disc = h("div", "disc");
    const ring = h("i", "ring");
    disc.append(d.provider ? logo(d.provider, Math.round(D * 0.52)) : h("span"), ring);
    el.append(disc);
    const text = h("div", "text");
    const title = h("div", "title", rich(d.title || (d.provider ? provider(d.provider).name : "")));
    const sub = h("div", "subtitle", esc(d.sub || ""));
    text.append(title, sub);
    if (d.tally) {
      el.tallyEl = h("div", "tally", d.tallyText ? esc(d.tallyText(0)) : "0 jobs");
      text.append(el.tallyEl);
    }
    el.append(text);
    if (d.state) el.dataset.state = d.state;
    el.disc = disc;
    el.ring = ring;
    el.sub = sub;
    el.D = D;
    if (box.x != null) {
      place(el, { x: box.x - D / 2, y: box.y - D / 2 });
      el.cx = box.x;
      el.cy = box.y;
    }
    return el;
  }

  /** The router: the mascot in a glowing disc with "relayrunner" under it. x, y is the centre. */
  function hub(d = {}, box = {}) {
    const el = h("div", "rr-hub");
    const D = d.d || 190;
    el.style.setProperty("--d", `${D}px`);
    const disc = h("div", "disc", `<img src="${asset("design/brand/runner-head.svg")}" alt="">`);
    el.append(disc);
    if (d.label !== false) el.append(h("div", "label", esc(d.label || "relayrunner")));
    el.disc = disc;
    el.D = D;
    if (box.x != null) {
      place(el, { x: box.x - 200, y: box.y - D / 2, w: 400 });
      el.cx = box.x;
      el.cy = box.y;
    }
    return el;
  }

  /**
   * A quota meter. meter({ label: "GitHub minutes", used: 1200, total: 3000, unit: "min",
   * tone: "run", big: true }). Animate it with RR.fillMeter.
   */
  function meter(d, box) {
    const el = h("div", `rr-meter${d.big ? " is-big" : ""}`);
    if (d.tone) el.dataset.tone = d.tone;
    const top = h("div", "top");
    const value = h("span", "");
    top.append(h("span", "", esc(d.label || "")), value);
    const track = h("div", "track");
    const fill = h("div", "fill");
    track.append(fill);
    el.append(top, track);
    el.d = { unit: "min", total: 3000, used: 0, ...d };
    el.valueEl = value;
    el.fillEl = fill;
    const paint = (used) => {
      value.innerHTML = `<b>${fmt(used)}</b> of ${fmt(el.d.total)} ${esc(el.d.unit)}`;
    };
    el.paint = paint;
    paint(el.d.used);
    gsap.set(fill, { scaleX: el.d.used / el.d.total });
    return box ? place(el, { w: 420, ...box }) : el;
  }

  /**
   * A terminal window. lines: [{ cmd: "npx relayrunner connect" }, { out: "…", html: true }].
   * Commands start empty when typed with RR.type; pass { typed: false } to show them filled.
   */
  function terminal(d, box) {
    const el = h("div", "rr-term");
    el.append(h("div", "bar", `<i></i><i></i><i></i><span>${esc(d.title || "zsh")}</span>`));
    const body = h("div", "body");
    el.lines = (d.lines || []).map((l) => {
      const line = h("div", `line ${l.cmd != null ? "is-cmd" : "is-out"}`);
      line.full = l.cmd != null ? l.cmd : l.out;
      if (l.cmd != null && l.typed !== false) line.textContent = "";
      else if (l.html) line.innerHTML = l.out;
      else line.textContent = line.full;
      line.isHtml = !!l.html;
      body.append(line);
      return line;
    });
    el.append(body);
    return box ? place(el, { w: 1100, ...box }) : el;
  }

  /** Mascot, wordmark and an optional tagline. */
  function lockup(d = {}, box) {
    const el = h(
      "div",
      "rr-lockup",
      `<img src="${asset("design/brand/runner-head.svg")}" alt=""><span class="word">relayrunner</span>` +
        (d.tag !== false
          ? `<span class="tag">${esc(d.tag || "Smart routing for GitHub Actions")}</span>`
          : ""),
    );
    return box ? place(el, box) : el;
  }

  /**
   * A kicker over a headline. headline({ kicker, text: "One router for *every CI runner*",
   * size: 88 }). Words are wrapped in spans so RR.enter can stagger them (el.words).
   */
  function headline(d, box) {
    const el = h("div", "rr-headblock");
    if (d.kicker) {
      el.kicker = h("div", "rr-kicker", esc(d.kicker));
      el.kicker.style.marginBottom = "18px";
      el.append(el.kicker);
    }
    const h1 = h("h1", "rr-headline");
    h1.style.fontSize = `${d.size || 88}px`;
    // Wrap each word (keeping <em> runs) so the words can enter one by one.
    const parts = rich(d.text).split(/(<em>.*?<\/em>)/);
    h1.innerHTML = parts
      .map((part) => {
        const em = part.startsWith("<em>");
        const words = part.replace(/<\/?em>/g, "").split(/(\s+|<br>)/);
        return words
          .map((w) =>
            w.trim() && w !== "<br>"
              ? `<span class="rr-word">${em ? `<em>${w}</em>` : w}</span>`
              : w,
          )
          .join("");
      })
      .join("");
    h1.innerHTML = h1.innerHTML.replace(/\n/g, "<br>");
    el.append(h1);
    el.h1 = h1;
    el.words = [...h1.querySelectorAll(".rr-word")];
    if (d.sub) {
      el.subEl = h("div", "rr-sub", rich(d.sub));
      el.subEl.style.marginTop = "28px";
      if (d.subWidth) el.subEl.style.maxWidth = `${d.subWidth}px`;
      el.append(el.subEl);
    }
    return box ? place(el, box) : el;
  }

  /** One big number with a label. tone: a CSS colour or "go" | "run". */
  function stat(d, box) {
    const el = h("div", "rr-stat");
    const tone = { go: "var(--rr-go)", run: "var(--rr-run)", gh: "var(--rr-gh)" }[d.tone] || d.tone;
    if (tone) el.style.setProperty("--tone", tone);
    el.valueEl = h("div", "value", esc(d.value));
    el.append(el.valueEl);
    if (d.label) el.append(h("div", "label", esc(d.label)));
    return box ? place(el, box) : el;
  }

  /** A wire between two points. shape: "line" | "curve" (horizontal S) | "elbow". */
  function wire(svg, a, b, opts = {}) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    let d;
    if (opts.shape === "elbow") {
      const mx = opts.mid != null ? opts.mid : (a.x + b.x) / 2;
      const r = Math.min(18, Math.abs(b.y - a.y) / 2);
      const dir = b.y > a.y ? 1 : -1;
      d =
        Math.abs(b.y - a.y) < 1
          ? `M${a.x},${a.y} H${b.x}`
          : `M${a.x},${a.y} H${mx - r} Q${mx},${a.y} ${mx},${a.y + r * dir} V${b.y - r * dir} Q${mx},${b.y} ${mx + r},${b.y} H${b.x}`;
    } else if (opts.shape === "curve") {
      const k = (b.x - a.x) * (opts.tension ?? 0.5);
      d = `M${a.x},${a.y} C${a.x + k},${a.y} ${b.x - k},${b.y} ${b.x},${b.y}`;
    } else d = `M${a.x},${a.y} L${b.x},${b.y}`;
    p.setAttribute("d", d);
    p.setAttribute("class", `rr-wire${opts.cls ? ` ${opts.cls}` : ""}`);
    p.setAttribute("pathLength", "1000");
    svg.appendChild(p);
    return p;
  }

  // ── Motion ───────────────────────────────────────────────────
  // One vocabulary for every video: things arrive with expo.out, leave faster than they came, and
  // nothing bounces except a pop on an arrival.
  const EASE = { in: "expo.out", out: "power2.in", move: "power3.inOut", pop: "back.out(2.2)" };

  const fromFor = (from, dist) =>
    ({
      up: { y: dist },
      down: { y: -dist },
      left: { x: dist },
      right: { x: -dist },
      scale: { scale: 0.92 },
      fade: {},
    })[from] || { y: dist };

  /** Bring elements in. opts: from ("up"|"down"|"left"|"right"|"scale"|"fade"), dist, dur, stagger, blur. */
  function enter(tl, targets, at, opts = {}) {
    const { from = "up", dist = 28, dur = 0.7, stagger = 0.06, blur = false } = opts;
    const start = { opacity: 0, ...fromFor(from, dist) };
    const end = {
      opacity: 1,
      x: 0,
      y: 0,
      scale: 1,
      duration: dur,
      ease: opts.ease || EASE.in,
      stagger,
    };
    if (blur) {
      start.filter = "blur(10px)";
      end.filter = "blur(0px)";
    }
    tl.fromTo(targets, start, end, at);
    return at + dur;
  }

  /** Take elements out. */
  function exit(tl, targets, at, opts = {}) {
    const { to = "fade", dist = 20, dur = 0.35, stagger = 0 } = opts;
    const end = { opacity: 0, duration: dur, ease: EASE.out, stagger };
    if (to === "up") end.y = -dist;
    if (to === "down") end.y = dist;
    if (to === "scale") end.scale = 0.94;
    tl.to(targets, end, at);
    return at + dur;
  }

  /** A short scale pop, for an arrival. */
  function pop(tl, el, at, amount = 1.08) {
    tl.fromTo(
      el,
      { scale: 1 },
      {
        scale: amount,
        duration: 0.14,
        ease: "power2.out",
        yoyo: true,
        repeat: 1,
        immediateRender: false,
      },
      at,
    );
  }

  /** Count a number in el from → to. format(n) → string; defaults to 1,234. */
  function count(tl, el, from, to, at, dur = 1, format = fmt) {
    const o = { v: from };
    el.textContent = format(from);
    tl.fromTo(
      o,
      { v: from },
      {
        v: to,
        duration: dur,
        ease: "power1.inOut",
        onUpdate: () => (el.textContent = format(o.v)),
      },
      at,
    );
    return at + dur;
  }

  /** Swap el's text to `text` at a time (and back when seeking before it). */
  function setText(tl, el, text, at) {
    const before = el.textContent;
    const o = { v: 0 };
    tl.fromTo(
      o,
      { v: 0 },
      {
        v: 1,
        duration: 0.001,
        onUpdate: () => (el.textContent = o.v >= 1 ? text : before),
      },
      at,
    );
  }

  /** Type a terminal line (or any element) at `cps` characters a second. Returns the end time. */
  function type(tl, el, at, opts = {}) {
    const text = opts.text ?? el.full ?? el.textContent;
    const cps = opts.cps || 26;
    const caret = h("span", "caret");
    const o = { n: 0 };
    const dur = text.length / cps;
    const paint = () => {
      el.textContent = text.slice(0, Math.round(o.n));
      if (o.n < text.length || opts.keepCaret) el.append(caret);
    };
    tl.fromTo(o, { n: 0 }, { n: text.length, duration: dur, ease: "none", onUpdate: paint }, at);
    return at + dur;
  }

  /** Show a terminal output line (plain or html) at a time. */
  function print(tl, line, at) {
    if (line.isHtml) line.innerHTML = line.full;
    else line.textContent = line.full;
    tl.fromTo(line, { opacity: 0 }, { opacity: 1, duration: 0.12, ease: "none" }, at);
  }

  /** Draw a wire on from its start. */
  function draw(tl, path, at, dur = 0.8) {
    path.style.strokeDasharray = "1000 1000";
    tl.fromTo(
      path,
      { strokeDashoffset: 1000 },
      { strokeDashoffset: 0, duration: dur, ease: EASE.move },
      at,
    );
    return at + dur;
  }

  /**
   * Move an element along one wire or several in a row, centred on the line, visible only while it
   * travels. paths: an SVG path or an array of them. opts.ease defaults to power1.inOut.
   */
  function travel(tl, el, paths, at, dur = 1, opts = {}) {
    const legs = [].concat(paths);
    let lengths = null;
    const o = { p: 0 };
    const paint = () => {
      if (!lengths) lengths = legs.map((leg) => leg.getTotalLength());
      const total = lengths.reduce((x, y) => x + y, 0);
      let d = o.p * total;
      let i = 0;
      while (i < legs.length - 1 && d > lengths[i]) d -= lengths[i++];
      const pt = legs[i].getPointAtLength(Math.min(d, lengths[i]));
      el.style.transform = `translate(${pt.x}px, ${pt.y}px) translate(-50%, -50%)`;
      el.style.opacity = o.p > 0 && o.p < 1 ? "1" : opts.stay && o.p >= 1 ? "1" : "0";
    };
    tl.fromTo(
      o,
      { p: 0 },
      {
        p: 1,
        duration: dur,
        ease: opts.ease || "power1.inOut",
        onUpdate: paint,
        immediateRender: false,
      },
      at,
    );
    return at + dur;
  }

  /** Change a status icon (job card, row or the icon itself) at a time. */
  function setStatus(tl, el, s, at) {
    const icon = el.statusEl || el;
    const kids = { queued: ".q", running: ".r", success: ".ok", failure: ".x", skipped: ".sk" };
    Object.entries(kids).forEach(([name, sel]) => {
      const kid = icon.querySelector(sel);
      tl.set(kid, { opacity: name === s ? 1 : 0 }, at);
    });
    if (s === "success" || s === "failure") pop(tl, icon, at, 1.2);
  }

  /** Spin a running icon between two times (a full turn every 0.9 s). */
  function spin(tl, el, from, to) {
    const ring = (el.statusEl || el).querySelector(".r");
    tl.fromTo(
      ring,
      { rotation: 0 },
      { rotation: ((to - from) / 0.9) * 360, duration: to - from, ease: "none" },
      from,
    );
  }

  /**
   * Change a node or lane's state at a time: "online" | "offline" | "depleted" | "idle" | "active".
   * opts.sub replaces the subtitle; opts.chip = [text, tone] replaces a lane's chip.
   */
  function setState(tl, el, state, at, opts = {}) {
    const dim = state === "offline" || state === "idle";
    tl.to(el, { opacity: dim ? 0.45 : 1, duration: 0.4, ease: "power2.out" }, at);
    if (el.disc) {
      const border =
        state === "online" || state === "active"
          ? "var(--rr-go-edge)"
          : state === "depleted"
            ? "var(--rr-run-edge)"
            : "var(--rr-line)";
      tl.set(el.disc, { borderColor: border }, at);
    }
    if (el.classList.contains("rr-lane")) {
      const glow = state === "active" ? "var(--rr-glow)" : "var(--rr-shadow)";
      const border =
        state === "active" || state === "online"
          ? "var(--rr-go-edge)"
          : state === "depleted"
            ? "var(--rr-run-edge)"
            : "var(--rr-line)";
      tl.set(el, { boxShadow: glow, borderColor: border }, at);
    }
    if (opts.sub != null && el.sub) {
      setText(tl, el.sub, opts.sub, at);
      const color =
        state === "online"
          ? "var(--rr-go)"
          : state === "depleted"
            ? "var(--rr-run)"
            : "var(--rr-mute)";
      tl.set(el.sub, { color }, at);
    }
    if (opts.chip && el.chip) {
      const [text, tone] = opts.chip;
      setText(tl, el.chip, text, at);
      tl.set(el.chip, { attr: { "data-tone": tone } }, at);
    }
  }

  /** Fill a meter to `used` over `dur` seconds. */
  function fillMeter(tl, m, used, at, dur = 1, ease = "power1.inOut") {
    const o = { v: m.d.used };
    tl.fromTo(
      o,
      { v: m.d.used },
      { v: used, duration: dur, ease, onUpdate: () => m.paint(o.v) },
      at,
    );
    tl.fromTo(
      m.fillEl,
      { scaleX: m.d.used / m.d.total },
      { scaleX: Math.min(1, used / m.d.total), duration: dur, ease },
      at,
    );
    m.d.used = used;
    return at + dur;
  }

  // ── Scenes ───────────────────────────────────────────────────

  /**
   * The router diagram: jobs come in from GitHub on the left, pass the router and go to one of
   * the places on the right.
   *
   *   const r = RR.routing(stage, {
   *     source: { x: 300, y: 540, label: "GitHub Actions", sub: "workflow jobs" },
   *     hub:    { x: 900, y: 540 },
   *     targets: [
   *       { id: "mac", provider: "machines", title: "MacBook Pro", sub: "online", state: "online" },
   *       { id: "gh",  provider: "github",   title: "GitHub-hosted", sub: "billed per minute" },
   *     ],
   *     targetX: 1400,            // where the target discs sit
   *     spread: 250,              // vertical gap between targets
   *   });
   *   r.enter(tl, 0.2);                                       // build the diagram on
   *   r.send(tl, 2.0, { to: "mac", label: "ci / test", kind: "test" });
   *   r.setState(tl, 6.0, "mac", "offline", { sub: "offline · lid closed" });
   *   r.stream(tl, 2, 8, { every: 0.35, pick: (i, t) => (t < 6 ? "mac" : "gh") });
   */
  function routing(st, cfg) {
    const svg = st.svg;
    const src = { x: 260, y: 540, label: "GitHub Actions", sub: "workflow jobs", ...cfg.source };
    const hb = { x: 860, y: 540, ...cfg.hub };
    const tx = cfg.targetX ?? 1340;
    const spread = cfg.spread ?? 250;
    const n = cfg.targets.length;

    const source = node(
      { provider: "github", title: src.label, sub: src.sub, d: src.d || 104 },
      { x: src.x, y: src.y },
    );
    // Label the source above its disc so the wire can leave from the right.
    source.style.flexDirection = "column";
    source.style.alignItems = "center";
    source.style.gap = "16px";
    source.querySelector(".text").style.textAlign = "center";
    put(st, source);
    source.style.left = `${src.x - 200}px`;
    source.style.width = "400px";

    const router = put(st, hub(cfg.hub || {}, { x: hb.x, y: hb.y }));

    const targets = {};
    cfg.targets.forEach((t, i) => {
      const y = t.y ?? hb.y + (i - (n - 1) / 2) * spread;
      const el = node({ tally: cfg.tally !== false, ...t }, { x: t.x ?? tx, y });
      put(st, el);
      if (t.state === "offline" || t.state === "idle") el.style.opacity = "0.45";
      targets[t.id] = el;
    });

    const inWire = wire(
      svg,
      { x: src.x + 70, y: src.y },
      { x: hb.x - router.D / 2 - 6, y: hb.y },
      { shape: "curve" },
    );
    const outWires = {};
    Object.entries(targets).forEach(([id, el]) => {
      outWires[id] = wire(
        svg,
        { x: hb.x + router.D / 2 + 6, y: hb.y },
        { x: el.cx - el.D / 2 - 14, y: el.cy },
        { shape: "curve", tension: 0.55 },
      );
    });

    const tallies = Object.fromEntries(Object.keys(targets).map((id) => [id, 0]));
    const tallyText = (id, k) => {
      const t = cfg.targets.find((x) => x.id === id);
      return t.tallyText ? t.tallyText(k) : `${fmt(k)} job${k === 1 ? "" : "s"}`;
    };
    Object.keys(targets).forEach((id) => {
      if (targets[id].tallyEl) targets[id].tallyEl.textContent = tallyText(id, 0);
    });

    const api = {
      el: st,
      source,
      router,
      targets,
      wires: { in: inWire, out: outWires },
      /** Build the diagram on: source, router, wires, then targets. Returns the end time. */
      enter(tl, at) {
        enter(tl, source, at, { from: "scale" });
        draw(tl, inWire, at + 0.2, 0.6);
        enter(tl, router, at + 0.4, { from: "scale" });
        Object.keys(targets).forEach((id, i) => {
          draw(tl, outWires[id], at + 0.8 + i * 0.12, 0.7);
          tl.fromTo(
            targets[id],
            { x: 24, autoAlpha: 0 },
            {
              x: 0,
              autoAlpha: Number(targets[id].style.opacity || 1),
              duration: 0.6,
              ease: EASE.in,
            },
            at + 1.1 + i * 0.12,
          );
        });
        return at + 1.8 + n * 0.12;
      },
      /**
       * Send one job: a token rides in to the router, then out to `to`, and the target's tally
       * counts it. opts: label (shows a pill; leave out for a dot), kind, dur, lit (flash the wire).
       */
      send(tl, at, opts) {
        const { to, label, kind = "test", dur = 1.6 } = opts;
        const tok = label ? h("div", "rr-token", esc(label)) : h("div", "rr-dot");
        tok.style.setProperty("--k", kindColor(kind));
        if (!label && opts.color) tok.style.setProperty("--k", opts.color);
        st.insertBefore(tok, router); // under the router, so jobs pass through it
        const half = dur / 2;
        travel(tl, tok, [inWire, outWires[to]], at, dur);
        const target = targets[to];
        if (opts.lit !== false) {
          const glow = outWires[to].cloneNode();
          glow.setAttribute("class", `rr-wire ${opts.tone === "run" ? "is-run" : "is-lit"}`);
          glow.style.strokeDasharray = "120 1000";
          glow.style.opacity = "0";
          svg.appendChild(glow);
          tl.fromTo(
            glow,
            { strokeDashoffset: 120, opacity: 1 },
            { strokeDashoffset: -1000, duration: half, ease: "power2.out", immediateRender: false },
            at + half,
          );
          tl.set(glow, { opacity: 0 }, at + dur);
        }
        tl.fromTo(
          target.ring,
          { opacity: 0.9, scale: 0.9 },
          { opacity: 0, scale: 1.25, duration: 0.6, ease: "power2.out", immediateRender: false },
          at + dur,
        );
        tallies[to] += 1;
        if (target.tallyEl) setText(tl, target.tallyEl, tallyText(to, tallies[to]), at + dur);
        return at + dur;
      },
      /**
       * Send many jobs between two times. opts: every (seconds between jobs), pick(i, t) → target
       * id, label(i) → text or null for dots, kind(i), seed.
       */
      stream(tl, from, to, opts = {}) {
        const every = opts.every || 0.4;
        const r = rng(opts.seed || 7);
        let i = 0;
        for (let t = from; t < to; t += every * (0.7 + r() * 0.6)) {
          const kinds = ["test", "build", "lint", "e2e"];
          const kind = opts.kind ? opts.kind(i) : kinds[Math.floor(r() * kinds.length)];
          api.send(tl, t, {
            to: opts.pick(i, t),
            label: opts.label ? opts.label(i) : null,
            kind,
            dur: opts.dur || 1.3,
            lit: opts.lit,
          });
          i++;
        }
        return i;
      },
      setState(tl, at, id, state, opts = {}) {
        setState(tl, targets[id], state, at, opts);
        tl.to(outWires[id], { opacity: state === "offline" ? 0.35 : 1, duration: 0.4 }, at);
      },
    };
    return api;
  }

  /**
   * A run list filling with jobs faster than anyone could read, each one billing minutes, with a
   * quota meter above it (the "CI flood").
   *
   *   const f = RR.flood(stage, { x: 960, y: 260, w: 820, h: 700,
   *     meter: { label: "GitHub Actions minutes", total: 3000, used: 1200 },
   *     runner: "github" });
   *   f.run(tl, 0.5, 7, { perSecond: 4, meterTo: 3000 });
   */
  function flood(st, cfg) {
    const box = { x: 960, y: 300, w: 820, h: 640, ...cfg };
    const wrap = put(st, h("div", ""), { x: box.x, y: box.y, w: box.w, h: box.h });
    wrap.style.overflow = "hidden";
    wrap.style.maskImage =
      "linear-gradient(to bottom, transparent 0, #000 80px, #000 calc(100% - 40px), transparent)";
    wrap.style.webkitMaskImage = wrap.style.maskImage;
    const list = h("div", "");
    list.style.position = "absolute";
    list.style.left = "0";
    list.style.right = "0";
    list.style.top = "0";
    wrap.append(list);
    let m = null;
    if (cfg.meter)
      m = put(st, meter({ big: true, ...cfg.meter }), { x: box.x, y: box.y - 110, w: box.w });
    const names = cfg.names || [
      ["ci / test", "test"],
      ["ci / build", "build"],
      ["ci / lint", "lint"],
      ["e2e / chromium", "e2e"],
      ["ci / typecheck", "lint"],
      ["e2e / webkit", "e2e"],
      ["ci / test (shard 2)", "test"],
      ["docker / build", "build"],
      ["ci / test (shard 1)", "test"],
      ["agent / fix-flaky", "other"],
    ];
    return {
      wrap,
      list,
      meter: m,
      /** Stream jobs in between from and to. opts: perSecond, meterTo, rowGap, seed. */
      run(tl, from, to, opts = {}) {
        const per = opts.perSecond || 3;
        const rowH = 64 + (opts.rowGap ?? 12);
        const r = rng(opts.seed || 3);
        const count = Math.ceil((to - from) * per);
        const visible = Math.floor(box.h / rowH);
        // Rows stack downwards; the list slides up so the newest is always at the bottom.
        for (let i = 0; i < count; i++) {
          const [name, kind] = names[Math.floor(r() * names.length)];
          const mins = 1 + Math.floor(r() * 9);
          const el = row(
            {
              name,
              kind,
              status: "queued",
              runner: cfg.runner || "github",
              cost: `${mins} min`,
              costTone: "run",
              where: cfg.where,
            },
            { x: 0, y: i * rowH, w: box.w },
          );
          list.append(el);
          const t = from + i / per;
          tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "none" }, t);
          setStatus(tl, el, "running", t);
          setStatus(tl, el, r() > 0.06 ? "success" : "failure", t + 0.5 + r() * 0.9);
        }
        const startY = box.h - rowH - 20;
        tl.fromTo(
          list,
          { y: startY },
          { y: startY - (count - 1) * rowH, duration: (count - 1) / per, ease: "none" },
          from,
        );
        if (m && opts.meterTo != null)
          fillMeter(tl, m, opts.meterTo, from, to - from, opts.meterEase || "power1.in");
        return { count, visible };
      },
    };
  }

  /**
   * The fallback chain: one job card on the left, the runner order as lanes on the right, and a
   * wire that walks the order until a lane takes the job.
   *
   *   const f = RR.fallback(stage, {
   *     job: { name: "build / ios", runsOn: "macos" },
   *     lanes: [
   *       { provider: "machines", title: "Your own Mac", sub: "while it's online" },
   *       { provider: "github", title: "GitHub macOS", sub: "minutes, until depleted" },
   *       { providers: ["groundbox", "instabox"], title: "On-demand M4", sub: "in your order" },
   *     ],
   *   });
   *   f.enter(tl, 0.3);
   *   f.resolve(tl, 2, [["skip", "offline · lid closed"], ["skip", "depleted"], ["take", "takes the job"]]);
   */
  function fallback(st, cfg) {
    const svg = st.svg;
    const jobBox = { x: 128, y: 330, w: 560, ...cfg.jobBox };
    const laneX = cfg.laneX ?? 860;
    const laneW = cfg.laneW ?? 932;
    const laneH = cfg.laneH ?? 150;
    const gap = cfg.gap ?? 40;
    const top = cfg.top ?? 300;
    const card = put(st, job({ status: "queued", ...cfg.job }, jobBox));
    const lanes = cfg.lanes.map((l, i) =>
      put(
        st,
        lane(
          { chip: ["waiting", "idle"], ...l },
          { x: laneX, y: top + i * (laneH + gap), w: laneW, h: laneH },
        ),
      ),
    );
    const a = { x: jobBox.x + jobBox.w, y: jobBox.y + 90 };
    const mid = laneX - 70;
    const wires = lanes.map((_, i) =>
      wire(svg, a, { x: laneX, y: top + i * (laneH + gap) + laneH / 2 }, { shape: "elbow", mid }),
    );
    wires.forEach((w) => (w.style.opacity = "0"));
    return {
      card,
      lanes,
      wires,
      enter(tl, at) {
        enter(tl, card, at, { from: "left" });
        enter(tl, lanes, at + 0.25, { from: "left", stagger: 0.12 });
        return at + 1.2;
      },
      /**
       * Walk the order. steps: [["skip" | "take", chip text], …] one per lane, in order.
       * Returns the time the job lands.
       */
      resolve(tl, at, steps, opts = {}) {
        const each = opts.each || 0.9;
        setStatus(tl, card, "queued", at);
        let t = at;
        steps.forEach(([verdict, text], i) => {
          const w = wires[i];
          tl.set(w, { opacity: 1 }, t);
          draw(tl, w, t, 0.5);
          if (verdict === "skip") {
            tl.set(w, { attr: { class: "rr-wire is-dashed" } }, t + 0.5);
            setState(
              tl,
              lanes[i],
              i === 1 && opts.depleted !== false && text.includes("deplet")
                ? "depleted"
                : "offline",
              t + 0.5,
              {
                chip: [text, text.includes("deplet") ? "run" : "idle"],
              },
            );
            t += each;
          } else {
            tl.set(w, { attr: { class: "rr-wire is-lit" } }, t + 0.5);
            setState(tl, lanes[i], "active", t + 0.5, { chip: [text, "go"] });
            pop(tl, lanes[i], t + 0.5, 1.02);
            setStatus(tl, card, "running", t + 0.6);
            if (opts.finish !== false) {
              spin(tl, card, t + 0.6, t + 0.6 + (opts.runFor || 1.6));
              setStatus(tl, card, "success", t + 0.6 + (opts.runFor || 1.6));
            }
            t += 0.6;
          }
        });
        return t;
      },
    };
  }

  /**
   * A title card: kicker, big headline (with *highlight*), optional sub and lockup.
   *   const t = RR.title(stage, { kicker, text, sub, size: 120, align: "left" | "center", lockup: true });
   *   t.enter(tl, 0.3); t.exit(tl, 3.6);
   */
  function title(st, d) {
    const center = d.align === "center";
    const block = headline(
      { size: d.size || 120, ...d },
      center
        ? { x: 160, y: d.y ?? 330, w: 1600 }
        : { x: d.x ?? 128, y: d.y ?? 330, w: d.w ?? 1500 },
    );
    if (center) block.style.textAlign = "center";
    put(st, block);
    let lock = null;
    if (d.lockup) {
      lock = put(st, lockup(d.lockup === true ? {} : d.lockup), { x: 128, y: 920 });
      if (center) {
        lock.style.left = "0";
        lock.style.right = "0";
        lock.style.justifyContent = "center";
      }
    }
    return {
      block,
      lockup: lock,
      enter(tl, at) {
        if (block.kicker) enter(tl, block.kicker, at, { from: "up", dist: 14 });
        const end = enter(tl, block.words, at + 0.12, {
          from: "up",
          dist: 36,
          stagger: 0.05,
          blur: true,
        });
        if (block.subEl) enter(tl, block.subEl, end - 0.3, { from: "up", dist: 18 });
        if (lock) enter(tl, lock, end - 0.2, { from: "fade" });
        return end + 0.3;
      },
      exit(tl, at) {
        return exit(tl, [block, lock].filter(Boolean), at, { to: "up" });
      },
    };
  }

  /**
   * The closing card: lockup, one line, and the command to try it.
   *   RR.endCard(stage, { text: "One router for *every CI runner*", cmd: "npx relayrunner connect",
   *                       url: "relayrunner.dev" }).enter(tl, 0.2)
   */
  function endCard(st, d) {
    const wrap = put(st, h("div", ""), { x: 0, y: 0, w: W, h: H });
    wrap.style.cssText +=
      ";display:flex;flex-direction:column;align-items:center;justify-content:center;gap:56px";
    const lock = lockup({ tag: false });
    lock.style.transform = "scale(1.6)";
    const line = h("h1", "rr-headline", rich(d.text || "One router for *every CI runner*"));
    line.style.cssText = "font-size:96px;text-align:center;max-width:1500px";
    const cmd = h(
      "div",
      "rr-mono",
      `<span style="color:var(--rr-go)">$</span> ${esc(d.cmd || "npx relayrunner connect")}`,
    );
    cmd.style.cssText =
      "font-size:40px;padding:22px 40px;border-radius:18px;background:var(--rr-raised);border:1px solid var(--rr-line)";
    const url = h("div", "rr-mono", esc(d.url || "relayrunner.dev"));
    url.style.cssText = "font-size:28px;color:var(--rr-mute)";
    wrap.append(lock, line, cmd, url);
    return {
      wrap,
      enter(tl, at) {
        enter(tl, lock, at, { from: "fade" });
        enter(tl, line, at + 0.2, { from: "up", blur: true });
        enter(tl, cmd, at + 0.5, { from: "up" });
        enter(tl, url, at + 0.7, { from: "fade" });
        return at + 1.4;
      },
    };
  }

  window.RR = {
    W,
    H,
    EASE,
    h,
    esc,
    place,
    put,
    rng,
    fmt,
    provider,
    kindColor,
    stage,
    logo,
    chip,
    status,
    job,
    row,
    lane,
    node,
    hub,
    meter,
    terminal,
    lockup,
    headline,
    stat,
    wire,
    enter,
    exit,
    pop,
    count,
    setText,
    type,
    print,
    draw,
    travel,
    setStatus,
    spin,
    setState,
    fillMeter,
    routing,
    flood,
    fallback,
    title,
    endCard,
  };
})();
