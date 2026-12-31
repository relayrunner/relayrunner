const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const announcer = document.querySelector<HTMLElement>("[data-announce]");

function announce(message: string) {
  if (announcer) announcer.textContent = message;
}

/* ---------- Copy buttons ---------- */

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/** Flashes a "Copied" label on `target` after copying `text`, then restores it. */
function onCopy(button: HTMLButtonElement, text: string, target: HTMLElement, copied: string) {
  const idle = target.textContent ?? "";
  let timer = 0;
  button.addEventListener("click", async () => {
    const ok = await copyText(text);
    target.textContent = ok ? copied : "Copy failed";
    button.classList.toggle("copied", ok);
    announce(ok ? "Copied to clipboard" : "Copy failed. Select the text instead.");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      target.textContent = idle;
      button.classList.remove("copied");
    }, 2400);
  });
}

function setupCopy() {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
    const label = button.querySelector<HTMLElement>("[data-copy-label]");
    if (label) onCopy(button, button.dataset.copy ?? "", label, "Copied");
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-inline]")) {
    const code = button.querySelector("code");
    if (code) {
      onCopy(button, button.dataset.copyInline ?? "", code, button.dataset.copiedLabel ?? "Copied");
    }
  }
}

/* ---------- Header ---------- */

function setupHeader() {
  const header = document.querySelector<HTMLElement>("[data-header]");
  if (!header) return;
  const update = () => header.classList.toggle("scrolled", window.scrollY > 8);
  update();
  window.addEventListener("scroll", update, { passive: true });

  // The mobile menu's links mostly scroll within the page, which leaves a popover open.
  const menu = header.querySelector<HTMLElement>("[data-site-menu]");
  menu?.addEventListener("click", (event) => {
    if ((event.target as Element).closest("a")) menu.hidePopover();
  });
}

/* ---------- Runner order demo ---------- */

function setupOrder() {
  const list = document.querySelector<HTMLOListElement>("[data-lanes]");
  if (!list) return;

  const trigger = document.querySelector<HTMLButtonElement>(".add-provider")!;
  const reset = document.querySelector<HTMLButtonElement>("[data-reset-order]")!;
  const picker = document.getElementById("provider-picker")!;
  const search = picker.querySelector("input")!;
  const results = picker.querySelector<HTMLElement>(".provider-options")!;
  const options = [...results.querySelectorAll("button")];
  const available = options.filter((option) => !option.disabled);
  const dialog = document.querySelector<HTMLDialogElement>(".spend-dialog")!;
  const amount = dialog.querySelector("input")!;
  const clear = dialog.querySelector<HTMLButtonElement>("[data-clear-limit]")!;

  const rowsInOrder = () => [...list.querySelectorAll<HTMLLIElement>("[data-runner]")];
  const updateReset = (rows = rowsInOrder()) => {
    reset.hidden =
      rows.length === initial.children.length &&
      rows.every((row, index) => {
        const original = initial.children[index] as HTMLLIElement;
        const slider = row.querySelector("input");
        const start = original.querySelector("input");
        return (
          row.dataset.runner === original.dataset.runner &&
          row.dataset.spent === original.dataset.spent &&
          slider?.value === start?.value &&
          slider?.max === start?.max
        );
      });
  };

  const updateOrder = () => {
    const rows = rowsInOrder();
    updateReset(rows);
    // Self-hosted always has capacity in this example.
    const next = rows.find((row) => !row.hasAttribute("data-full"))!;
    rows.forEach((item, index) => {
      item.toggleAttribute("data-next", item === next);
      item.querySelector<HTMLElement>(".lane-state")!.textContent =
        item === next ? "Next job" : item.hasAttribute("data-full") ? "At limit" : "";
      item.querySelector<HTMLButtonElement>('[data-move="up"]')!.disabled = index === 0;
      item.querySelector<HTMLButtonElement>('[data-move="down"]')!.disabled =
        index === rows.length - 1;
    });
    return { rows, next };
  };

  const dollars = (value: number) => "$" + value.toLocaleString("en-US");

  function updateUsage(row: HTMLLIElement, used: number) {
    const slider = row.querySelector("input")!;
    const limit = Number(slider.max);
    const value = row.querySelector<HTMLElement>("[data-used]")!;
    const edit = row.querySelector<HTMLButtonElement>("[data-limit]");
    if (edit) {
      // Keep actual spend even when a new cap is lower than the amount already spent.
      row.dataset.spent = String(used);
      slider.hidden = !limit;
      slider.value = String(used);
      value.hidden = !!limit;
      value.textContent = dollars(used) + " spent";
      const usage = dollars(used) + " / " + dollars(limit);
      edit.textContent = limit ? usage : "Set spend limit";
      edit.setAttribute(
        "aria-label",
        limit
          ? `Edit spend limit for ${row.dataset.runner}, ${usage}`
          : `Set spend limit for ${row.dataset.runner}`,
      );
      slider.setAttribute("aria-valuetext", `${dollars(used)} spent this month`);
    } else {
      value.textContent = used.toLocaleString("en-US");
      slider.setAttribute("aria-valuetext", `${used} of ${limit} included minutes used`);
    }
    slider.style.setProperty("--used", limit ? `${Math.min(100, (used / limit) * 100)}%` : "0%");
    row.toggleAttribute("data-full", limit > 0 && used >= limit);
  }

  for (const slider of list.querySelectorAll("input")) {
    updateUsage(slider.closest("li")!, slider.valueAsNumber);
  }
  const initial = list.cloneNode(true) as HTMLOListElement;
  list.addEventListener("input", (event) => {
    const slider = event.target as HTMLInputElement;
    const row = slider.closest("li")!;
    const wasFull = row.hasAttribute("data-full");
    updateUsage(row, slider.valueAsNumber);
    const full = row.hasAttribute("data-full");
    if (full === wasFull) return updateReset();
    const { next } = updateOrder();
    announce(
      `${row.dataset.runner} ${full ? "reached its limit" : "is available again"}. Next job goes to ${next.dataset.runner}.`,
    );
  });

  let editing: HTMLLIElement | undefined;
  function saveLimit(limit: string) {
    if (!editing) return;
    editing.querySelector("input")!.max = limit;
    updateUsage(editing, Number(editing.dataset.spent));
    const { next } = updateOrder();
    dialog.close();
    announce(
      `${editing.dataset.runner} spend limit ${limit ? "set to $" + limit : "removed"}. Next job goes to ${next.dataset.runner}.`,
    );
  }
  dialog.querySelector("form")!.addEventListener("submit", (event) => {
    event.preventDefault();
    saveLimit(String(amount.valueAsNumber));
  });
  clear.addEventListener("click", () => saveLimit(""));
  dialog.querySelector("[data-cancel]")!.addEventListener("click", () => dialog.close());

  list.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button");
    const row = button?.closest("li");
    if (!button || !row) return;
    if (button.hasAttribute("data-limit")) {
      editing = row;
      const limit = row.querySelector("input")!.max;
      amount.value = limit || amount.defaultValue;
      clear.hidden = !limit;
      dialog.querySelector("[data-spend-summary]")!.textContent =
        `This demo shows ${dollars(Number(row.dataset.spent))} spent on ${row.dataset.runner} this month.`;
      dialog.showModal();
      amount.select();
      return;
    }

    if (button.dataset.move === "up") row.previousElementSibling?.before(row);
    else row.nextElementSibling?.after(row);
    const { rows, next } = updateOrder();
    // Keep keyboard focus on the same runner when it reaches either end.
    (button.disabled
      ? row.querySelector<HTMLButtonElement>("[data-move]:enabled")
      : button
    )?.focus();
    announce(
      `${row.dataset.runner} moved to position ${rows.indexOf(row) + 1}. Next job goes to ${next.dataset.runner}.`,
    );
  });

  function filterProviders() {
    const query = search.value.trim().toLowerCase();
    for (const option of options) {
      option.hidden =
        !option.dataset.name!.toLowerCase().includes(query) && !option.value.includes(query);
    }
    results.querySelector("p")!.hidden = options.some((option) => !option.hidden);
    results.scrollTop = 0;
  }

  search.addEventListener("input", filterProviders);
  picker.addEventListener("beforetoggle", (event) => {
    if (event.newState !== "open") return;
    search.value = "";
    filterProviders();
    // Keep the on-screen keyboard closed until someone taps the search field.
    search.autofocus = !window.matchMedia("(pointer: coarse)").matches;
  });
  picker.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const submit = event.key === "Enter" && event.target === search;
    if (!submit && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const choices = available.filter((option) => !option.hidden && !option.disabled);
    if (submit) {
      choices[0]?.click();
      return;
    }
    const index = choices.findIndex((option) => option === event.target);
    if (event.key === "ArrowDown") choices[index + 1]?.focus();
    else if (index === 0) search.focus();
    else choices.at(index < 0 ? -1 : index - 1)?.focus();
  });

  results.addEventListener("click", (event) => {
    const option = (event.target as Element).closest("button");
    if (!option || option.disabled) return;
    const name = option.dataset.name!;
    picker.hidePopover();
    // Start with the original Depot row, independent of any changes in the demo.
    const row = initial
      .querySelector("[data-spend]")!
      .closest("li")!
      .cloneNode(true) as HTMLLIElement;
    row.dataset.runner = name;
    row.querySelector("b")!.textContent = name;
    row.querySelector("img")!.src = `/providers/${option.value}.svg`;
    for (const button of row.querySelectorAll<HTMLButtonElement>("[data-move]")) {
      button.setAttribute("aria-label", `Move ${name} ${button.dataset.move}`);
    }
    if (option.hasAttribute("data-spendable")) {
      row.querySelector("input")!.setAttribute("aria-label", `${name} monthly spend`);
      updateUsage(row, 0);
    } else {
      row.querySelector("[data-spend]")!.remove();
    }
    list.append(row);
    option.disabled = true;
    trigger.disabled = available.every((item) => item.disabled);
    const { rows, next } = updateOrder();
    row.querySelector<HTMLButtonElement>("button:enabled")!.focus();
    announce(`${name} added at position ${rows.length}. Next job goes to ${next.dataset.runner}.`);
  });

  reset.addEventListener("click", () => {
    list.replaceChildren(...(initial.cloneNode(true) as HTMLOListElement).children);
    for (const option of available) option.disabled = false;
    trigger.disabled = false;
    reset.hidden = true;
    trigger.focus();
    announce("Runner order and usage reset. Next job goes to Self-hosted.");
  });
}

/* ---------- Minutes meter ---------- */

function setupMeter() {
  const fill = document.querySelector<HTMLElement>("[data-meter]");
  if (!fill || reducedMotion.matches || !("IntersectionObserver" in window)) return;
  fill.classList.add("armed");
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      fill.classList.add("filled");
    },
    { threshold: 0.6 },
  );
  observer.observe(fill);
}

/* ---------- Provider highlights ---------- */

interface HighlightFace {
  id: string;
  tag: string;
  proof: string;
  name: string;
  href: string;
  logo: string;
  color?: string;
}

const SWAP_EVERY_MS = 4000;

/** Whether two brand colors ("#rrggbb") look alike; two without one are both black. */
function alike(a?: string, b?: string) {
  if (!a || !b) return !a && !b;
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const [x, y] = [rgb(a), rgb(b)];
  return Math.hypot(...x.map((v, i) => v - y[i])) < 50;
}

/**
 * Swaps one highlight card at a time for the next face in the pool, in slot order, while the grid
 * is on screen. Skips a face whose provider, tag or look-alike color is already showing. Pauses on
 * hover or focus.
 */
function setupHighlights() {
  const slots = [...document.querySelectorAll<HTMLLIElement>("[data-highlight]")];
  const data = document.querySelector("[data-highlight-faces]")?.textContent;
  if (!slots.length || !data || reducedMotion.matches || !("IntersectionObserver" in window)) {
    return;
  }
  const faces: HighlightFace[] = JSON.parse(data);
  const showing = faces.slice(0, slots.length);
  const grid = slots[0].closest("ul")!;
  let next = slots.length;
  let slot = 0;
  let visible = false;
  let held = false;
  let timer = 0;

  const pick = (at: number) => {
    const others = showing.filter((_, i) => i !== at);
    for (let tries = 0; tries < faces.length; tries++) {
      const face = faces[next];
      next = (next + 1) % faces.length;
      const clash = others.some(
        (each) => each.id === face.id || each.tag === face.tag || alike(each.color, face.color),
      );
      if (!clash) return face;
    }
  };

  // Each swap flips the card over on its horizontal axis: the old face turns away, the new one
  // turns in.
  const swap = async () => {
    const at = slot;
    slot = (at + 1) % slots.length;
    const face = pick(at);
    if (!face) return;
    const link = slots[at].querySelector("a")!;
    showing[at] = face;
    await link.animate([{}, { transform: "perspective(700px) rotateX(90deg)" }], {
      duration: 200,
      easing: "cubic-bezier(.5,0,.75,0)",
      fill: "forwards",
    }).finished;
    link.href = face.href;
    if (face.color) link.style.setProperty("--brand", face.color);
    else link.style.removeProperty("--brand");
    link.toggleAttribute("data-dark", !face.color);
    link.querySelector<HTMLImageElement>("[data-logo]")!.src = face.logo;
    link.querySelector("[data-name]")!.textContent = face.name;
    link.querySelector("[data-tag]")!.textContent = face.tag;
    link.querySelector("[data-proof]")!.textContent = face.proof;
    link.getAnimations().forEach((animation) => animation.cancel());
    link.animate([{ transform: "perspective(700px) rotateX(-90deg)" }, {}], {
      duration: 320,
      easing: "cubic-bezier(.2,.8,.3,1)",
    });
  };

  const sync = () => {
    const run = visible && !held && !document.hidden;
    if (run && !timer) timer = window.setInterval(swap, SWAP_EVERY_MS);
    if (!run && timer) {
      window.clearInterval(timer);
      timer = 0;
    }
  };

  new IntersectionObserver(
    (entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      sync();
    },
    { threshold: 0.15 },
  ).observe(grid);
  const hold = (on: boolean) => () => {
    held = on;
    sync();
  };
  grid.addEventListener("pointerenter", hold(true));
  grid.addEventListener("pointerleave", hold(false));
  grid.addEventListener("focusin", hold(true));
  grid.addEventListener("focusout", hold(false));
  document.addEventListener("visibilitychange", sync);
}

setupCopy();
setupHeader();
setupOrder();
setupMeter();
setupHighlights();
