import { PRICE_FILE_PATH } from "@relayrunner/providers";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  LoaderCircleIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { CodeBlock } from "@/components/code-block";
import { PageHeader } from "@/components/page-header";
import { DOCS_URL } from "@/components/site-footer";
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
import {
  HELD,
  PRICE_URL,
  PRICES,
  priceFileExample,
  READS,
} from "@/features/provider-console/sample";
import {
  type PageState,
  StateToggle,
  validateState,
} from "@/features/provider-console/state-toggle";
import { timeAgo } from "@/lib/activity";

// PROTOTYPE: prices come only from a file the provider publishes on its own domain. Reading it is
// also how RelayRunner checks the team speaks for that domain, so the URL is the verification.
export const Route = createFileRoute("/_authed/_workspace/provider/pricing")({
  validateSearch: validateState,
  component: PricingPage,
});

// Keyed by state, so flipping the prototype toggle starts the page over.
function PricingPage() {
  const { state } = Route.useSearch();
  const page = state ?? "ready";
  return <Pricing key={page} state={page} />;
}

type Read = "idle" | "reading" | "ok" | "error";

function Pricing({ state }: { state: PageState }) {
  const navigate = useNavigate();
  const fresh = state === "new";
  const [url, setUrl] = useState(fresh ? "" : PRICE_URL);
  const [saved, setSaved] = useState(fresh ? "" : PRICE_URL);
  const [read, setRead] = useState<Read>(fresh ? "idle" : "ok");
  const host = safeHost(saved);

  function submit(event: FormEvent) {
    event.preventDefault();
    setSaved(url);
    setRead("reading");
    // The prototype "reads" any URL on the well-known path and fails anything else.
    setTimeout(() => {
      const ok = url.endsWith(PRICE_FILE_PATH);
      setRead(ok ? "ok" : "error");
      // The first good read sets the page up.
      if (ok && fresh) void navigate({ to: ".", search: {}, replace: true });
    }, 1200);
  }

  return (
    <section className="max-w-3xl">
      <PageHeader title="Pricing" action={<StateToggle state={state} />}>
        Publish your prices as a file on your own site. RelayRunner reads it every day and uses it
        to show what a job costs on your runners and to compare you with other providers.
      </PageHeader>

      <div className="grid gap-8">
        <div className="grid gap-2">
          <h2 className="text-base font-medium">Price file</h2>
          <Card className="py-4">
            <CardContent className="grid gap-4 px-4 text-sm">
              <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
                <Input
                  type="url"
                  spellCheck={false}
                  className="min-w-0 flex-1 font-mono text-[13px]"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={`https://example.com${PRICE_FILE_PATH}`}
                />
                <Button
                  type="submit"
                  variant={fresh ? "default" : "outline"}
                  disabled={read === "reading" || !url}
                >
                  {fresh ? "Read file" : url === saved ? "Read now" : "Save and read"}
                </Button>
              </form>
              <ReadStatus read={read} host={host} />
              <a
                href={`${DOCS_URL}/providers/publish-prices`}
                className="inline-flex w-fit items-center gap-0.5 text-go hover:text-go-hover"
              >
                How to publish a price file
                <ArrowUpRightIcon aria-hidden className="size-3" />
              </a>
            </CardContent>
          </Card>
        </div>

        {!fresh && (
          <>
            <div className="grid gap-2">
              <div className="flex items-baseline justify-between">
                <h2 className="text-base font-medium">Prices in use</h2>
                <span className="text-sm text-muted-foreground">
                  Per minute, from the last read
                </span>
              </div>
              <Card className="py-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Rate</TableHead>
                      <TableHead>Charged per</TableHead>
                      <TableHead className="pr-4 text-right">USD a minute</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {PRICES.map((row) => (
                      <TableRow key={row.rate}>
                        <TableCell className="pl-4 font-mono text-[13px]">{row.rate}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {row.per === "vcpu" ? "vCPU" : "Runner"}
                        </TableCell>
                        <TableCell className="pr-4 text-right tabular-nums">${row.usd}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            </div>

            {HELD.length > 0 && (
              <div className="grid gap-2 text-sm">
                <h2 className="text-base font-medium">Waiting for review</h2>
                <p className="text-muted-foreground">
                  A change of 2x or more waits for someone at RelayRunner to look, usually within a
                  day. Until then the old price stays in use.
                </p>
                <Card className="gap-0 divide-y divide-border py-0">
                  {HELD.map((held) => (
                    <div
                      key={held.rate}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
                    >
                      <span className="font-mono text-[13px]">{held.rate}</span>
                      <span className="tabular-nums text-muted-foreground">
                        ${held.was} → <span className="text-foreground">${held.usd}</span>
                      </span>
                      <span className="text-muted-foreground">from {held.from}</span>
                      <Badge variant="run" className="ml-auto">
                        In review
                      </Badge>
                    </div>
                  ))}
                </Card>
              </div>
            )}

            <div className="grid gap-2 text-sm">
              <h2 className="text-base font-medium">Recent reads</h2>
              <ul className="grid gap-1.5">
                {READS.map((r) => (
                  <li key={r.at} className="flex items-center gap-2">
                    {r.ok ? (
                      <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-go" />
                    ) : (
                      <CircleAlertIcon aria-hidden className="size-4 shrink-0 text-destructive" />
                    )}
                    <span className="w-24 shrink-0 text-muted-foreground">
                      {timeAgo(new Date(r.at).toISOString())}
                    </span>
                    <span>{r.note}</span>
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}

        {fresh && (
          <div className="grid gap-2 text-sm">
            <h2 className="text-base font-medium">File format</h2>
            <p className="text-muted-foreground">
              Serve it at <span className="font-mono text-[13px]">{PRICE_FILE_PATH}</span> on the
              domain your customers know you by. Add a <span className="font-mono">from</span> day
              to announce a change ahead of time.
            </p>
            <CodeBlock lang="json" code={priceFileExample(PRICES)} />
          </div>
        )}
      </div>
    </section>
  );
}

function ReadStatus({ read, host }: { read: Read; host: string | null }) {
  if (read === "idle")
    return (
      <p className="text-muted-foreground">
        Reading the file also verifies your domain, so it needs to be on the domain your customers
        know you by.
      </p>
    );
  if (read === "reading")
    return (
      <p className="flex items-center gap-1.5 text-muted-foreground">
        <LoaderCircleIcon aria-hidden className="size-4 animate-spin" />
        Reading the file…
      </p>
    );
  if (read === "error")
    return (
      <p className="flex items-start gap-1.5 text-destructive">
        <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>
          Couldn't read a price file there. It needs to be served at {PRICE_FILE_PATH} and match the
          format below. Prices stay as they were until a read works.
        </span>
      </p>
    );
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
      <span className="flex items-center gap-1.5">
        <ShieldCheckIcon aria-hidden className="size-4 shrink-0 text-go" />
        {host} verified
      </span>
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <CircleCheckIcon aria-hidden className="size-4 shrink-0 text-go" />
        Read {read === "ok" ? "3 hours ago" : ""}, {PRICES.length} prices
      </span>
    </div>
  );
}

function safeHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
