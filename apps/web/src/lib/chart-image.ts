import { domToCanvas } from "modern-screenshot";
import { SHARE_HIDDEN } from "@/lib/chart-share";

const SCALE = 2;
const MARGIN = 20;
const FOOTER = 36;
const LOGO = 16;
const WATERMARK = "relayrunner.dev";

// The styles the image needs. Copying every computed style of every node takes seconds on a chart
// with hundreds of runs (thousands of SVG nodes); this list keeps it well under one.
const STYLES = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "z-index",
  "box-sizing",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "align-items",
  "align-self",
  "align-content",
  "justify-content",
  "justify-items",
  "justify-self",
  "gap",
  "row-gap",
  "column-gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
  "grid-auto-flow",
  "order",
  "overflow-x",
  "overflow-y",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "background-color",
  "background-image",
  "box-shadow",
  "opacity",
  "visibility",
  "transform",
  "transform-origin",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant-numeric",
  "font-feature-settings",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration-line",
  "text-transform",
  "text-overflow",
  "white-space",
  "vertical-align",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-linecap",
  "stroke-linejoin",
  "text-anchor",
  "dominant-baseline",
  "shape-rendering",
  "mix-blend-mode",
  "clip-path",
  "mask-image",
];

let logo: Promise<HTMLImageElement> | undefined;

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

/**
 * Draws a chart card as a PNG: the card as it shows, less its controls, on the page background
 * with a small relayrunner.dev mark under it. Follows the dashboard's light or dark theme.
 */
export async function chartImage(card: HTMLElement): Promise<Blob> {
  const page = getComputedStyle(document.body);
  const [shot, mark] = await Promise.all([
    domToCanvas(card, {
      scale: SCALE,
      includeStyleProperties: STYLES,
      filter: (node) => !(node instanceof Element && node.matches(SHARE_HIDDEN)),
    }),
    (logo ??= loadImage("/runner-head.svg")),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = shot.width + MARGIN * 2 * SCALE;
  canvas.height = shot.height + (MARGIN + FOOTER) * SCALE;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = page.backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(shot, MARGIN * SCALE, MARGIN * SCALE);

  // The mark sits right-aligned in the strip under the card.
  ctx.scale(SCALE, SCALE);
  const width = canvas.width / SCALE;
  const middle = canvas.height / SCALE - FOOTER / 2;
  ctx.font = `500 12px ${page.fontFamily}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = getComputedStyle(card).getPropertyValue("--muted-foreground") || page.color;
  const right = width - MARGIN;
  ctx.fillText(WATERMARK, right, middle);
  const text = ctx.measureText(WATERMARK).width;
  ctx.drawImage(mark, right - text - 6 - LOGO, middle - LOGO / 2, LOGO, LOGO);

  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("No image"))), "image/png"),
  );
}
