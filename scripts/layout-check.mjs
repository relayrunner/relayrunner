// Finds text that runs over other text or out of its button on dashboard pages, from phone to
// desktop, and takes a screenshot at each width. Run it while the dashboard's dev server is up:
//
//   node scripts/layout-check.mjs /router "/router?router=macos" [--click "Use in a workflow"]
//     [--out /tmp/layout] [--origin http://localhost:5179]
//
// --click presses a button by name before looking, and repeats for a button that shows another.
// The sample's repo names are short, so it swaps them for a long one first.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

/** A phone, a tablet and a small laptop, where a row most often runs out of room, then a desktop. */
const WIDTHS = [390, 768, 1024, 1440];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    click: { type: "string", multiple: true, default: [] },
    out: { type: "string", default: "/tmp/layout" },
    origin: { type: "string", default: "http://localhost:5179" },
  },
});
if (!positionals.length) throw new Error("Name at least one page, such as /router.");

/** Runs in the page. */
function lengthenRepos() {
  const LONG = "customer-dashboard-integration-tests";
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode;
    if (text.parentElement.closest("pre, script, style, svg, nav")) continue;
    if (["app", "api", "ios", "infra"].includes(text.data)) text.data = LONG;
    else text.data = text.data.replace(/^acme\/[a-z]+$/, `acme/${LONG}`);
  }
}

/** What's wrong with the page's text as it stands. Runs in the page. */
function textProblems() {
  // Menus, dialogs and sticky headers are meant to cover what's under them, so text is compared
  // only with the text in the same one.
  const isLayer = (el) => ["fixed", "sticky", "absolute"].includes(getComputedStyle(el).position);
  const layerOf = (el) => {
    while (el && !isLayer(el)) el = el.parentElement;
    return el;
  };
  /** The parts of a text's lines that its scrolling or clipping parents leave visible. */
  const visible = (text) => {
    const range = document.createRange();
    range.selectNodeContents(text);
    const boxes = [...range.getClientRects()].map(({ left, right, top, bottom }) => ({
      left,
      right,
      top,
      bottom,
    }));
    const layer = layerOf(text.parentElement);
    let inLayer = true;
    for (let el = text.parentElement; el; el = el.parentElement) {
      const { visibility, opacity, overflowX, display } = getComputedStyle(el);
      if (visibility === "hidden" || opacity === "0") return [];
      const clips = inLayer && overflowX !== "visible" && display !== "inline";
      if (el === layer) inLayer = false;
      if (!clips) continue;
      const edge = el.getBoundingClientRect();
      for (const box of boxes) {
        box.left = Math.max(box.left, edge.left);
        box.right = Math.min(box.right, edge.right);
        box.top = Math.max(box.top, edge.top);
        box.bottom = Math.min(box.bottom, edge.bottom);
      }
    }
    return boxes.filter((box) => box.right - box.left > 2 && box.bottom - box.top > 2);
  };
  const name = (text) => `"${text.data.trim().slice(0, 40)}"`;
  const problems = new Set();
  const boxes = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const text = walker.currentNode;
    if (!text.data.trim() || text.parentElement.closest("pre, script, style, svg")) continue;
    const button = text.parentElement.closest("button")?.getBoundingClientRect();
    for (const box of visible(text)) {
      if (button && (box.right > button.right + 1 || box.left < button.left - 1))
        problems.add(`${name(text)} runs out of its button`);
      boxes.push({ ...box, text, layer: layerOf(text.parentElement) });
    }
  }
  boxes.sort((a, b) => a.top - b.top);
  for (const [i, a] of boxes.entries())
    for (const b of boxes.slice(i + 1)) {
      if (b.top >= a.bottom) break;
      const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const down = Math.min(a.bottom, b.bottom) - b.top;
      // Lines set close together share a few pixels of height without touching.
      if (a.text !== b.text && a.layer === b.layer && across > 2 && down > (b.bottom - b.top) / 2)
        problems.add(`${name(a.text)} runs over ${name(b.text)}`);
    }
  const { scrollWidth, clientWidth } = document.documentElement;
  if (scrollWidth > clientWidth)
    problems.add(`the page is ${scrollWidth - clientWidth}px too wide`);
  return [...problems];
}

mkdirSync(values.out, { recursive: true });
const browser = await chromium.launch();
const look = async (path, width) => {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const answer = await page.goto(values.origin + path);
  if (!answer.ok()) throw new Error(`${values.origin}${path} answered ${answer.status()}.`);
  await page.locator("main").waitFor();
  await page.waitForLoadState("networkidle");
  for (const button of values.click)
    await page.getByRole("button", { name: button }).first().click();
  await page.evaluate(lengthenRepos);
  await page.waitForTimeout(300);
  const problems = await page.evaluate(textProblems);
  const file = join(
    values.out,
    `${path.replace(/\W+/g, "-").replace(/^-/, "") || "home"}-${width}.png`,
  );
  await page.screenshot({ path: file, fullPage: true });
  await page.close();
  return { file, problems: problems.map((problem) => `${path} at ${width}px: ${problem}`) };
};
try {
  const looks = [];
  for (const path of positionals)
    looks.push(...(await Promise.all(WIDTHS.map((width) => look(path, width)))));
  console.log(looks.map(({ file }) => file).join("\n"));
  const problems = looks.flatMap((each) => each.problems);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
