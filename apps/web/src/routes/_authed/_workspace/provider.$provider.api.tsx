import { createFileRoute, Link } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDashedIcon,
  PauseIcon,
  RotateCwIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { type Notice, NoticeLine } from "@/features/provider-console/actions";
import { errorText } from "@/lib/api";
import { getProviderApi, type ProviderApiSettings, saveProviderApi } from "@/lib/provider-account";
import { canManage } from "@/lib/roles";
import { cn } from "@/lib/utils";

// PROTOTYPE: concepts for a provider managing its Provider API integration, on three views picked
// with ?view=setup|overview|usage. Only Setup's Connection card is real (base URL and key, saved
// through <console>/api and used to start runners); every other figure is sample data.
type View = "setup" | "overview" | "usage";

export const Route = createFileRoute("/_authed/_workspace/provider/$provider/api")({
  validateSearch: (search: Record<string, unknown>): { view?: View } => {
    const v = search.view;
    return v === "setup" || v === "overview" || v === "usage" ? { view: v } : {};
  },
  loader: ({ context }): Promise<ProviderApiSettings> => getProviderApi(context.consoleApi),
  // Another provider's console starts fresh, rather than keeping the last one's form.
  remountDeps: ({ params }) => params,
  component: ApiPage,
});

const views: { id: View; label: string }[] = [
  { id: "setup", label: "Setup" },
  { id: "overview", label: "Overview" },
  { id: "usage", label: "Usage" },
];

function ApiPage() {
  const { view = "overview" } = Route.useSearch();
  const { provider } = Route.useParams();
  const live = view !== "setup";
  return (
    <section className="max-w-4xl">
      <PageHeader
        title="API"
        action={
          live ? (
            <Badge variant="go" className="text-sm">
              <span className="size-2 rounded-full bg-go" /> Live · taking jobs
            </Badge>
          ) : (
            <Badge variant="idle" className="text-sm">
              Not live yet
            </Badge>
          )
        }
      >
        RelayRunner calls your API to start runners for its users, and reads what each one used.
      </PageHeader>
      <nav aria-label="API views" className="mb-6 flex gap-1 border-b">
        {views.map((v) => (
          <Link
            key={v.id}
            to="/provider/$provider/api"
            params={{ provider }}
            search={{ view: v.id }}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm",
              v.id === view
                ? "border-foreground font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {v.label}
          </Link>
        ))}
      </nav>
      {view === "setup" && <SetupView />}
      {view === "overview" && <OverviewView />}
      {view === "usage" && <UsageView />}
    </section>
  );
}

/* ---------- Setup: before going live ---------- */

type Check = { label: string; detail: string; state: "pass" | "fail" | "todo" };

const checks: Check[] = [
  {
    label: "Key checked",
    detail: "Answered 401 to a wrong key, 202 to the right one",
    state: "pass",
  },
  { label: "Answered within 10 seconds", detail: "POST /runners answered in 1.4 s", state: "pass" },
  { label: "Rate is in your price file", detail: "example-4vcpu-ubuntu-2404", state: "pass" },
  {
    label: "Same answer on a repeat",
    detail: "Second POST with the same request_id started nothing",
    state: "pass",
  },
  {
    label: "Runner online in GitHub",
    detail: "Not online after 3 minutes. Check that your image runs run.sh --jitconfig",
    state: "fail",
  },
  { label: "Status and cancel", detail: "GET and DELETE /runners/{request_id}", state: "todo" },
  {
    label: "Usage is final",
    detail: "GET /runners/{request_id}/usage reads back final",
    state: "todo",
  },
];

function SetupView() {
  return (
    <div className="grid gap-8">
      <Steps
        steps={[
          { title: "Connect your API", done: true },
          { title: "Publish prices and meters", done: true },
          { title: "Pass the test run", done: false, current: true },
          { title: "Agree partner terms", done: false },
          { title: "Go live", done: false },
        ]}
      />
      <ConnectionSection />
      <Section
        title="Test run"
        aside={<Button>Run again</Button>}
        note="Starts one real runner on RelayRunner's test repository and checks every endpoint. Takes about 4 minutes."
      >
        <Card className="py-0">
          <ul className="divide-y text-sm">
            {checks.map((c) => (
              <li key={c.label} className="flex items-start gap-3 px-4 py-3">
                <CheckMark state={c.state} />
                <span className="grid gap-0.5">
                  <span
                    className={cn("font-medium", c.state === "todo" && "text-muted-foreground")}
                  >
                    {c.label}
                  </span>
                  <span
                    className={cn(
                      "text-muted-foreground",
                      c.state === "fail" && "text-destructive",
                    )}
                  >
                    {c.detail}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      </Section>
      <Section
        title="Partner terms"
        note="Agreed with RelayRunner before you go live. An operator marks them done."
      >
        <Card className="py-0">
          <Table>
            <TableBody>
              <Row k="Storage included per customer" v="10 GB, deleted after 7 days idle" />
              <Row k="Plan fees and seats" v="None" />
              <Row k="Invoice" v="Monthly, by the 5th, itemized by request_id" />
              <Row k="Status" v={<Badge variant="run">Waiting on RelayRunner</Badge>} />
            </TableBody>
          </Table>
        </Card>
      </Section>
    </div>
  );
}

function ConnectionSection() {
  const { consoleApi, current, operatorConsole } = Route.useRouteContext();
  const manager = operatorConsole || canManage(current.role);
  const [saved, setSaved] = useState<ProviderApiSettings>(Route.useLoaderData());
  const [baseUrl, setBaseUrl] = useState(saved.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  // With no key saved yet, or once Replace is pressed, the key box takes a new one.
  const [replacing, setReplacing] = useState(!saved.keyHint);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const changed = baseUrl.trim() !== (saved.baseUrl ?? "") || apiKey.trim() !== "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setNotice(null);
    try {
      const next = await saveProviderApi(consoleApi, {
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() && { apiKey: apiKey.trim() }),
      });
      setSaved(next);
      setBaseUrl(next.baseUrl ?? "");
      setApiKey("");
      setReplacing(!next.keyHint);
      setNotice({ ok: true, text: "Saved. New runners start with these." });
    } catch (caught) {
      setNotice({ ok: false, text: errorText(caught) });
    } finally {
      setPending(false);
    }
  }

  return (
    <Section title="Connection">
      <Card className="py-4">
        <CardContent className="px-4">
          <form onSubmit={submit} className="grid gap-4 text-sm">
            <Field
              label="API base URL"
              hint="RelayRunner calls POST {base}/runners and the rest from here. HTTPS only."
            >
              <Input
                type="url"
                required
                maxLength={500}
                placeholder="https://api.example.com/v1/partners/relayrunner"
                className="font-mono text-[13px]"
                disabled={!manager}
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </Field>
            <Field
              label="API key for RelayRunner"
              hint="Issue a key on your side for RelayRunner's partner account. RelayRunner sends it as a bearer token on every call, and you bill that account. It can't be read back once saved."
            >
              {replacing ? (
                <div className="flex flex-wrap gap-2">
                  <Input
                    type="password"
                    autoComplete="off"
                    required={!saved.keyHint}
                    maxLength={500}
                    placeholder={saved.keyHint ? "New key" : "Paste the key"}
                    className="min-w-0 flex-1 basis-64 font-mono text-[13px]"
                    disabled={!manager}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                  />
                  {saved.keyHint && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setApiKey("");
                        setReplacing(false);
                      }}
                    >
                      Keep saved key
                    </Button>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Input
                    className="min-w-0 flex-1 basis-64 font-mono text-[13px]"
                    readOnly
                    value={`••••••••••••${saved.keyHint ?? ""}`}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!manager}
                    onClick={() => setReplacing(true)}
                  >
                    <RotateCwIcon aria-hidden /> Replace
                  </Button>
                </div>
              )}
            </Field>
            {manager && (
              <div className="flex items-center gap-3">
                <Button type="submit" disabled={pending || !changed}>
                  {pending ? "Saving…" : "Save"}
                </Button>
                <NoticeLine notice={notice} />
              </div>
            )}
          </form>
        </CardContent>
      </Card>
    </Section>
  );
}

function Steps({ steps }: { steps: { title: string; done: boolean; current?: boolean }[] }) {
  return (
    <ol className="grid gap-2 sm:grid-cols-5">
      {steps.map((s, i) => (
        <li
          key={s.title}
          className={cn(
            "rounded-lg border px-3 py-2.5 text-sm",
            s.current && "border-foreground",
            s.done && "border-go-edge bg-go-soft",
          )}
        >
          <span className="block text-xs text-muted-foreground">Step {i + 1}</span>
          <span className="flex items-center gap-1.5 font-medium">
            {s.done && <CheckIcon aria-hidden className="size-3.5 text-go" />}
            {s.title}
          </span>
        </li>
      ))}
    </ol>
  );
}

function CheckMark({ state }: { state: Check["state"] }) {
  if (state === "pass")
    return <CheckIcon aria-label="Passed" className="mt-0.5 size-4 shrink-0 text-go" />;
  if (state === "fail")
    return (
      <CircleAlertIcon aria-label="Failed" className="mt-0.5 size-4 shrink-0 text-destructive" />
    );
  return (
    <CircleDashedIcon
      aria-label="Not run yet"
      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
    />
  );
}

/* ---------- Overview: live ---------- */

const stats = [
  { label: "Jobs accepted", value: "96.8%", sub: "1,284 of 1,326 starts · 7 days" },
  { label: "Answer time", value: "1.2 s", sub: "p95 · limit 10 s" },
  { label: "Online in GitHub", value: "38 s", sub: "p95 · limit 3 min" },
  { label: "Usage final in 24 h", value: "100%", sub: "last 30 days" },
];

const refusals = [
  { why: "429 full", n: 31, note: "Doesn't count against you" },
  { why: "422 size_unavailable", n: 8, note: "Doesn't count against you" },
  { why: "Not online in 3 min", n: 2, note: "Counts against health" },
  { why: "No answer", n: 1, note: "Counts against health" },
];

const calls = [
  { at: "15:49:12", call: "POST /runners", id: "req_01JF9…K2", code: 202, ms: 980 },
  { at: "15:49:03", call: "GET /runners/{id}/usage", id: "req_01JF9…7Q", code: 200, ms: 140 },
  { at: "15:48:51", call: "POST /runners", id: "req_01JF9…X8", code: 429, ms: 210 },
  { at: "15:48:40", call: "DELETE /runners/{id}", id: "req_01JF9…M1", code: 200, ms: 160 },
  { at: "15:48:22", call: "POST /runners", id: "req_01JF9…P4", code: 202, ms: 1310 },
  { at: "15:47:58", call: "POST /runners", id: "req_01JF9…D6", code: 500, ms: 10000 },
];

function OverviewView() {
  return (
    <div className="grid gap-8">
      <div className="grid gap-3 sm:grid-cols-4">
        {stats.map((s) => (
          <Card key={s.label} className="py-3">
            <CardContent className="grid gap-0.5 px-4">
              <span className="text-sm text-muted-foreground">{s.label}</span>
              <span className="text-2xl font-semibold tabular-nums">{s.value}</span>
              <span className="text-xs text-muted-foreground">{s.sub}</span>
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="grid gap-8 lg:grid-cols-[1fr_280px]">
        <Section
          title="Recent calls"
          note="Every call RelayRunner made to your API. Click one for the request and your answer."
        >
          <Card className="py-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Time</TableHead>
                  <TableHead>Call</TableHead>
                  <TableHead className="hidden sm:table-cell">Runner</TableHead>
                  <TableHead className="text-right">Status</TableHead>
                  <TableHead className="pr-4 text-right">Time taken</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {calls.map((c) => (
                  <TableRow key={c.at}>
                    <TableCell className="pl-4 tabular-nums text-muted-foreground">
                      {c.at}
                    </TableCell>
                    <TableCell className="font-mono text-[13px]">{c.call}</TableCell>
                    <TableCell className="hidden font-mono text-[13px] text-muted-foreground sm:table-cell">
                      {c.id}
                    </TableCell>
                    <TableCell className="text-right">
                      <StatusCode code={c.code} />
                    </TableCell>
                    <TableCell
                      className={cn(
                        "pr-4 text-right tabular-nums",
                        c.ms >= 10000 && "text-destructive",
                      )}
                    >
                      {c.ms >= 1000 ? `${(c.ms / 1000).toFixed(1)} s` : `${c.ms} ms`}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </Section>
        <div className="grid content-start gap-8">
          <Section title="Jobs not taken" note="Last 7 days">
            <Card className="py-0">
              <ul className="divide-y text-sm">
                {refusals.map((r) => (
                  <li key={r.why} className="grid gap-0.5 px-4 py-2.5">
                    <span className="flex justify-between gap-2">
                      <span className="font-mono text-[13px]">{r.why}</span>
                      <span className="tabular-nums">{r.n}</span>
                    </span>
                    <span className="text-xs text-muted-foreground">{r.note}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </Section>
          <Section title="Taking jobs">
            <Card className="py-4">
              <CardContent className="grid gap-3 px-4 text-sm">
                <p className="text-muted-foreground">
                  Pause while you deploy. RelayRunner skips you and nothing counts against your
                  health.
                </p>
                <Button variant="outline" className="w-fit">
                  <PauseIcon aria-hidden /> Pause new jobs
                </Button>
              </CardContent>
            </Card>
          </Section>
        </div>
      </div>
    </div>
  );
}

function StatusCode({ code }: { code: number }) {
  const tone =
    code < 300
      ? "text-go"
      : code === 429 || code === 422 || code === 503
        ? "text-run"
        : "text-destructive";
  return <span className={cn("font-mono text-[13px] font-medium", tone)}>{code}</span>;
}

/* ---------- Usage: runners and the monthly invoice ---------- */

const runners = [
  {
    id: "req_01JF9…K2",
    customer: "cus_7Hk2Qm",
    rate: "example-4vcpu",
    secs: null,
    lines: "",
    state: "accruing",
  },
  {
    id: "req_01JF9…7Q",
    customer: "cus_2Pd9Lx",
    rate: "example-2vcpu",
    secs: 412,
    lines: "cache_restore ×3",
    state: "final",
  },
  {
    id: "req_01JF9…M1",
    customer: "cus_7Hk2Qm",
    rate: "example-4vcpu",
    secs: 0,
    lines: "",
    state: "final",
  },
  {
    id: "req_01JF9…P4",
    customer: "cus_9Ww4Te",
    rate: "example-8vcpu",
    secs: 1906,
    lines: "snapshot_restore ×1",
    state: "final",
  },
  {
    id: "req_01JF9…A3",
    customer: "cus_2Pd9Lx",
    rate: "example-2vcpu",
    secs: 95,
    lines: "",
    state: "late",
  },
] as const;

const months = [
  {
    month: "December",
    runners: "6,112",
    minutes: "38,940",
    extras: "$41.20",
    total: "$274.84",
    state: "This month",
  },
  {
    month: "November",
    runners: "18,407",
    minutes: "121,388",
    extras: "$126.05",
    total: "$854.38",
    state: "Matched",
  },
  {
    month: "October",
    runners: "9,950",
    minutes: "63,021",
    extras: "$58.70",
    total: "$436.83",
    state: "2 lines to check",
  },
];

function UsageView() {
  return (
    <div className="grid gap-8">
      <Section
        title="Runners"
        note="What each runner used, as your API reported it. RelayRunner prices it from your price file."
      >
        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Runner</TableHead>
                <TableHead className="hidden md:table-cell">Customer</TableHead>
                <TableHead>Rate</TableHead>
                <TableHead className="text-right">Billed</TableHead>
                <TableHead className="hidden sm:table-cell">Metered</TableHead>
                <TableHead className="pr-4 text-right">Usage</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runners.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-4 font-mono text-[13px]">{r.id}</TableCell>
                  <TableCell className="hidden font-mono text-[13px] text-muted-foreground md:table-cell">
                    {r.customer}
                  </TableCell>
                  <TableCell className="font-mono text-[13px]">{r.rate}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {r.secs === null ? "–" : `${r.secs} s`}
                  </TableCell>
                  <TableCell className="hidden font-mono text-[13px] text-muted-foreground sm:table-cell">
                    {r.lines || "–"}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
                    {r.state === "final" && <Badge variant="go">Final</Badge>}
                    {r.state === "accruing" && <Badge variant="idle">Accruing</Badge>}
                    {r.state === "late" && <Badge variant="run">Not final after 24 h</Badge>}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      </Section>
      <Section
        title="Monthly totals"
        note="Invoice RelayRunner by the 5th, itemized by request_id. Each line is matched against these figures."
      >
        <Card className="py-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Month</TableHead>
                <TableHead className="text-right">Runners</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Billed minutes</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Metered</TableHead>
                <TableHead className="text-right">At your prices</TableHead>
                <TableHead className="pr-4 text-right">Invoice</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {months.map((m) => (
                <TableRow key={m.month}>
                  <TableCell className="pl-4 font-medium">{m.month}</TableCell>
                  <TableCell className="text-right tabular-nums">{m.runners}</TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {m.minutes}
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {m.extras}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{m.total}</TableCell>
                  <TableCell className="pr-4 text-right">
                    {m.state === "Matched" && <Badge variant="go">Matched</Badge>}
                    {m.state === "This month" && <Badge variant="idle">This month</Badge>}
                    {m.state === "2 lines to check" && (
                      <Badge variant="run">2 lines to check</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      </Section>
    </div>
  );
}

/* ---------- shared bits ---------- */

function Section({
  title,
  note,
  aside,
  children,
}: {
  title: string;
  note?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="grid gap-0.5">
          <h2 className="text-base font-medium">{title}</h2>
          {note && <p className="text-sm text-muted-foreground">{note}</p>}
        </div>
        {aside}
      </div>
      {children}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5">
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-muted-foreground">{hint}</span>}
    </label>
  );
}

function Row({ k, v }: { k: string; v: ReactNode }) {
  return (
    <TableRow>
      <TableCell className="w-1/2 pl-4 text-muted-foreground">{k}</TableCell>
      <TableCell className="pr-4">{v}</TableCell>
    </TableRow>
  );
}
