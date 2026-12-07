// THROWAWAY design prototype: ?proto=a|b|c|d (verified vs community providers). Sample data.
(() => {
  const q = new URLSearchParams(location.search);
  const p = q.get("proto");
  if (!p) return;
  const VERIFIED = new Set([
    "github",
    "blacksmith",
    "depot",
    "namespace",
    "warpbuild",
    "ubicloud",
    "runs-on",
    "boat",
    "luxor",
  ]);
  const v = (id) => VERIFIED.has(id);
  const css = document.createElement("style");
  css.textContent = `
  .pt-seal{display:inline-block;width:16px;height:16px;vertical-align:-3px;margin-left:6px;flex:none}
  .pt-tag{display:inline-flex;align-items:center;gap:4px;margin-left:8px;padding:1px 7px;border:1px solid var(--line, rgba(255,255,255,.16));border-radius:999px;font-size:11px;font-weight:400;color:var(--mute, #9aa0aa);font-family:inherit;line-height:16px;white-space:nowrap;vertical-align:2px}
  .brand-card .pt-tag{color:inherit;border-color:currentColor;opacity:.7}
  astro-dev-toolbar{display:none!important}
  .pt-head th{padding:10px 16px!important;font-size:12px;font-weight:500;color:var(--mute,#9aa0aa);background:rgba(255,255,255,.03);text-align:left}
  .pt-facts{margin:14px 0 0;padding-top:12px;border-top:1px solid var(--line, rgba(255,255,255,.12));display:grid;grid-template-columns:auto 1fr;gap:4px 14px;font-size:13px;text-align:left}
  .pt-facts dt{color:var(--mute,#9aa0aa)} .pt-facts dd{margin:0}
  .pt-filter{display:inline-flex;gap:4px;margin-right:16px}
  .pt-name,.int-table tbody th span.pt-name{display:flex;flex-direction:row;align-items:center;gap:6px}
  .int-table tbody th span.pt-hc{display:inline-flex;flex-direction:row;position:relative;z-index:2}
  .pt-name .pt-seal{margin-left:0}
  .pt-hc{display:inline-flex;cursor:default}
  .pt-card{position:absolute;z-index:60;width:340px;padding:14px 16px;border:1px solid rgba(255,255,255,.12);border-radius:12px;background:#161a21;box-shadow:0 12px 32px rgba(0,0,0,.45);color:#e6e8ec;font-size:13px;font-weight:400;text-align:left;line-height:1.4}
  .pt-card h4{margin:0 0 10px;font-size:14px;font-weight:600;display:flex;align-items:center;gap:6px}
  .pt-card dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:6px 18px}
  .pt-card dt{color:#9aa0aa} .pt-card dd{margin:0} .pt-card a{color:inherit;text-decoration:underline;text-underline-offset:2px;margin-right:8px}
  .pt-more{display:block;margin:10px 0 0;color:var(--mute,#9aa0aa);font-size:14px;background:none;border:0;cursor:pointer;padding:6px 0}
  `;
  document.head.append(css);
  const seal = () => {
    const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("class", "pt-seal");
    s.setAttribute("aria-label", "Verified");
    s.innerHTML =
      '<path fill="#0ea5e9" d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"/><path d="m9 12 2 2 4-4" fill="none" stroke="#0b0d10" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    return s;
  };
  const tag = (text, withSeal) => {
    const t = document.createElement("span");
    t.className = "pt-tag";
    if (withSeal) {
      const s = seal();
      s.style.margin = "0";
      s.style.width = "13px";
      s.style.height = "13px";
      t.append(s);
    }
    t.append(text);
    return t;
  };
  const mark = (el, id) => {
    if (!el) return;
    if (p === "e" && v(id)) {
      const name = document.createElement("span");
      name.className = "pt-name";
      el.replaceWith(name);
      name.append(el);
      const s = seal();
      name.append(s);
      hover(s, id, el.textContent.trim());
      return;
    }
    if (p === "a" && v(id)) el.after(seal());
    if ((p === "c" || p === "d") && !v(id)) el.after(tag("Community"));
  };
  const _NAMES = {};
  const FACTS = {
    blacksmith: ["Blacksmith Software, Inc.", "Jan 2023"],
    depot: ["Depot Technologies, Inc.", "Jun 2022"],
  };
  const facts = (id, name) => {
    if (v(id)) {
      const [co, since] = FACTS[id] || [`${name}, Inc.`, "Mar 2022"];
      return [
        ["Company", co],
        ["Operating since", since],
        ["SOC 2", "Type 2"],
        ["Zero data retention", "Yes"],
        ["Policies", "<a>Privacy</a><a>Terms</a><a>Data</a>"],
      ];
    }
    return [
      ["Company", `${name} (independent)`],
      ["Operating since", "Aug 2026"],
      ["Policies", "<a>Privacy</a><a>Terms</a><a>Data</a>"],
    ];
  };
  const openId = q.get("open");
  const hover = (trigger, id, name) => {
    const wrap = document.createElement("span");
    wrap.className = "pt-hc";
    wrap.tabIndex = 0;
    trigger.replaceWith(wrap);
    wrap.append(trigger);
    const card = document.createElement("div");
    card.className = "pt-card";
    card.hidden = true;
    const title = v(id) ? "Verified by RelayRunner" : "Community runner cloud";
    card.innerHTML = `<h4>${title}</h4><dl>${facts(id, name)
      .map(([k, val]) => `<dt>${k}</dt><dd>${val}</dd>`)
      .join("")}</dl>`;
    if (v(id)) {
      const s = seal();
      s.style.margin = "0";
      card.querySelector("h4").prepend(s);
    }
    document.body.append(card);
    const show = () => {
      const r = wrap.getBoundingClientRect();
      card.style.left = `${r.left + scrollX - 8}px`;
      card.style.top = `${r.bottom + scrollY + 8}px`;
      card.hidden = false;
    };
    const hide = () => {
      card.hidden = true;
    };
    wrap.addEventListener("mouseenter", show);
    wrap.addEventListener("mouseleave", hide);
    wrap.addEventListener("focus", show);
    wrap.addEventListener("blur", hide);
    if (openId === id) requestAnimationFrame(() => requestAnimationFrame(show));
  };
  const idOf = (a) => a?.getAttribute("href")?.split("/").filter(Boolean).pop();

  // Featured cards
  for (const li of document.querySelectorAll("[data-card]")) {
    const id = li.dataset.card;
    if (p !== "e") mark(li.querySelector(".brand-card-head b"), id);
    if (p === "b" && v(id)) li.querySelector(".brand-card-head b")?.after(seal());
  }
  // Table
  const tbody = document.querySelector("[data-runner-table]")?.tBodies[0];
  if (tbody) {
    const rows = [...tbody.rows];
    for (const tr of rows) {
      const id = idOf(tr.querySelector("th a"));
      tr.dataset.ptId = id;
      mark(tr.querySelector("th b"), id);
    }
    if (p === "b") {
      const head = (label, sealed) => {
        const tr = document.createElement("tr");
        tr.className = "pt-head";
        const th = document.createElement("th");
        th.colSpan = 6;
        if (sealed) {
          const s = seal();
          s.style.margin = "0 6px 0 0";
          th.append(s);
        }
        th.append(label);
        tr.append(th);
        return tr;
      };
      const order = () => {
        const all = [...tbody.querySelectorAll("tr:not(.pt-head)")];
        tbody.querySelectorAll(".pt-head").forEach((h) => h.remove());
        const ver = all.filter((r) => v(r.dataset.ptId)),
          com = all.filter((r) => !v(r.dataset.ptId));
        tbody.append(head("Verified", true), ...ver, head("Community"), ...com);
      };
      order();
      new MutationObserver(() => {
        if (!tbody.firstElementChild?.classList.contains("pt-head")) order();
      }).observe(tbody, { childList: true });
    }
    if (p === "d") {
      const showAll = q.get("show") === "all";
      const community = rows.filter((r) => !v(r.dataset.ptId));
      const apply = (all) => community.forEach((r) => (r.style.display = all ? "" : "none"));
      apply(showAll);
      const controls = document.querySelector("[data-runner-table-controls]");
      const seg = document.createElement("div");
      seg.className = "int-seg pt-filter";
      seg.setAttribute("role", "group");
      seg.innerHTML = `<button type="button" aria-pressed="${!showAll}">Verified</button><button type="button" aria-pressed="${showAll}">All</button>`;
      controls?.prepend(seg);
      if (!showAll) {
        const more = document.createElement("button");
        more.className = "pt-more";
        more.textContent = `Show ${community.length} community runner clouds`;
        document.querySelector(".int-table")?.after(more);
      }
      for (const li of document.querySelectorAll("[data-card]"))
        if (!v(li.dataset.card) && !showAll) li.style.display = "none";
    }
  }
  // Provider page
  const eyebrow = document.querySelector(".pp-hero .int-eyebrow");
  if (eyebrow) {
    const id = location.pathname.split("/").filter(Boolean).pop();
    if (p === "a" && v(id)) eyebrow.append(tag("Verified", true));
    if (p === "e") {
      const t = v(id) ? tag("Verified", true) : tag("Community");
      eyebrow.append(t);
      hover(t, id, eyebrow.textContent.trim().split(/\s+/)[0]);
    }
    if (p === "b" || p === "d") eyebrow.append(v(id) ? tag("Verified", true) : tag("Community"));
    if (p === "c" && !v(id)) eyebrow.append(tag("Community"));
    const card = document.querySelector(".pp-card");
    if (card && (p === "c" || p === "a" || p === "b")) {
      const name = eyebrow.textContent.trim().split(/\s+/)[0];
      const facts = v(id)
        ? [
            ["Company", `${name}, Inc.`],
            ["SOC 2", "Type 2"],
            ["Zero data retention", "Yes"],
          ]
        : [
            ["Run by", `${name} (independent)`],
            ["Listed", "Dec 2026"],
          ];
      if (p === "c" || (p !== "c" && v(id) && p === "a")) {
        const dl = document.createElement("dl");
        dl.className = "pt-facts";
        for (const [k, val] of facts)
          dl.insertAdjacentHTML("beforeend", `<dt>${k}</dt><dd>${val}</dd>`);
        card.append(dl);
      }
    }
  }
})();
