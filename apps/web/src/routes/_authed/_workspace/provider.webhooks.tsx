import { createFileRoute } from "@tanstack/react-router";
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  RotateCwIcon,
  SendIcon,
  WebhookIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  DELIVERIES,
  type Delivery,
  EVENTS,
  type EventId,
  samplePayload,
} from "@/features/provider-console/sample";
import {
  type PageState,
  StateToggle,
  validateState,
} from "@/features/provider-console/state-toggle";
import { timeAgo } from "@/lib/activity";
import { cn } from "@/lib/utils";

// PROTOTYPE: where a provider tells RelayRunner how to reach its service. RelayRunner posts a signed
// event for each job that needs a runner, carrying the JIT config to start it with. `?state=new`
// shows the page before an endpoint is added.
export const Route = createFileRoute("/_authed/_workspace/provider/webhooks")({
  validateSearch: validateState,
  component: WebhooksPage,
});

// Keyed by state, so flipping the prototype toggle starts the page over.
function WebhooksPage() {
  const { state } = Route.useSearch();
  const page = state ?? "ready";
  return <Webhooks key={page} state={page} />;
}

type Endpoint = { url: string; events: EventId[]; secret: string; enabled: boolean };

const SECRET = "whsec_4Jq9vT2mXcY7bN1pLr8sKd3fHw6aZe0u";
const DEFAULT_EVENTS: EventId[] = ["runner.requested"];

function Webhooks({ state }: { state: PageState }) {
  const fresh = state === "new";
  const [endpoint, setEndpoint] = useState<Endpoint | null>(
    fresh
      ? null
      : {
          url: "https://api.groundbox.dev/relayrunner/events",
          events: DEFAULT_EVENTS,
          secret: SECRET,
          enabled: true,
        },
  );
  const [deliveries, setDeliveries] = useState<Delivery[]>(fresh ? [] : DELIVERIES);
  const [open, setOpen] = useState<Delivery | null>(null);

  function sendTest() {
    const ok = !endpoint?.url.includes("fail");
    setDeliveries((d) => [
      {
        id: `dlv_t${d.length}`,
        event: "runner.requested",
        at: Date.now(),
        status: ok ? 202 : 404,
        ms: ok ? 190 : 88,
        job: "Test event",
      },
      ...d,
    ]);
  }

  return (
    <section className="max-w-4xl">
      <PageHeader title="Webhooks" action={<StateToggle state={state} />}>
        RelayRunner sends your service an event when a job needs one of your runners. Start a runner
        with the JIT config in the event, and it picks the job up on GitHub with no GitHub App
        install.
      </PageHeader>

      {endpoint ? (
        <div className="grid gap-8">
          <EndpointCard
            endpoint={endpoint}
            onChange={setEndpoint}
            onTest={sendTest}
            failing={deliveries.slice(0, 20).filter((d) => d.status && d.status >= 400).length}
          />
          <EventsCard endpoint={endpoint} onChange={setEndpoint} />
          <DeliveriesCard deliveries={deliveries} onOpen={setOpen} />
        </div>
      ) : (
        <AddEndpoint
          onAdd={(url) =>
            setEndpoint({ url, events: DEFAULT_EVENTS, secret: SECRET, enabled: true })
          }
        />
      )}

      <Sheet open={!!open} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent className="gap-0 p-0">
          {open && <DeliveryDetail delivery={open} url={endpoint?.url ?? ""} />}
        </SheetContent>
      </Sheet>
    </section>
  );
}

function AddEndpoint({ onAdd }: { onAdd: (url: string) => void }) {
  const [url, setUrl] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    onAdd(url);
  }
  return (
    <Card className="items-center gap-4 px-6 py-10 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted">
        <WebhookIcon aria-hidden className="size-5 text-muted-foreground" />
      </span>
      <div className="grid max-w-md gap-1">
        <h2 className="text-base font-medium">Add the URL RelayRunner sends events to</h2>
        <p className="text-sm text-muted-foreground">
          Until you add one, jobs reach you only through your GitHub App. You can send a test event
          before any real job comes through.
        </p>
      </div>
      <form onSubmit={submit} className="flex w-full max-w-md gap-2">
        <Input
          type="url"
          required
          spellCheck={false}
          className="font-mono text-[13px]"
          placeholder="https://api.example.com/relayrunner/events"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <Button type="submit">Add</Button>
      </form>
    </Card>
  );
}

function EndpointCard({
  endpoint,
  onChange,
  onTest,
  failing,
}: {
  endpoint: Endpoint;
  onChange: (next: Endpoint) => void;
  onTest: () => void;
  failing: number;
}) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const [rotated, setRotated] = useState(false);
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(endpoint.url);

  function copy() {
    void navigator.clipboard.writeText(endpoint.secret);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function rotate() {
    if (
      !window.confirm(
        "Make a new signing secret? The old one keeps working for 24 hours so you can switch over.",
      )
    )
      return;
    onChange({ ...endpoint, secret: `whsec_${Math.random().toString(36).slice(2, 34)}` });
    setRotated(true);
    setShown(true);
  }

  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Endpoint</h2>
      <Card className="py-4">
        <CardContent className="grid gap-5 px-4 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            {editing ? (
              <form
                className="flex min-w-0 flex-1 gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  onChange({ ...endpoint, url });
                  setEditing(false);
                }}
              >
                <Input
                  type="url"
                  autoFocus
                  spellCheck={false}
                  className="font-mono text-[13px]"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                <Button type="submit">Save</Button>
                <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                  {endpoint.url}
                </span>
                {endpoint.enabled ? (
                  failing > 0 ? (
                    <Badge variant="run">{failing} failed in the last 20</Badge>
                  ) : (
                    <Badge variant="go">Receiving</Badge>
                  )
                ) : (
                  <Badge variant="paused">Paused</Badge>
                )}
                <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
                  Edit
                </Button>
              </>
            )}
          </div>

          <Field
            label="Signing secret"
            hint={
              rotated
                ? "New secret made. The old one keeps working for 24 hours."
                : "Check the RelayRunner-Signature header on each request with this secret."
            }
          >
            <div className="flex gap-2">
              <Input
                readOnly
                spellCheck={false}
                className="font-mono text-[13px]"
                value={shown ? endpoint.secret : `whsec_${"•".repeat(28)}`}
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={shown ? "Hide secret" : "Show secret"}
                onClick={() => setShown((s) => !s)}
              >
                {shown ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label="Copy secret"
                onClick={copy}
              >
                {copied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              </Button>
              <Button type="button" variant="outline" onClick={rotate}>
                <RotateCwIcon aria-hidden />
                Rotate
              </Button>
            </div>
          </Field>

          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
            <Button variant="outline" onClick={onTest}>
              <SendIcon aria-hidden />
              Send test event
            </Button>
            <Button
              variant="ghost"
              onClick={() => onChange({ ...endpoint, enabled: !endpoint.enabled })}
            >
              {endpoint.enabled ? "Pause" : "Resume"}
            </Button>
            <span className="ml-auto text-muted-foreground">
              {endpoint.enabled
                ? "While paused, jobs that name you go to the next provider in each runner order."
                : "Jobs that name you are going to the next provider in each runner order."}
            </span>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function EventsCard({
  endpoint,
  onChange,
}: {
  endpoint: Endpoint;
  onChange: (next: Endpoint) => void;
}) {
  const toggle = (id: EventId) =>
    onChange({
      ...endpoint,
      events: endpoint.events.includes(id)
        ? endpoint.events.filter((e) => e !== id)
        : [...endpoint.events, id],
    });
  return (
    <div className="grid gap-2">
      <h2 className="text-base font-medium">Events</h2>
      <Card className="gap-0 divide-y divide-border py-0">
        {EVENTS.map((event) => {
          const on = event.required || endpoint.events.includes(event.id);
          return (
            <label
              key={event.id}
              className={cn(
                "flex items-start gap-3 px-4 py-3 text-sm",
                !event.required && "cursor-pointer hover:bg-accent/40",
              )}
            >
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-[var(--color-go)]"
                checked={on}
                disabled={event.required}
                onChange={() => toggle(event.id)}
              />
              <span className="grid flex-1 gap-0.5">
                <span className="flex items-center gap-2">
                  <span className="font-mono text-[13px]">{event.id}</span>
                  {event.required && (
                    <span className="text-xs text-muted-foreground">Always sent</span>
                  )}
                </span>
                <span className="text-muted-foreground">{event.detail}</span>
              </span>
            </label>
          );
        })}
      </Card>
    </div>
  );
}

function StatusCell({ status, ms }: { status: number | null; ms: number | null }) {
  const ok = status !== null && status < 400;
  return (
    <span className="flex items-center gap-1.5">
      {ok ? (
        <span className="size-1.5 rounded-full bg-go" />
      ) : (
        <CircleAlertIcon aria-hidden className="size-3.5 text-destructive" />
      )}
      <span className="tabular-nums">{status ?? "No answer"}</span>
      {ms !== null && (
        <span className="text-muted-foreground tabular-nums">
          {ms >= 10_000 ? "timed out" : `${ms} ms`}
        </span>
      )}
    </span>
  );
}

function DeliveriesCard({
  deliveries,
  onOpen,
}: {
  deliveries: Delivery[];
  onOpen: (d: Delivery) => void;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex items-baseline justify-between">
        <h2 className="text-base font-medium">Recent deliveries</h2>
        <span className="text-sm text-muted-foreground">
          A failed runner.requested is retried once, then the job moves on
        </span>
      </div>
      <Card className="py-0">
        {deliveries.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-muted-foreground">
            No events sent yet. Send a test event to see one here.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Event</TableHead>
                <TableHead>Job</TableHead>
                <TableHead>Response</TableHead>
                <TableHead className="pr-4 text-right">Sent</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {deliveries.map((d) => (
                <TableRow key={d.id} className="cursor-pointer" onClick={() => onOpen(d)}>
                  <TableCell className="pl-4 font-mono text-[13px]">{d.event}</TableCell>
                  <TableCell className="text-muted-foreground">{d.job}</TableCell>
                  <TableCell>
                    <StatusCell status={d.status} ms={d.ms} />
                  </TableCell>
                  <TableCell className="pr-4 text-right text-muted-foreground">
                    {timeAgo(new Date(d.at).toISOString())}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function DeliveryDetail({ delivery, url }: { delivery: Delivery; url: string }) {
  const failed = delivery.status === null || delivery.status >= 400;
  return (
    <div className="grid gap-5 overflow-y-auto p-6 text-sm">
      <div className="grid gap-1">
        <SheetTitle className="font-mono text-base">{delivery.event}</SheetTitle>
        <SheetDescription>
          {delivery.job} · {new Date(delivery.at).toLocaleString()}
        </SheetDescription>
      </div>
      <div className="grid gap-1">
        <span className="text-muted-foreground">Sent to</span>
        <span className="font-mono text-[13px] break-all">POST {url}</span>
      </div>
      <div className="grid gap-1">
        <span className="text-muted-foreground">Response</span>
        <StatusCell status={delivery.status} ms={delivery.ms} />
        {failed && (
          <p className="text-muted-foreground">
            {delivery.ms && delivery.ms >= 10_000
              ? "Your service didn't answer within 10 seconds. RelayRunner retried once, then sent the job to the next provider in the workspace's runner order."
              : "RelayRunner retried once, then sent the job to the next provider in the workspace's runner order."}
          </p>
        )}
      </div>
      <div className="grid gap-2">
        <span className="text-muted-foreground">Body</span>
        <CodeBlock lang="json" wrap code={samplePayload(delivery)} />
      </div>
      <div>
        <Button variant="outline">
          <SendIcon aria-hidden />
          Send again
        </Button>
      </div>
    </div>
  );
}
