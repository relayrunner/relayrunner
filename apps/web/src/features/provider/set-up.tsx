// A provider page before any job has run there: a way to pay for it, a step in the Router and a
// relay job, each checked off once it's there.
import { providerPlans } from "@relayrunner/providers";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon } from "lucide-react";
import { CodeBlock } from "@/components/code-block";
import { Button } from "@/components/ui/button";
import { providerInfo } from "@/lib/provider-catalog";
import { Mark } from "./connection";
import type { Fact } from "./facts";

/** A job routed through RelayRunner's reusable relay workflow, as in the getting-started docs. */
const relayYaml = (os: string) =>
  [
    "jobs:",
    "  relay:",
    "    uses: relayrunner/actions/.github/workflows/relay.yml@v1",
    "    with:",
    `      os: ${os}`,
    "",
    "  test:",
    "    needs: relay",
    "    runs-on: ${{ needs.relay.outputs.runner }}",
  ].join("\n");

export function SetUp({
  provider,
  os,
  facts,
  manager,
  onManage,
}: {
  provider: string;
  os: string;
  facts: Fact[];
  /** An owner or admin, who can connect it. */
  manager: boolean;
  onManage: () => void;
}) {
  const router = facts.find((fact) => fact.key === "router");
  if (!router) return null;
  const { name, setup } = providerInfo(provider);
  const ways = facts.filter(
    ({ key }) => key === "subscription" || key === "byok" || key === "balance",
  );
  const paid = ways.filter((fact) => fact.done);
  const connectUrl = providerPlans(provider)?.connectUrl;
  const subscription = ways.some((fact) => fact.key === "subscription");
  const steps = [
    // RelayRunner's own account runs some, with nothing to connect.
    ...(ways.length
      ? [
          {
            title: paid.length ? `${name} is connected` : `Connect ${name}`,
            done: paid.length > 0,
            body: paid.length ? (
              <p className="text-muted-foreground">
                {paid
                  .map((fact) => (fact.key === "balance" ? `${fact.value} balance` : fact.label))
                  .join(" and ")}
              </p>
            ) : (
              <>
                {subscription && setup && <p className="text-muted-foreground">{setup}</p>}
                {subscription && connectUrl ? (
                  <Button asChild size="sm" className="w-fit">
                    <a href={connectUrl} target="_blank" rel="noreferrer">
                      Connect
                      <ArrowUpRightIcon aria-hidden className="size-3.5" />
                    </a>
                  </Button>
                ) : (
                  manager &&
                  !subscription && (
                    <Button size="sm" className="w-fit" onClick={onManage}>
                      Connect
                    </Button>
                  )
                )}
              </>
            ),
          },
        ]
      : []),
    {
      title: router.done ? "In your runner order" : "Add it to your runner order",
      done: router.done,
      body: router.done ? (
        <p className="text-muted-foreground">{router.value}</p>
      ) : (
        <Button
          asChild
          size="sm"
          variant={paid.length || !ways.length ? "default" : "outline"}
          className="w-fit"
        >
          <Link to="/router">Open Router</Link>
        </Button>
      ),
    },
    {
      title: "Put a relay job in front of a job",
      done: false,
      body: <CodeBlock code={relayYaml(os)} lang="yaml" wrap fontSize={12} />,
    },
  ];
  return (
    <ol className="grid divide-y rounded-xl border bg-card text-sm">
      {steps.map((step) => (
        <li key={step.title} className="flex min-w-0 gap-3 p-4">
          <span className="mt-0.5">
            <Mark done={step.done} />
          </span>
          <div className="grid min-w-0 flex-1 content-start gap-2.5">
            <span className="font-medium">{step.title}</span>
            {step.body}
          </div>
        </li>
      ))}
    </ol>
  );
}
