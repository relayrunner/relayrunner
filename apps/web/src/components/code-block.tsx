import type { SupportedLanguages } from "@pierre/diffs";
import { lazy, Suspense } from "react";

import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

// Highlighting pulls in Shiki, so load it only on pages that show code.
const File = lazy(() => import("@pierre/diffs/react").then((m) => ({ default: m.File })));

// Use the dashboard's code-well background instead of the theme's, and give the code room
// from the frame's edges.
const BASE_CSS =
  ":host{--diffs-light-bg:var(--rr-bg-deep);--diffs-dark-bg:var(--rr-bg-deep)}" +
  "[data-code]{padding:10px 12px}";

/** How far a wrapped line hangs, in ch: 4 past its own indent, so nested code (like YAML) still reads. */
const hangOf = (line: string) => line.length - line.trimStart().length + 4;

/** The hang as rules inside the component's shadow root, one per line. */
function hangingIndent(code: string) {
  return code
    .split("\n")
    .map((line, index) => {
      const hang = hangOf(line);
      return `[data-line="${index + 1}"]{padding-left:${hang}ch;text-indent:-${hang}ch}`;
    })
    .join("");
}

/** The code without colors, laid out the way the highlighter lays it out, so it takes the same room. */
function PlainCode({ code, wrap, hidden }: { code: string; wrap: boolean; hidden?: boolean }) {
  return (
    <pre
      aria-hidden={hidden}
      className={cn(
        "col-start-1 row-start-1 min-w-0 px-3 py-2.5 leading-(--diffs-line-height) text-[var(--rr-ink-2)]",
        wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "overflow-x-auto",
        hidden && "invisible overflow-hidden",
      )}
    >
      {code.split("\n").map((line, index) => (
        <div
          key={index}
          style={wrap ? { paddingLeft: `${hangOf(line)}ch`, textIndent: `-${hangOf(line)}ch` } : {}}
        >
          {line || "\n"}
        </div>
      ))}
    </pre>
  );
}

/** Highlighted, read-only code that follows the dashboard's light or dark theme. */
export function CodeBlock({
  code,
  lang,
  wrap = false,
  fontSize = 13,
  className,
}: {
  code: string;
  lang: SupportedLanguages;
  /** Wrap long lines instead of scrolling sideways. */
  wrap?: boolean;
  fontSize?: number;
  className?: string;
}) {
  const theme = useTheme();
  // Match the dashboard's mono font and sizes.
  const style = {
    "--diffs-font-family": "var(--font-mono)",
    "--diffs-font-size": `${fontSize}px`,
    "--diffs-line-height": `${Math.round(fontSize * 1.6)}px`,
    fontSize,
  } as React.CSSProperties;
  return (
    <div
      className={cn(
        "grid overflow-hidden rounded-md border border-border/60 bg-[var(--rr-bg-deep)] font-mono leading-relaxed",
        className,
      )}
      style={style}
    >
      <Suspense fallback={<PlainCode code={code} wrap={wrap} />}>
        {/* Holds the height while the highlighter, which starts empty, works. */}
        <PlainCode code={code} wrap={wrap} hidden />
        <div className="col-start-1 row-start-1 min-w-0">
          <File
            file={{ name: `snippet.${lang}`, contents: code, lang }}
            options={{
              themeType: theme,
              disableFileHeader: true,
              disableLineNumbers: true,
              overflow: wrap ? "wrap" : "scroll",
              unsafeCSS: BASE_CSS + (wrap ? hangingIndent(code) : ""),
            }}
          />
        </div>
      </Suspense>
    </div>
  );
}
