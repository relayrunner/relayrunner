import {
  Link,
  Outlet,
  createFileRoute,
  redirect,
  useLocation,
  useMatch,
  useMatchRoute,
} from "@tanstack/react-router";
import {
  ActivityIcon,
  ArrowLeftIcon,
  BookOpenIcon,
  BotIcon,
  BrainCircuitIcon,
  Building2Icon,
  ChartColumnIcon,
  ChartColumnStackedIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  EllipsisIcon,
  CircleUserIcon,
  CloudIcon,
  GaugeIcon,
  ReceiptTextIcon,
  HistoryIcon,
  LayoutDashboardIcon,
  LoaderCircleIcon,
  type LucideIcon,
  MailIcon,
  MenuIcon,
  MessageSquareIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  RadarIcon,
  RadioTowerIcon,
  RouteIcon,
  ServerIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
  TagIcon,
  UsersIcon,
  WalletIcon,
  WaypointsIcon,
  WebhookIcon,
} from "lucide-react";
import { lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import { SectionBoundary } from "@/components/error-boundary";
import { FeedbackPopover } from "@/components/feedback-popover";
import { PagePending } from "@/components/page-pending";
import { HISTORY_TABS, PERFORMANCE_TABS, type Tab, USAGE_TABS } from "@/components/page-tabs";
import { GithubIcon } from "@/components/provider-logos";
import { ProviderMark } from "@/components/providers";
import { DOCS_URL, SiteFooter } from "@/components/site-footer";
import { StatusBanner, StatusLink } from "@/components/service-status";
import { parseWorkflowParam } from "@/lib/workflow-ref";
import {
  RUNNER_DEFAULT_RANGE,
  RUNNER_RANGES,
  WORKFLOW_DEFAULT_RANGE,
  WORKFLOW_RANGES,
} from "@/lib/panels";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { WorkspaceMark, WorkspaceMenu } from "@/components/workspace-menu";
import { setWorkspace } from "@/lib/analytics";
import { authDisabled } from "@/lib/auth-client";
import { loadFlags } from "@/lib/flags";
import { isGitHubOutcome } from "@/lib/github";
import { FIXED_STATUS } from "@relayrunner/providers/catalog";
import { catalogProviders, loadProviderCatalog, providerInfo } from "@/lib/provider-catalog";
import { canManage, isOperator } from "@/lib/roles";
import type { FlagKey } from "@relayrunner/api-types";
import { textParam } from "@/lib/search-params";
import { rangeOrDaysParam, type TimeRange, timeRangeParam } from "@/lib/time-range";
import { readChoice, readFlag, saveChoice, saveFlag } from "@/lib/stored-flag";
import { Flag, useFlag } from "@/lib/use-flag";
import { cn } from "@/lib/utils";
import {
  awaitingOwner,
  cachedWorkspace,
  activateNamedWorkspace,
  ensureActiveWorkspace,
  watchForOwner,
} from "@/lib/session";
import type { CurrentWorkspace } from "@/lib/workspace";
import { type SetupStep, useAwaitingSetup } from "@/lib/workspace-setup";

// The panels load when one first opens, so they stay out of every page's first load.
const RunnerSheet = lazy(() =>
  import("@/components/runner-sheet").then((m) => ({ default: m.RunnerSheet })),
);
const WorkflowSheet = lazy(() =>
  import("@/components/workflow-sheet").then((m) => ({ default: m.WorkflowSheet })),
);

const devWorkspace: CurrentWorkspace = {
  workspace: {
    id: "dev",
    name: "Dev workspace",
    slug: "dev",
    logo: "https://github.com/relayrunner.png?size=96",
    createdAt: new Date(0).toISOString(),
  },
  role: "owner",
  installations: [],
  provider: null,
};

// Pathless layout for pages that act on a workspace. Sends users without one to /welcome (installing
// the GitHub App is what makes a workspace), and puts the active workspace in route context.
export const Route = createFileRoute("/_authed/_workspace")({
  // `runner` opens a runner's panel over any page (components/runner-sheet.tsx), and `runnerRange`
  // is its range when that isn't the default. An older link's `runnerDays=7` reads as `7d`.
  // `wf` (a workflow's repo and name) and `wfRange` do the same for a workflow's panel.
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    runner?: string;
    runnerRange?: TimeRange;
    wf?: string;
    wfRange?: TimeRange;
    workspace?: string;
  } => {
    const runner = textParam(search.runner);
    const wf = textParam(search.wf);
    return {
      // A link that names its workspace (an id or slug), such as one from `relayrunner benchmark`.
      workspace: textParam(search.workspace),
      runner,
      runnerRange: runner
        ? rangeOrDaysParam(
            search.runnerRange,
            search.runnerDays,
            RUNNER_RANGES,
            RUNNER_DEFAULT_RANGE,
          )
        : undefined,
      wf,
      wfRange: wf
        ? timeRangeParam(search.wfRange, WORKFLOW_RANGES, WORKFLOW_DEFAULT_RANGE)
        : undefined,
    };
  },
  beforeLoad: async ({ context, location }) => {
    if (authDisabled || !context.session) {
      // The dev preview's sample catalog labels some providers Verified or Community.
      const [flags] = await Promise.all([
        loadFlags(devWorkspace.workspace.id),
        loadProviderCatalog(),
      ]);
      return { current: devWorkspace, flags };
    }
    // A link naming a workspace switches to it first, so it opens where it was made.
    const named = textParam((location.search as { workspace?: unknown }).workspace);
    const workspaceId =
      (named && (await activateNamedWorkspace(context.session, named))) ||
      (await ensureActiveWorkspace(context.session));
    if (!workspaceId) {
      // Keep GitHub's word on the way, such as an install request waiting on an org owner.
      const { github } = location.search as { github?: unknown };
      throw redirect({ to: "/welcome", search: isGitHubOutcome(github) ? { github } : {} });
    }
    try {
      // Pages name providers synchronously from the catalog, so it's loaded before any renders.
      // Both are read once and kept (lib/session.ts), so later navigations don't wait on them.
      // Feature flags too (lib/flags.ts), so pages and their guards check them synchronously.
      const [current, , flags] = await Promise.all([
        cachedWorkspace(workspaceId),
        loadProviderCatalog(),
        loadFlags(workspaceId),
      ]);
      setWorkspace(current.workspace);
      return { current, flags };
    } catch {
      // The active workspace is gone or no longer ours.
      throw redirect({ to: "/welcome" });
    }
  },
  // The first page load shows nothing until the guards are done, rather than a page skeleton
  // without the app around it. Later navigations reuse their answer, so only the page is pending.
  pendingMs: Infinity,
  component: WorkspaceLayout,
});

type NavItem = {
  to: string;
  label: string;
  icon: LucideIcon | typeof GithubIcon;
  /** The page's tabs, listed under its name so they're easy to find. */
  tabs?: readonly Tab<string>[];
  /** The setup step this page is for, marked in the sidebar until it's done. */
  setup?: SetupStep;
};

const nav = [
  { to: "/runners", label: "Runners", icon: ServerIcon, setup: "runners" },
  { to: "/router", label: "Router", icon: RouteIcon, setup: "routed" },
  { to: "/providers", label: "Providers", icon: CloudIcon },
  { to: "/history", label: "History", icon: HistoryIcon, tabs: HISTORY_TABS },
  { to: "/activity", label: "Activity", icon: ActivityIcon },
] as const satisfies NavItem[];

const analyticsNav = [
  { to: "/signals", label: "Signals", icon: RadarIcon },
  { to: "/performance", label: "Performance", icon: GaugeIcon, tabs: PERFORMANCE_TABS },
  { to: "/usage", label: "Usage", icon: ChartColumnIcon, tabs: USAGE_TABS },
] as const satisfies NavItem[];

// Operators only (user.role = "operator"). Cloudflare Access still gates these pages.
const adminNav = [
  { to: "/admin/jobs", label: "Jobs", icon: ChartColumnStackedIcon },
  { to: "/admin/users", label: "Users", icon: UsersIcon },
  { to: "/admin/workspaces", label: "Workspaces", icon: Building2Icon },
  { to: "/admin/routing", label: "Routing", icon: WaypointsIcon },
  { to: "/admin/webhooks", label: "Webhooks", icon: WebhookIcon },
  { to: "/admin/providers", label: "Providers", icon: CloudIcon },
  { to: "/admin/prices", label: "Prices", icon: TagIcon },
  { to: "/admin/ai", label: "AI", icon: BrainCircuitIcon },
] as const satisfies NavItem[];

// Under /settings: the workspace's pages in two groups, then the user's own.
const settingsNav = [
  {
    label: "Workspace",
    items: [
      { to: "/settings/general", label: "General", icon: SlidersHorizontalIcon },
      { to: "/settings/members", label: "Members", icon: UsersIcon },
      { to: "/settings/plan", label: "Plan", icon: GaugeIcon },
      // Partner compute's prepaid balance: owners and admins, behind its flag.
      {
        to: "/settings/balance",
        label: "Balance",
        icon: WalletIcon,
        flag: "provider-api",
        managers: true,
      },
    ],
  },
  {
    label: "Connections",
    items: [
      { to: "/settings/github", label: "GitHub", icon: GithubIcon },
      { to: "/settings/telemetry", label: "Telemetry", icon: RadioTowerIcon },
    ],
  },
  {
    label: "Account",
    items: [
      { to: "/settings/account", label: "Profile", icon: CircleUserIcon },
      { to: "/settings/notifications", label: "Email", icon: MailIcon },
      { to: "/settings/agents", label: "Agents", icon: BotIcon },
    ],
  },
] as const satisfies {
  label: string;
  items: SettingsNavItem[];
}[];

/** A settings page that shows only while its flag is on, or only to owners and admins. */
type SettingsNavItem = NavItem & { flag?: FlagKey; managers?: boolean };

// The provider console's pages, shown in place of the workspace nav under /provider.
const providerNav = [
  { to: "/provider/$provider/listing", label: "Listing", icon: SquarePenIcon },
  { to: "/provider/$provider/pricing", label: "Pricing", icon: ReceiptTextIcon },
  { to: "/provider/$provider/api", label: "API", icon: WebhookIcon },
] as const satisfies NavItem[];

const navLink =
  "rounded-md px-2.5 py-1.5 text-[15px] text-sidebar-foreground transition-colors hover:text-sidebar-accent-foreground";
const navActive = { className: "bg-sidebar-accent text-sidebar-accent-foreground" };
// A page whose tabs show leaves the highlight to its open tab.
const navActiveParent = { className: "font-medium text-sidebar-accent-foreground" };
// The sidebar's collapse toggle and the phone's menu button.
const iconButton =
  "flex items-center justify-center rounded-md text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50";

// Whether the sidebar is collapsed to icons, kept per browser. Phones get a top bar with a menu instead.
// The sidebar's children style themselves off its data-collapsed attribute (the sidebar group).
const COLLAPSED_KEY = "relayrunner:sidebar:collapsed";
// Whether an operator opened the Admin group, kept per browser. Closed until they do.
const ADMIN_OPEN_KEY = "relayrunner:sidebar:admin-open";
// Whether the provider consoles show in the sidebar, kept per browser. Open until closed.
const PROVIDERS_OPEN_KEY = "relayrunner:sidebar:providers-closed";
// Whether an operator listed every provider console rather than the first few, kept per browser.
const PROVIDERS_ALL_KEY = "relayrunner:sidebar:providers-all";
// How many provider consoles show before "Show N more".
const PROVIDERS_SHOWN = 5;
// Whether a page's tabs show in the sidebar, kept per browser and page (the key ends in its path).
// Until the user opens or closes them, they show only while that page is open.
const TABS_OPEN_KEY = "relayrunner:sidebar:tabs-open";

function WorkspaceLayout() {
  const { user, current } = Route.useRouteContext();
  const { runner, runnerRange, wf, wfRange } = Route.useSearch();
  const workflow = useMemo(() => parseWorkflowParam(wf), [wf]);
  const showAdmin = authDisabled || isOperator(user);
  const matchRoute = useMatchRoute();
  const inSettings = matchRoute({ to: "/settings", fuzzy: true });
  // The console's provider: the workspace's own, or the one an operator opened.
  const consoleProvider = useMatch({
    from: "/_authed/_workspace/provider/$provider",
    shouldThrow: false,
    select: (match) => match.params.provider,
  });
  const inProvider = !!consoleProvider && !!matchRoute({ to: "/provider", fuzzy: true });
  const [collapsedPref, setCollapsedPref] = useState(() => readFlag(COLLAPSED_KEY));
  // Settings and the provider console have their own short nav and a way back, so they always
  // show in full.
  const collapsed = collapsedPref && !inSettings && !inProvider;
  const [switching, setSwitching] = useState(false);
  const toggle = () => {
    const next = !collapsedPref;
    saveFlag(COLLAPSED_KEY, next);
    setCollapsedPref(next);
  };

  return (
    <div
      className={cn(
        "grid min-h-screen grid-cols-1 grid-rows-[auto_1fr] sm:grid-rows-1",
        collapsed ? "sm:grid-cols-[60px_1fr]" : "sm:grid-cols-[240px_1fr]",
      )}
    >
      {/* Phones get a top bar with the workspace menu and a button for the page menu. */}
      <header className="sticky top-0 z-20 flex items-center gap-2 border-b border-sidebar-border bg-sidebar px-3 py-2 sm:hidden">
        <div className="min-w-0 flex-1">
          <SectionBoundary>
            <WorkspaceMenu workspace={current.workspace} user={user} onSwitching={setSwitching} />
          </SectionBoundary>
        </div>
        <MobileMenu>
          {inSettings ? (
            <SettingsNav workspace={current.workspace} />
          ) : inProvider ? (
            <ProviderNav provider={consoleProvider!} />
          ) : (
            <>
              <PageNav showAdmin={showAdmin} provider={current.provider} />
              <SidebarFoot inMenu />
            </>
          )}
        </MobileMenu>
      </header>
      <aside
        data-collapsed={collapsed || undefined}
        className="group/sidebar sticky top-0 hidden h-screen flex-col gap-6 overflow-y-auto border-r border-sidebar-border bg-sidebar px-3 py-5 data-[collapsed]:px-2 sm:flex"
      >
        {inSettings ? (
          <SettingsNav workspace={current.workspace} />
        ) : inProvider ? (
          <ProviderNav provider={consoleProvider!} />
        ) : (
          <TooltipProvider>
            <SectionBoundary>
              <WorkspaceMenu
                workspace={current.workspace}
                user={user}
                compact={collapsed}
                onSwitching={setSwitching}
              />
            </SectionBoundary>
            <PageNav showAdmin={showAdmin} provider={current.provider} collapsed={collapsed} />
            <SidebarFoot collapsed={collapsed} />
            <SidebarToggle collapsed={collapsed} onToggle={toggle} />
          </TooltipProvider>
        )}
      </aside>
      {/* The footer follows the page: at the bottom of the window on short pages, after the content
          on long ones. */}
      <main className="flex min-w-0 flex-col">
        <StatusBanner />
        <div className="flex-1 p-4 sm:p-8">
          <OwnerPending current={current} />
          {/* From the click on another workspace until its page has loaded, so the old
              workspace's page never shows under the new one's name. */}
          {switching ? <PagePending /> : <Outlet />}
        </div>
        <SiteFooter />
      </main>
      {/* The panels keep a crash in their content to themselves; these boundaries catch their code
          failing to load, such as after a deploy, which happens before the panel exists. */}
      {runner && (
        <SectionBoundary>
          <Suspense>
            <RunnerSheet
              key={runner}
              runnerKey={runner}
              range={runnerRange ?? RUNNER_DEFAULT_RANGE}
            />
          </Suspense>
        </SectionBoundary>
      )}
      {workflow && (
        <SectionBoundary>
          <Suspense>
            <WorkflowSheet key={wf} workflow={workflow} range={wfRange ?? WORKFLOW_DEFAULT_RANGE} />
          </Suspense>
        </SectionBoundary>
      )}
    </div>
  );
}

/** The pages, in a panel from the right. Going to a page closes it. */
function MobileMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = useLocation({ select: (location) => location.pathname });
  useEffect(() => setOpen(false), [pathname]);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger aria-label="Menu" className={cn(iconButton, "size-9 shrink-0")}>
        <MenuIcon aria-hidden className="size-5" />
      </SheetTrigger>
      <SheetContent
        aria-describedby={undefined}
        className="max-w-72 border-sidebar-border bg-sidebar"
      >
        <div className="flex min-h-full flex-col gap-6 px-3 pt-14 pb-5">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          {children}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Every page of the dashboard, in its groups. Admin pages show to operators only. */
function PageNav({
  showAdmin,
  provider,
  collapsed = false,
}: {
  showAdmin: boolean;
  /** The runner provider this workspace speaks for, whose listing it manages on /provider. */
  provider: string | null;
  collapsed?: boolean;
}) {
  return (
    <>
      {loopProto()?.v === "c" && !collapsed && (
        <div className="px-1">
          <span className="flex items-center gap-2.5 rounded-md border border-sidebar-border px-2.5 py-2 text-sm">
            <WalletIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="text-muted-foreground">Balance</span>
            <span className="font-mono tabular-nums">$42.10</span>
            <span className="ml-auto text-xs whitespace-nowrap text-go">Add</span>
          </span>
        </div>
      )}
      <nav className="flex flex-col gap-0.5 px-1 group-data-[collapsed]/sidebar:px-0">
        <Flag name="overview">
          <NavLink
            item={{ to: "/overview", label: "Overview", icon: LayoutDashboardIcon }}
            collapsed={collapsed}
          />
        </Flag>
        {loopProto() && !collapsed ? (
          <LoopProtoNav items={nav} />
        ) : (
          nav.map((item) => <NavLink key={item.to} item={item} collapsed={collapsed} />)
        )}
      </nav>
      <nav aria-label="Analytics" className="px-1 group-data-[collapsed]/sidebar:px-0">
        <NavGroup label="Analytics">
          {loopProto() && !collapsed ? (
            <LoopProtoNav items={analyticsNav} />
          ) : (
            analyticsNav.map((item) => <NavLink key={item.to} item={item} collapsed={collapsed} />)
          )}
        </NavGroup>
      </nav>
      <ProviderConsoles own={provider} all={showAdmin} collapsed={collapsed} />
      {showAdmin && <AdminNav collapsed={collapsed} />}
    </>
  );
}

/**
 * The provider consoles this person can open: their workspace's own, and for operators every
 * provider's, own first and the rest by name. Each shows its logo.
 */
function consoleProviders(own: string | null, all: boolean): string[] {
  if (!all) return own ? [own] : [];
  const rest = catalogProviders()
    .filter((p) => p.status !== "off" && !FIXED_STATUS.has(p.id) && p.id !== own)
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((p) => p.id);
  return own ? [own, ...rest] : rest;
}

/**
 * The provider consoles, under a heading that folds them away. Past the first few, the rest wait
 * behind "Show N more".
 */
function ProviderConsoles({
  own,
  all,
  collapsed,
}: {
  own: string | null;
  all: boolean;
  collapsed: boolean;
}) {
  const providers = consoleProviders(own, all);
  const [open, setOpen] = useState(() => !readFlag(PROVIDERS_OPEN_KEY));
  const [showAll, setShowAll] = useState(() => readFlag(PROVIDERS_ALL_KEY));
  if (providers.length === 0) return null;
  const toggle = () => {
    saveFlag(PROVIDERS_OPEN_KEY, open);
    setOpen(!open);
  };
  const toggleAll = () => {
    saveFlag(PROVIDERS_ALL_KEY, !showAll);
    setShowAll(!showAll);
  };
  const hidden = providers.length - PROVIDERS_SHOWN;
  const shown = showAll || hidden <= 1 ? providers : providers.slice(0, PROVIDERS_SHOWN);
  const heading = providers.length > 1 ? "Providers" : "Provider";
  const label = open ? `Hide ${heading.toLowerCase()}` : `Show ${heading.toLowerCase()}`;
  return (
    <nav aria-label={heading} className="grid gap-0.5 px-1 group-data-[collapsed]/sidebar:px-0">
      <SectionToggle
        label={label}
        heading={heading}
        open={open}
        onToggle={toggle}
        collapsed={collapsed}
      />
      {open && (
        <>
          {shown.map((id) => (
            <ProviderConsoleLink key={id} provider={id} collapsed={collapsed} />
          ))}
          {hidden > 1 && (
            <CollapsedTooltip
              label={showAll ? "Show less" : `Show ${hidden} more`}
              collapsed={collapsed}
            >
              <button
                type="button"
                onClick={toggleAll}
                aria-expanded={showAll}
                className={cn(navLink, navItem, "w-full text-sm text-muted-foreground")}
              >
                <span
                  aria-hidden
                  className="flex size-4 shrink-0 items-center justify-center text-[11px] font-medium"
                >
                  {showAll ? (
                    <ChevronUpIcon className="size-4" />
                  ) : (
                    <EllipsisIcon className="size-4" />
                  )}
                </span>
                <span className="group-data-[collapsed]/sidebar:sr-only">
                  {showAll ? "Show less" : `Show ${hidden} more`}
                </span>
              </button>
            </CollapsedTooltip>
          )}
        </>
      )}
    </nav>
  );
}

/** A provider's console in the sidebar, by its logo and name. */
function ProviderConsoleLink({ provider, collapsed }: { provider: string; collapsed: boolean }) {
  const name = providerInfo(provider).name;
  return (
    <CollapsedTooltip label={name} collapsed={collapsed}>
      <Link to="/provider/$provider/listing" params={{ provider }} className={cn(navLink, navItem)}>
        <ProviderMark
          provider={provider}
          className="-my-0.5 size-5 shrink-0 rounded-[5px] [&_svg]:max-h-3 [&_svg]:max-w-3"
        />
        <span className="truncate group-data-[collapsed]/sidebar:sr-only">{name}</span>
      </Link>
    </CollapsedTooltip>
  );
}

/** A group's heading that folds it away, or just its chevron when the sidebar is collapsed. */
function SectionToggle({
  heading,
  label,
  open,
  onToggle,
  collapsed,
  disabled,
}: {
  heading: string;
  label: string;
  open: boolean;
  onToggle: () => void;
  collapsed: boolean;
  disabled?: boolean;
}) {
  return (
    <CollapsedTooltip label={label} collapsed={collapsed}>
      <button
        type="button"
        onClick={onToggle}
        disabled={disabled}
        aria-expanded={open}
        aria-label={collapsed ? label : undefined}
        className="flex items-center gap-1 rounded-md px-2.5 pb-1 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none group-data-[collapsed]/sidebar:justify-center group-data-[collapsed]/sidebar:px-0"
      >
        <span className="group-data-[collapsed]/sidebar:sr-only">{heading}</span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 transition-transform", open && "rotate-90")}
        />
      </button>
    </CollapsedTooltip>
  );
}

/** The operator pages, under a heading that unfolds them. Closed by default, always open on an admin page. */
function AdminNav({ collapsed }: { collapsed: boolean }) {
  const [openPref, setOpenPref] = useState(() => readFlag(ADMIN_OPEN_KEY));
  const inAdmin = useMatchRoute()({ to: "/admin", fuzzy: true });
  const open = openPref || Boolean(inAdmin);
  const toggle = () => {
    saveFlag(ADMIN_OPEN_KEY, !open);
    setOpenPref(!open);
  };
  const label = open ? "Hide admin pages" : "Show admin pages";
  return (
    <nav aria-label="Admin" className="grid gap-0.5 px-1 group-data-[collapsed]/sidebar:px-0">
      <CollapsedTooltip label={label} collapsed={collapsed}>
        <button
          type="button"
          onClick={toggle}
          disabled={Boolean(inAdmin)}
          aria-expanded={open}
          aria-label={collapsed ? label : undefined}
          className="flex items-center gap-1 rounded-md px-2.5 pb-1 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none group-data-[collapsed]/sidebar:justify-center group-data-[collapsed]/sidebar:px-0"
        >
          <span className="group-data-[collapsed]/sidebar:sr-only">Admin</span>
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
          />
        </button>
      </CollapsedTooltip>
      {open && adminNav.map((item) => <NavLink key={item.to} item={item} collapsed={collapsed} />)}
    </nav>
  );
}

// Just after installing the App on an org, GitHub takes a few seconds to say who installed it,
// and until then the installer can't change anything. Say so, and unlock once it arrives.
function OwnerPending({ current }: { current: CurrentWorkspace }) {
  const waiting = awaitingOwner(current);
  useEffect(() => (waiting ? watchForOwner() : undefined), [waiting]);
  if (!waiting) return null;
  return (
    <p
      role="status"
      className="mb-4 flex items-center gap-2 rounded-xl border px-4 py-3 text-sm text-muted-foreground"
    >
      <LoaderCircleIcon aria-hidden className="size-4 shrink-0 animate-spin" />
      Finishing setup with GitHub. You can make changes in a few seconds.
    </p>
  );
}

/** Takes the sidebar's place under /settings: the workspace's pages, then the user's own. */
function SettingsNav({ workspace }: { workspace: { name: string; logo: string | null } }) {
  const { flags, current } = Route.useRouteContext();
  const shown = (item: SettingsNavItem) =>
    (!item.flag || flags[item.flag]) && (!item.managers || canManage(current.role));
  return (
    <div className="grid gap-5 px-1">
      <Link
        to="/overview"
        className="inline-flex items-center gap-1.5 px-2.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        Back to dashboard
      </Link>
      <div className="flex min-w-0 items-center gap-2.5 px-2.5">
        <WorkspaceMark name={workspace.name} logo={workspace.logo} className="size-6 text-xs" />
        <span className="truncate text-[15px] font-semibold">{workspace.name}</span>
      </div>
      <nav aria-label="Settings" className="flex flex-col gap-5">
        {settingsNav.map((group) => (
          <NavGroup key={group.label} label={group.label}>
            {group.items.filter(shown).map((item) => (
              <NavLink key={item.to} item={item} collapsed={false} />
            ))}
          </NavGroup>
        ))}
      </nav>
    </div>
  );
}

function ProviderNav({ provider }: { provider: string }) {
  // The API page is for the Provider API, still behind its flag; until then it shows as coming soon.
  const apiOn = useFlag("provider-api");
  return (
    <div className="grid gap-5 px-1">
      <Link
        to="/overview"
        className="inline-flex items-center gap-1.5 px-2.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeftIcon aria-hidden className="size-4" />
        Back to dashboard
      </Link>
      <div className="flex min-w-0 items-center gap-2.5 px-2.5">
        <ProviderMark provider={provider} className="size-6 [&>span]:text-xs" />
        <span className="grid min-w-0">
          <span className="truncate text-[15px] font-semibold">{providerInfo(provider).name}</span>
          <span className="text-xs text-muted-foreground">Provider console</span>
        </span>
      </div>
      <nav aria-label="Provider" className="flex flex-col gap-0.5">
        {providerNav.map(({ to, label, icon: Icon }) =>
          label === "API" && !apiOn ? (
            <ComingSoonNavItem key={to} icon={Icon} label={label} />
          ) : (
            <Link
              key={to}
              to={to}
              params={{ provider }}
              className={cn(navLink, navItem)}
              activeProps={navActive}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              <span>{label}</span>
            </Link>
          ),
        )}
        {/* Payouts aren't built yet. */}
        <ComingSoonNavItem icon={WalletIcon} label="Payouts" />
      </nav>
    </div>
  );
}

/** A disabled sidebar entry for a page that isn't built yet. */
function ComingSoonNavItem({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span
      aria-disabled
      className={cn(navLink, navItem, "cursor-default opacity-50 hover:text-sidebar-foreground")}
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      <span className="flex-1">{label}</span>
      <span className="rounded-md bg-accent px-1.5 text-[11px]">Coming soon</span>
    </span>
  );
}

const navItem =
  "flex items-center gap-2.5 group-data-[collapsed]/sidebar:justify-center group-data-[collapsed]/sidebar:px-0";

// PROTOTYPE ONLY (branch claude/project-thread-lrpoiq): /proto-loop?v=a|b|c&page=… draws the
// sidebar each direction would have, with the page it shows highlighted.
type LoopProto = { v: string; active: string; tab?: string };
function loopProto(): LoopProto | null {
  if (typeof window === "undefined" || !window.location.pathname.startsWith("/proto-loop"))
    return null;
  const q = new URLSearchParams(window.location.search);
  const v = q.get("v") ?? "a";
  const page = q.get("page") ?? "providers";
  const active: Record<string, [string, string?]> = {
    providers: ["Providers", v === "a" ? "Runner clouds" : undefined],
    balance:
      v === "a"
        ? ["Providers", "Balance"]
        : v === "b"
          ? ["Billing", "Balance"]
          : ["Usage", "Spend"],
    spend: v === "b" ? ["Billing", "Spend"] : ["Usage", "Spend"],
    groundbox: ["Providers", v === "a" ? "Runner clouds" : undefined],
    router: ["Router"],
  };
  const [label, tab] = active[page] ?? ["Providers"];
  return { v, active: label, tab };
}

function LoopProtoNav({ items }: { items: readonly NavItem[] }) {
  const proto = loopProto();
  if (!proto) return null;
  const list: { label: string; icon: NavItem["icon"]; tabs?: string[] }[] = [];
  for (const item of items) {
    let tabs = item.tabs?.map((t) => t.label);
    if (proto.v === "a" && item.label === "Providers") tabs = ["Runner clouds", "Balance"];
    if (proto.v === "c" && item.label === "Usage") tabs = [...(tabs ?? []), "Spend"];
    list.push({ label: item.label, icon: item.icon, tabs });
    if (proto.v === "b" && item.label === "Providers")
      list.push({ label: "Billing", icon: WalletIcon, tabs: ["Balance", "Spend", "Plan"] });
  }
  return (
    <>
      {list.map(({ label, icon: Icon, tabs }) => {
        const on = label === proto.active;
        const open = on && tabs;
        return (
          <div key={label}>
            <span
              className={cn(
                navLink,
                navItem,
                on && (open ? navActiveParent.className : navActive.className),
              )}
            >
              <Icon aria-hidden className="size-4 shrink-0" />
              <span>{label}</span>
              {tabs && (
                <ChevronRightIcon
                  aria-hidden
                  className={cn("ml-auto size-3.5 text-muted-foreground", open && "rotate-90")}
                />
              )}
            </span>
            {open && (
              <div className="ml-[17px] flex flex-col gap-0.5 border-l border-sidebar-border pl-2">
                {tabs.map((t) => (
                  <span
                    key={t}
                    className={cn(navLink, "py-1 text-sm", t === proto.tab && navActive.className)}
                  >
                    {t}
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** A page in the sidebar: icon and name, or just the icon with the name on hover when collapsed. */
function NavLink({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const { current } = Route.useRouteContext();
  const awaiting = useAwaitingSetup(current.workspace.id, item.setup);
  if (item.tabs && !collapsed) return <NavLinkWithTabs item={item} tabs={item.tabs} />;
  const { to, label, icon: Icon } = item;
  return (
    <CollapsedTooltip label={awaiting ? `${label} · Set up` : label} collapsed={collapsed}>
      <Link to={to} className={cn(navLink, navItem)} activeProps={navActive}>
        <span className="relative shrink-0">
          <Icon aria-hidden className="size-4" />
          {awaiting && collapsed && (
            <span
              aria-hidden
              className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-blue-600 ring-2 ring-sidebar"
            />
          )}
        </span>
        <span className="group-data-[collapsed]/sidebar:sr-only">{label}</span>
        {awaiting && <SetupCue />}
      </Link>
    </CollapsedTooltip>
  );
}

/**
 * Marks a page whose setup step isn't done yet: no runner, or no job through the Router. Blue, so it
 * stays apart from green (live and actions) and reads as a next step rather than a warning. Hiding
 * the page's setup cards hides it too.
 */
function SetupCue() {
  return (
    <span className="ml-auto rounded-full bg-blue-600 px-1.5 py-px text-[11px] leading-4 font-medium text-white group-data-[collapsed]/sidebar:sr-only">
      Set up
    </span>
  );
}

/**
 * A page with tabs, listed under its name so they're easy to find. They show while the page is open,
 * and a chevron opens or closes them for good, kept per browser. While they show, the open tab
 * carries the highlight and the page name turns bold.
 */
function NavLinkWithTabs({ item, tabs }: { item: NavItem; tabs: readonly Tab<string>[] }) {
  const { to, label, icon: Icon } = item;
  const key = `${TABS_OPEN_KEY}:${to}`;
  const onPage = Boolean(useMatchRoute()({ to, fuzzy: true }));
  const [openPref, setOpenPref] = useState(() => readChoice(key));
  const folded = !(openPref ?? onPage);
  const toggle = () => {
    saveChoice(key, folded);
    setOpenPref(folded);
  };
  return (
    <>
      <div className="relative">
        <Link
          to={to}
          className={cn(navLink, navItem, "pr-8")}
          activeProps={folded ? navActive : navActiveParent}
        >
          <Icon aria-hidden className="size-4 shrink-0" />
          <span>{label}</span>
        </Link>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!folded}
          aria-label={folded ? `Show ${label} tabs` : `Hide ${label} tabs`}
          className={cn(
            iconButton,
            "absolute top-1/2 right-1 size-6 -translate-y-1/2 text-muted-foreground",
          )}
        >
          <ChevronRightIcon
            aria-hidden
            className={cn("size-3.5 transition-transform", !folded && "rotate-90")}
          />
        </button>
      </div>
      {/* Each tab links like the page's own tabs (`view` left out for the first), and is the open one
          when `view` matches exactly, so the first isn't open on every tab. */}
      {!folded && (
        <div className="ml-[17px] flex flex-col gap-0.5 border-l border-sidebar-border pl-2">
          {tabs.map((tab, index) => (
            <Link
              key={tab.value}
              to={to}
              search={{ view: index === 0 ? undefined : tab.value } as never}
              activeOptions={{ explicitUndefined: true }}
              className={cn(navLink, "py-1 text-sm")}
              activeProps={navActive}
            >
              {tab.label}
            </Link>
          ))}
        </div>
      )}
    </>
  );
}

/** Settings, feedback and the docs, at the foot of the sidebar above the collapse toggle, and of the phone's
 * menu. */
function SidebarFoot({
  collapsed = false,
  inMenu = false,
}: {
  collapsed?: boolean;
  inMenu?: boolean;
}) {
  return (
    <div className="mt-auto grid gap-0.5 px-1 group-data-[collapsed]/sidebar:px-0">
      <NavLink
        item={{ to: "/settings", label: "Settings", icon: SettingsIcon }}
        collapsed={collapsed}
      />
      <CollapsedTooltip label="Feedback" collapsed={collapsed}>
        <FeedbackPopover side={inMenu ? "top" : "right"} align={inMenu ? "start" : "end"}>
          <button type="button" className={cn(navLink, navItem, "w-full")}>
            <MessageSquareIcon aria-hidden className="size-4 shrink-0" />
            <span className="group-data-[collapsed]/sidebar:sr-only">Feedback</span>
          </button>
        </FeedbackPopover>
      </CollapsedTooltip>
      <CollapsedTooltip label="Docs" collapsed={collapsed}>
        <a href={DOCS_URL} className={cn(navLink, navItem)}>
          <BookOpenIcon aria-hidden className="size-4 shrink-0" />
          <span className="group-data-[collapsed]/sidebar:sr-only">Docs</span>
        </a>
      </CollapsedTooltip>
      <CollapsedTooltip label="Status" collapsed={collapsed}>
        <StatusLink className={cn(navLink, navItem)} />
      </CollapsedTooltip>
    </div>
  );
}

function CollapsedTooltip({
  label,
  collapsed,
  children,
}: {
  label: string;
  collapsed: boolean;
  children: ReactNode;
}) {
  if (!collapsed) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function SidebarToggle({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  const Icon = collapsed ? PanelLeftOpenIcon : PanelLeftCloseIcon;
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onToggle}
          aria-label={label}
          aria-expanded={!collapsed}
          className={cn(iconButton, "size-8", collapsed ? "self-center" : "ml-1")}
        >
          <Icon aria-hidden className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 content-start gap-0.5">
      <span className="truncate px-2.5 pb-1 text-xs text-muted-foreground group-data-[collapsed]/sidebar:sr-only">
        {label}
      </span>
      <div className="flex flex-col gap-0.5">{children}</div>
    </div>
  );
}
