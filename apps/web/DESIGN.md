# Dashboard design

Read this before you design or build anything in `apps/web`. It holds the rules the dashboard already follows and the parts to build screens from, so a new feature starts from decided answers instead of a fresh round of mockups.

The colours and fonts come from the site's design system in [apps/site/DESIGN.md](../site/DESIGN.md) ("The Live Route"). This file covers the dashboard: how pages are laid out, which parts to reuse, and the taste rules that came out of design reviews.

## Principles

1. **Calm by default.** A page shows its data and the few controls that change it. Controls inside tables are quiet until hovered.
2. **No explainer text.** If a screen needs a paragraph to make sense, fix the layout. Titles, legends, labels and short data notes carry the meaning.
3. **Numbers first.** Lead with the figure people came for, and give it a true chart form or a plain number. Never decorate a number.
4. **Start small.** A list that can grow to hundreds shows the most recent few and lets people ask for the rest.
5. **Mockups look like the real app.** Explore designs inside the running app with sample data, not in hand-drawn boards that look different.

## Tokens

Tokens live in [src/styles.css](src/styles.css). Use the Tailwind names, never raw hex or palette colours (`bg-emerald-500`).

| Role      | Class                                      | Meaning                                                          |
| --------- | ------------------------------------------ | ---------------------------------------------------------------- |
| Ground    | `bg-background`                            | Page background                                                  |
| Surface   | `bg-card`, `bg-raised-2`                   | Cards, then a step above or inside a card                        |
| Well      | `bg-well`                                  | Recessed areas such as code and inset panels                     |
| Line      | `border` (`--border`)                      | Every 1px rule and edge                                          |
| Text      | `text-foreground`, `text-muted-foreground` | Body text, then secondary text                                   |
| Go        | `text-go`, `bg-go`                         | Running, healthy, under a limit, links                           |
| Run       | `text-run`, `bg-run`                       | Busy, near a limit, needs a look                                 |
| Del       | `text-destructive`, `bg-destructive`       | Failed, over a limit, destructive actions                        |
| Job types | `--job-*`                                  | Job type series in charts, in the order `lib/job-types.ts` gives |

Colour carries state, not decoration. Green on a change means "better" only where the page has a reason to judge; otherwise changes are neutral (see the taste log).

### Type

Text is Hanken Grotesk; JetBrains Mono is for code, commands, labels on runners and machine names, and numbers in tables. Never set sentences or interface labels in mono, and never in uppercase with tracking.

| Use                     | Class                                                     |
| ----------------------- | --------------------------------------------------------- |
| Page title              | `PageHeader` (21px bold)                                  |
| Section heading         | `text-base font-semibold`                                 |
| Body                    | `text-sm`                                                 |
| Secondary, table detail | `text-xs text-muted-foreground`                           |
| Dense table cells       | `text-[13px]` (the only off-scale size; don't add others) |

Numbers that sit in columns or update in place get `tabular-nums`.

### Shape

Radius is 10px (`rounded-lg`) for cards and panels, `rounded-md` for controls, `rounded-full` for bars and dots. Separate things with 1px lines and tonal steps before reaching for a shadow. Dashed lines mean an idle route or a baseline (such as a GitHub median); never use them for dividers.

## Page anatomy

- **Header.** Every page starts with `PageHeader` (title plus one optional action). No subtitle paragraph unless the page has no other way to say what it's for.
- **Sections.** Each section gets one heading and its content. No description under the heading. Actions for a section sit at the right end of its heading row.
- **Main column and rail.** A page with a summary beside its main content uses a right rail. The rail's top lines up with the main column's top, and it holds small, light cards (one-line rows, no progress bars per row).
- **Tabs.** Use page tabs only when the views answer different questions. Don't split one table across tabs.
- **Phones.** Every page works at 390px. Tables keep their first column readable; wide tables scroll inside their own wrapper.

## Parts to build with

Reach for these before writing new markup. When a page needs something this list doesn't have, add it here and in the gallery rather than building it inline.

### From `components/ui` (shadcn, new-york)

`Button` (use `size="xs"` and `variant="ghost"` inside tables), `Card`, `DataTable`, `Dialog`, `Sheet`, `Popover`, `DropdownMenu`, `Select`, `Tooltip`, `HoverCard`, `Badge`, `Input`, `Field`, `Separator`, `chart`.

- Use `Button`, not a raw `<button>`.
- Use `Card` for containers, not a hand-rolled `rounded-lg border bg-card` div.
- Use `DataTable` for tables, not `ui/table` or a raw `<table>`, unless the table is a fixed layout of a few rows.
- Hover detail: `Tooltip` for a short line, `HoverCard` for rich content. Don't add `title=` attributes or `InfoTip` explainers.

### From `components` (RelayRunner patterns)

| Part                                                   | Use it for                                                                       |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| `PageHeader`                                           | Every page title                                                                 |
| `StatTile`                                             | A labelled figure at the top of a page                                           |
| `ChartCard`, `chart-parts`, `StackedBars`, `LineChart` | Charts, with one hover card style                                                |
| `SlotSquares` (`runner-card.tsx`)                      | A machine's job slots: one square per slot, amber busy, green free, grey offline |
| `ProviderMark`, runner marks                           | A provider or runner's logo beside its name                                      |
| `ShareBar`                                             | Parts of a whole as a thin segmented strip                                       |
| `Change` (`change.tsx`)                                | A change against an earlier period                                               |
| `RangePicker`                                          | The time range for a page's data                                                 |
| `RepoSelect`                                           | Picking a repository                                                             |

### Planned primitives

These replace patterns that are built several ways today. Until they land, follow the rule in each entry when you touch one of the existing copies.

| Primitive        | Rule                                                                                                                                                                                                                                                         | Replaces                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `Meter`          | A bar only when something bounds it (a quota, a cap, included minutes). Unbounded amounts are text ("$12.40 spent"). One height (`h-1.5`), one track (`bg-raised-2`), amber from 80%, red over. A cap is a tick; usage past free minutes is a second segment | `QuotaMeter`, `FreeMinutesMeter`, two `MinutesBar`s, `UsageMeter`, the cloud-runners `ShareBar`                   |
| `Delta`          | A change is neutral by default; the page opts into a quiet colour only when it can say which way is better. Percent and baseline go in the hover                                                                                                             | `Change` in `change.tsx` and in `performance-workflows.tsx`, `Delta` in evaluation results, hand-rolled triangles |
| `RangeBar`       | A p10 to p90 band with a median tick, one scale per table, a dashed baseline when comparing against GitHub                                                                                                                                                   | The workflow page's `RangeBar`                                                                                    |
| `QuietSelect`    | A setting inside a table cell: xs ghost trigger showing the value and a chevron, default value dimmed, chevrons lining up down the column, disabled keeps its space                                                                                          | Hand-built triggers in the Router Jobs table and cap cells                                                        |
| `ExpandableList` | A list that can grow: most recent item open, first five shown, then "All N" and a search                                                                                                                                                                     | Router Jobs accordion, Couldn't route line, Needs attention, recent evaluations                                   |
| `Section`        | One heading style with an optional action slot                                                                                                                                                                                                               | Over 20 heading class strings                                                                                     |
| `Stat`           | Label, value and optional `Delta` at one size                                                                                                                                                                                                                | `StatTile`, local `Stat`s and `Tile`                                                                              |
| `CardGrid`       | Cards in a row share one height, footer pinned to the bottom                                                                                                                                                                                                 | Runners cloud cards, provider and machine cards                                                                   |
| `Empty`          | One empty state, with an optional action                                                                                                                                                                                                                     | Local `Empty`s and ad-hoc "No …" lines                                                                            |
| `lib/format`     | `usd`, `minutes`, `duration`, `ago`, `count`                                                                                                                                                                                                                 | Copies of `usd()`, `timeAgo`, `minutesText` across files                                                          |

## Tables

- Cells don't wrap. Truncate with `truncate` and put the full value in a `Tooltip`.
- A cell shows the value only: "$10", "Free", "Unlimited", "8 vCPU". Units, periods and explanations live in the menu or the hover.
- Drop column headings when every cell already says what it is.
- Settings inside rows use quiet xs ghost triggers, never outlined buttons.
- Numbers align right and use `tabular-nums`.
- Long lists follow the "start small" principle: most recent first, the rest behind "All N" and a search.

## Charts

- Use the shadcn `chart` wrappers in `components/ui/chart.tsx` and the shared hover card.
- A legend or a key (a "Median" swatch, a dashed "GitHub median") instead of a caption.
- No spark lines in tables.
- Thin bars for shares; a range bar for spread; a line for a level over time.

## Copy in the UI

The writing rules in [AGENTS.md](../../AGENTS.md#writing-copy) apply. On top of them:

- Sentence case for every label, button and heading.
- Name runners the way people see them: "Self-hosted", "GitHub", or the provider's name. Don't call the Router "runner order" in headings.
- Don't present a provider as worse than another in copy or colour.

## How to explore a design

1. Build variants inside the real app behind a `?proto=` search param, using the dev preview's sample data (`VITE_AUTH_DISABLED=true pnpm --dir apps/web dev`). Add `?sample=` presets in `lib/sample` when a state needs its own data.
2. Show at most two variants at a time.
3. Post screenshots at desktop and phone width, light and dark where it matters, and wait for an OK before pushing UI changes.
4. When feedback states a rule that will apply again, add it to the taste log below in the same PR.

## Taste log

Rules that came out of design reviews, newest first. Each one applies to new work, not only the page where it was decided.

| Date       | Rule                                                                                        | Where it came up            |
| ---------- | ------------------------------------------------------------------------------------------- | --------------------------- |
| 2026-12-06 | A bar only when something bounds it; unbounded amounts are plain text                       | Router usage column         |
| 2026-12-06 | Calm by default: quiet xs ghost triggers, no extra text rows, no outlined buttons in tables | Router page                 |
| 2026-12-06 | Big lists start small: the most recent item open, the rest behind "All N" and a search      | Router Jobs table           |
| 2026-12-06 | Drop column headings when cells say what they are                                           | Router Jobs table           |
| 2026-12-06 | Cells show the value only; units and periods live in the menu                               | Router spend caps           |
| 2026-12-06 | A right rail stays light: one small card, one-line rows, no per-row bars                    | Router rail, Couldn't route |
| 2026-12-03 | Brand colour only on the numbers; borders and fills stay neutral                            | Site provider pages         |
| 2026-12-03 | No mono uppercase kicker labels or pill-chip filter rows                                    | Site /integrations          |
| 2026-12-03 | Don't single out a provider as worse in visuals or copy                                     | Site and marketing          |
| 2026-11-29 | No explainer text; fix the layout instead                                                   | Workflow page               |
| 2026-11-29 | No tinted brand headers on cards                                                            | Runners cloud cards         |
| 2026-11-23 | Cards in a row share one height, with the footer pinned                                     | Runners cloud cards         |
| 2026-11-23 | Changes are neutral; colour is a quiet hint, never a wall of green                          | Workflow page               |
| 2026-11-22 | No text wrapping in table cells                                                             | Workflow page               |
| 2026-11-22 | No spark lines in tables                                                                    | Performance page            |
| 2026-11-21 | Mockups look like the real app; prefer prototypes in the app                                | Router spend caps           |
