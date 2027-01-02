// Lines and stacked charts share the same evenly spaced hour, day or week axis. Draw the marks as
// paths so a long range adds only coordinates to the SVG.
import { Fragment, type ReactNode, useState } from "react";
import { TIP_CARD, useWidth } from "@/components/chart-parts";
import { sampleAxis } from "@/lib/chart-paths";
import { cn } from "@/lib/utils";

type Scale = ReturnType<typeof sampleAxis> & { y: (value: number) => number };

type Plot = {
  label: string;
  height: number;
  kind: "line" | "bar" | "area";
  length: number;
  tip: (index: number) => ReactNode;
  dots?: (index: number, scale: Scale) => ReactNode;
  select?: (index: number) => void;
};

const TOP = 10;
const FOOT = 30;

export function TimePlot({
  ticks,
  axis,
  indexes,
  date,
  children,
  ...plot
}: Plot & {
  ticks: number[];
  axis: (value: number) => string;
  indexes: number[];
  date: (index: number) => string;
  children: (scale: Scale) => ReactNode;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const { kind, height, length } = plot;
  const left = kind === "line" ? 44 : 40;
  const right = kind === "line" ? width - 12 : width;
  const bottom = height - FOOT;
  const topValue = ticks.at(-1)!;
  const y = (value: number) => bottom - (value / topValue) * (bottom - TOP);
  const scale = { ...sampleAxis(left, right, length, kind === "bar"), y };

  // Keep the last date, then work back leaving room for a short date or hour and the gap.
  let next = Infinity;
  const labels = indexes.toReversed().flatMap((i) => {
    const at = Math.min(scale.x(i), width - 17);
    if (next - at < 44) return [];
    next = at;
    return (
      <text key={i} x={at} y={bottom + 18} textAnchor="middle">
        {date(i)}
      </text>
    );
  });

  return (
    <div ref={ref} data-slot="chart" className="relative w-full" style={{ height }}>
      {right > left && length > 0 && (
        <Surface {...plot} width={width} scale={scale}>
          <g fontSize={10} fill="var(--muted-foreground)">
            {labels.reverse()}
            {ticks.map((tick) => (
              <Fragment key={tick}>
                <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} stroke="var(--border)" />
                <text x={left - 8} y={y(tick)} dominantBaseline="central" textAnchor="end">
                  {axis(tick)}
                </text>
              </Fragment>
            ))}
          </g>
          {children(scale)}
        </Surface>
      )}
    </div>
  );
}

// Keep the cursor's state here so moving it doesn't redraw the axes or series.
function Surface({
  label,
  height,
  kind,
  length,
  tip,
  dots,
  select,
  width,
  scale,
  children,
}: Plot & {
  width: number;
  scale: Scale;
  children: ReactNode;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const active = hover !== null && hover < length ? hover : null;
  const { x, step } = scale;
  const at = active === null ? 0 : x(active);
  const bottom = height - FOOT;
  const index = ({ offsetX, offsetY }: MouseEvent) =>
    offsetY < TOP || offsetY > bottom ? null : scale.indexAt(offsetX);
  // The card can be wider than half a phone's chart. Keep it inside the plot.
  const beside = at > width / 2 ? "-100% - 12px" : "12px";
  return (
    <>
      <svg
        role="application"
        aria-label={label}
        tabIndex={0}
        width="100%"
        height={height}
        className="overflow-visible focus-visible:outline-2 focus-visible:outline-ring"
        style={{ cursor: select && active !== null ? "pointer" : undefined }}
        onPointerMove={(event) => setHover(index(event.nativeEvent))}
        onPointerDown={(event) => setHover(index(event.nativeEvent))}
        onPointerLeave={(event) => event.pointerType !== "touch" && setHover(null)}
        onPointerCancel={() => setHover(null)}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) setHover(0);
        }}
        onBlur={() => setHover(null)}
        onClick={(event) => {
          const i = index(event.nativeEvent);
          if (i !== null) select?.(i);
        }}
        onKeyDown={(event) => {
          switch (event.key) {
            case "ArrowLeft":
              setHover(Math.max(0, (active ?? 0) - 1));
              break;
            case "ArrowRight":
              setHover(Math.min(length - 1, (active ?? -1) + 1));
              break;
            case "Home":
              setHover(0);
              break;
            case "End":
              setHover(length - 1);
              break;
            case "Escape":
              setHover(null);
              break;
            case "Enter":
            case " ":
              if (select && active !== null) select(active);
              else return;
              break;
            default:
              return;
          }
          event.preventDefault();
        }}
      >
        <g pointerEvents="none">
          {children}
          {active !== null &&
            (kind === "bar" ? (
              <rect
                x={at - step / 2}
                width={step}
                y={TOP}
                height={bottom - TOP}
                fill="var(--foreground)"
                fillOpacity={0.05}
              />
            ) : (
              <line
                x1={at}
                x2={at}
                y1={TOP}
                y2={bottom}
                stroke="var(--foreground)"
                strokeOpacity={0.15}
              />
            ))}
          {active !== null && dots?.(active, scale)}
        </g>
      </svg>
      {active !== null && (
        <div
          role="status"
          className={cn(TIP_CARD, "absolute top-0")}
          style={{
            left: at,
            transform: `translateX(clamp(-${at}px, ${beside}, ${width - at}px - 100%))`,
          }}
        >
          {tip(active)}
        </div>
      )}
    </>
  );
}
