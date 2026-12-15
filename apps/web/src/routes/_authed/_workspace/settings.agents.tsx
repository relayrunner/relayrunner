import { SectionBoundary } from "@/components/error-boundary";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState, type FormEvent, type ReactNode } from "react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { CopyCommand } from "@/components/add-runner";
import { SKILLS_INSTALL } from "@/lib/route-repo";
import { DOCS_URL } from "@/components/site-footer";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  disconnectAgent,
  listAgents,
  setAgentChanges,
  trustAgentPlatform,
  type ConnectedAgent,
} from "@/lib/agents";
import { errorText } from "@/lib/api";
import { canManage } from "@/lib/roles";
import { cn } from "@/lib/utils";
import { formatDate } from "@/lib/time-zone";

export const Route = createFileRoute("/_authed/_workspace/settings/agents")({
  loader: () => listAgents(),
  component: AgentSettingsPage,
});

function AgentSettingsPage() {
  const { mcpUrl, agents } = Route.useLoaderData();
  const { current } = Route.useRouteContext();
  return (
    <section>
      <PageHeader className="max-w-3xl" title="Agents">
        Ask an AI agent about your runners, runs and usage. It reads only the workspaces you pick,
        and changes settings only where you allow it.{" "}
        <a
          href={`${DOCS_URL}/reference/mcp`}
          className="text-foreground underline underline-offset-2"
        >
          See what they can read
        </a>
        .
      </PageHeader>
      <div className="grid max-w-3xl gap-4">
        <ConnectGuide mcpUrl={mcpUrl} />
        <SectionBoundary>
          <SkillsCard />
        </SectionBoundary>
        {canManage(current.role) && (
          <SectionBoundary>
            <TrustPlatformCard />
          </SectionBoundary>
        )}
        {agents.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            You haven't connected an agent to this workspace.
          </p>
        ) : (
          agents.map((agent) => (
            <SectionBoundary key={agent.id}>
              <AgentCard agent={agent} />
            </SectionBoundary>
          ))
        )}
      </div>
    </section>
  );
}

// How to add the server in the agents people use most. Every client signs in the same way: it opens
// this dashboard to sign in, pick workspaces and approve.
const CLIENTS: { name: string; steps: (url: string) => ReactNode }[] = [
  {
    name: "Claude Code",
    steps: (url) => (
      <>
        <Step>Add the server, then run /mcp in Claude Code to sign in.</Step>
        <CopyCommand command={`claude mcp add --transport http relayrunner ${url}`} />
      </>
    ),
  },
  {
    name: "Claude",
    steps: (url) => (
      <>
        <Step>
          In Claude, open Settings, then Connectors, and choose Add custom connector. Name it
          RelayRunner and paste this URL, then choose Connect.
        </Step>
        <CopyCommand command={url} prompt={false} />
      </>
    ),
  },
  {
    name: "Cursor",
    steps: (url) => (
      <>
        <Step>
          Add this to ~/.cursor/mcp.json, then choose Connect next to RelayRunner in Cursor's MCP
          settings.
        </Step>
        <CopyCommand
          command={JSON.stringify({ mcpServers: { relayrunner: { url } } })}
          prompt={false}
        />
      </>
    ),
  },
  {
    name: "VS Code",
    steps: (url) => (
      <>
        <Step>Add the server, then start it from the MCP Servers list to sign in.</Step>
        <CopyCommand
          command={`code --add-mcp '${JSON.stringify({ name: "relayrunner", type: "http", url })}'`}
        />
      </>
    ),
  },
  {
    name: "Other",
    steps: (url) => (
      <>
        <Step>
          Add this URL as a remote MCP server (streamable HTTP). The agent signs in with OAuth, so
          there's no key to paste.
        </Step>
        <CopyCommand command={url} prompt={false} />
      </>
    ),
  },
];

function Step({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function ConnectGuide({ mcpUrl }: { mcpUrl: string }) {
  const [picked, setPicked] = useState(CLIENTS[0]!);
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Connect an agent</CardTitle>
        <CardDescription>Pick your agent and follow the step.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 px-4">
        <div role="tablist" aria-label="Agent" className="flex flex-wrap gap-1 border-b">
          {CLIENTS.map((client) => (
            <button
              key={client.name}
              type="button"
              role="tab"
              aria-selected={client === picked}
              onClick={() => setPicked(client)}
              className={cn(
                "-mb-px border-b-2 px-2.5 py-1.5 text-sm transition-colors",
                client === picked
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {client.name}
            </button>
          ))}
        </div>
        <div role="tabpanel" className="grid gap-2">
          {picked.steps(mcpUrl)}
        </div>
      </CardContent>
    </Card>
  );
}

// Agents that run on their own, such as on Claude Managed Agents, sign in with a short-lived grant
// their platform signs (workload authorization grants). Trusting the platform's issuer lets them in
// as the person who adds it, in this workspace.
function TrustPlatformCard() {
  const router = useRouter();
  const [issuer, setIssuer] = useState("");
  const [name, setName] = useState("");
  const [agentIds, setAgentIds] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const ids = agentIds.split(/[\s,]+/).filter(Boolean);
      await trustAgentPlatform({
        issuer: issuer.trim(),
        ...(name.trim() && { name: name.trim() }),
        ...(ids.length > 0 && { agentIds: ids }),
      });
      setIssuer("");
      setName("");
      setAgentIds("");
      await router.invalidate();
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Trust an agent platform</CardTitle>
        <CardDescription>
          Let agents that run on their own, such as on Claude Managed Agents, sign in without you.
          They read this workspace as you, and change settings only if you allow it below.{" "}
          <a
            href={`${DOCS_URL}/reference/mcp#agents-that-run-on-their-own`}
            className="text-foreground underline underline-offset-2"
          >
            How it works
          </a>
        </CardDescription>
      </CardHeader>
      <CardContent className="px-4">
        <form className="grid gap-3" onSubmit={(event) => void submit(event)}>
          <Field label="Issuer URL" hint="Copy it from your agent platform's settings.">
            <Input
              required
              type="url"
              placeholder="https://identity.anthropic.com/issuers/…"
              value={issuer}
              onChange={(e) => setIssuer(e.target.value)}
            />
          </Field>
          <Field label="Name" hint="How it shows here and in Activity.">
            <Input
              placeholder="Claude Managed Agents"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="Agent IDs" hint="Leave empty to let every agent from this issuer in.">
            <Input
              placeholder="agent_011…"
              value={agentIds}
              onChange={(e) => setAgentIds(e.target.value)}
            />
          </Field>
          <div className="flex items-center gap-3">
            <Button type="submit" size="sm" disabled={pending || !issuer.trim()}>
              {pending ? "Adding…" : "Add platform"}
            </Button>
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// The skills teach an agent the CLI, routing a repo's jobs and the MCP tools (skills/ at the repo root).
function SkillsCard() {
  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">Install the skills</CardTitle>
        <CardDescription>
          Teach your agent to set up machines, route a repo's jobs and read your CI. Works with
          Claude Code, Codex, Cursor and most other agents.{" "}
          <a
            href={`${DOCS_URL}/get-started/agents#install-the-skills`}
            className="text-foreground underline underline-offset-2"
          >
            What each skill does
          </a>
        </CardDescription>
      </CardHeader>
      <CardContent className="px-4">
        <CopyCommand command={SKILLS_INSTALL} />
      </CardContent>
    </Card>
  );
}

function AgentCard({ agent }: { agent: ConnectedAgent }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disconnect() {
    setError(null);
    setPending(true);
    try {
      await disconnectAgent(agent.id);
      await router.invalidate();
    } catch {
      setError("Couldn't disconnect it. Try again.");
      setPending(false);
    }
  }

  return (
    <Card className="py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-sm">{agent.clientName || "Unnamed agent"}</CardTitle>
        <CardDescription>
          {agent.platform ? "Added" : "Connected"} {formatDate(agent.connectedAt)}
          {agent.clientUri && <> · {agent.clientUri}</>}
          {agent.platform && (
            <span className="block break-all">
              {agent.platform.issuer} · ID {agent.platform.id}
            </span>
          )}
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => void disconnect()}>
            {pending ? "Disconnecting…" : "Disconnect"}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="px-4">
        <AllowChanges agent={agent} />
      </CardContent>
      {error && <p className="px-4 text-sm text-destructive">{error}</p>}
    </Card>
  );
}

// Lets the agent make the changes its person can make here: the runner order, sizes, retries, AI
// and pausing. The API checks each change as it would for the dashboard. Each change asks the
// person in the chat first unless they turn that off, for an agent that runs where nobody can
// answer, such as a cloud session.
function AllowChanges({ agent }: { agent: ConnectedAgent }) {
  const [enabled, setEnabled] = useState(agent.canWrite);
  const [askFirst, setAskFirst] = useState(agent.askFirst);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(change: { enabled?: boolean; askFirst?: boolean }) {
    const before = { enabled, askFirst };
    if (change.enabled !== undefined) setEnabled(change.enabled);
    if (change.askFirst !== undefined) setAskFirst(change.askFirst);
    setPending(true);
    setError(null);
    try {
      await setAgentChanges(agent.id, change);
    } catch (caught) {
      setEnabled(before.enabled);
      setAskFirst(before.askFirst);
      setError(errorText(caught));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid gap-3">
      <AgentCheckbox
        checked={enabled}
        disabled={pending}
        onChange={(next) => void save({ enabled: next })}
        title="Allow changes"
      >
        Make the changes you can make here, such as the runner order, job sizes and retries, or
        pausing machines. Each change shows in Activity.
      </AgentCheckbox>
      {enabled && (
        <AgentCheckbox
          className="ml-7"
          checked={askFirst}
          disabled={pending}
          onChange={(next) => void save({ askFirst: next })}
          title="Ask before each change"
        >
          Ask you in the chat first, where the app can. Turn this off for an agent in a cloud or
          background session, where nobody can answer.
        </AgentCheckbox>
      )}
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

function AgentCheckbox({
  checked,
  disabled,
  onChange,
  title,
  className,
  children,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label
      className={cn("flex cursor-pointer gap-3 text-sm has-disabled:cursor-default", className)}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-[var(--color-go)]"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="grid gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-muted-foreground">{children}</span>
      </span>
    </label>
  );
}
