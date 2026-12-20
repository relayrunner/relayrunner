import { createFileRoute } from "@tanstack/react-router";
import { RotateCwIcon } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { PageHeader } from "@/components/page-header";
import { DOCS_URL } from "@/components/site-footer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { type Notice, NoticeLine } from "@/features/provider-console/actions";
import { errorText } from "@/lib/api";
import { getProviderApi, type ProviderApiSettings, saveProviderApi } from "@/lib/provider-account";
import { canManage } from "@/lib/roles";

// How RelayRunner calls the provider's API (apps/api/src/providers/compute/): the key the provider
// issued RelayRunner and, for a provider that implements the Provider API, its base URL, saved
// through <console>/api. A provider with its own adapter only saves the key.
export const Route = createFileRoute("/_authed/_workspace/provider/$provider/api")({
  loader: ({ context }): Promise<ProviderApiSettings> => getProviderApi(context.consoleApi),
  // Another provider's console starts fresh, rather than keeping the last one's form.
  remountDeps: ({ params }) => params,
  component: ApiPage,
});

function ApiPage() {
  return (
    <section className="max-w-4xl">
      <PageHeader title="API">
        RelayRunner calls your API to start runners for its users, and reads what each one used.
      </PageHeader>
      <ConnectionSection />
    </section>
  );
}

function ConnectionSection() {
  const { consoleApi, current, operatorConsole } = Route.useRouteContext();
  const { provider } = Route.useParams();
  const manager = operatorConsole || canManage(current.role);
  const [saved, setSaved] = useState<ProviderApiSettings>(Route.useLoaderData());
  const [baseUrl, setBaseUrl] = useState(saved.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  // With no key saved yet, or once Replace is pressed, the key box takes a new one.
  const [replacing, setReplacing] = useState(!saved.keyHint);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const spec = saved.kind === "api";
  const changed = (spec && baseUrl.trim() !== (saved.baseUrl ?? "")) || apiKey.trim() !== "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setNotice(null);
    try {
      const next = await saveProviderApi(consoleApi, {
        ...(spec && { baseUrl: baseUrl.trim() }),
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
            <ModeRow kind={saved.kind} provider={provider} />
            {spec && (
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
            )}
            <Field
              label="API key for RelayRunner"
              hint={
                spec
                  ? "Issue a key on your side for RelayRunner's partner account. RelayRunner sends it as a bearer token on every call, and you bill that account. It can't be read back once saved."
                  : "Issue a key on your side for RelayRunner's partner account. Your adapter in RelayRunner's provider catalog sends it to your API on every call, and you bill that account. It can't be read back once saved."
              }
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

// Which path the provider's catalog folder (providers/catalog/<id>/adapter.ts) puts it on.
const CATALOG = "https://github.com/relayrunner/relayrunner/tree/main/providers/catalog";

function ModeRow({ kind, provider }: { kind: ProviderApiSettings["kind"]; provider: string }) {
  return (
    <div className="grid gap-1.5">
      <span className="font-medium">Mode</span>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{kind === "api" ? "Provider API" : "Adapter"}</Badge>
        {kind === "adapter" ? (
          <a
            href={`${CATALOG}/${provider}/adapter.ts`}
            target="_blank"
            rel="noreferrer"
            className="font-mono text-[13px] text-muted-foreground underline-offset-4 hover:underline"
          >
            providers/catalog/{provider}/adapter.ts
          </a>
        ) : (
          <a
            href={`${DOCS_URL}/providers/provider-api`}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground underline-offset-4 hover:underline"
          >
            Read the spec
          </a>
        )}
      </div>
    </div>
  );
}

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
