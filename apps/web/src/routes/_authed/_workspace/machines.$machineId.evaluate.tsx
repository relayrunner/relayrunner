// Benchmark one of your own machines: run one workflow on it five times and compare with how it
// runs today, like evaluating a provider (apps/api/src/reports/evaluations.ts, MACHINE). Without
// `?id` it picks the workflow; with one it shows that benchmark's runs, then the comparison. The
// Runners page's machine menu links here, for the machine's owner.
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeftIcon } from "lucide-react";
import { PageNotFound } from "@/components/page-message";
import { requireFlagRoute } from "@/lib/flags";
import { getEvaluableMachines, MACHINE } from "@/lib/machine-evaluations";
import { usePageTitle } from "@/lib/page-title";
import { canManage } from "@/lib/roles";
import { EvaluateHeader, EvaluationView } from "@/features/evaluations/evaluation-view";
import { Choose } from "@/features/evaluations/setup";
import { usePolled } from "@/features/evaluations/shared";

type BenchmarkSearch = { id?: string };

export const Route = createFileRoute("/_authed/_workspace/machines/$machineId/evaluate")({
  beforeLoad: requireFlagRoute("machine-benchmarks"),
  validateSearch: (search: Record<string, unknown>): BenchmarkSearch => ({
    id: typeof search.id === "string" && search.id ? search.id : undefined,
  }),
  component: BenchmarkPage,
});

function BenchmarkPage() {
  const { machineId } = Route.useParams();
  const { id } = Route.useSearch();
  const { current } = Route.useRouteContext();
  const editable = canManage(current.role);
  // Polled, so the page sees the machine come online or get unpaused.
  const machines = usePolled(getEvaluableMachines, !id, []);
  const machine = machines.value?.find((m) => m.id === machineId);
  usePageTitle(machine ? `Benchmark ${machine.name}` : "Benchmark your machine");
  const back = (
    <Link
      to="/runners"
      className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeftIcon aria-hidden className="size-4" />
      Runners
    </Link>
  );
  if (id)
    return (
      <section className="grid max-w-5xl gap-8">
        {back}
        <EvaluationView key={id} id={id} provider={MACHINE} editable={editable} />
      </section>
    );
  if (machines.value === undefined)
    return (
      <section className="grid max-w-5xl gap-8">
        {back}
        <p
          className={machines.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
        >
          {machines.error ?? "Loading…"}
        </p>
      </section>
    );
  // Someone else's machine, or one that's gone: only the owner benchmarks a machine.
  if (!machine) return <PageNotFound />;
  return (
    <section className="grid max-w-5xl gap-8">
      {back}
      <EvaluateHeader provider={MACHINE} machineName={machine.name} />
      <Choose provider={MACHINE} editable={editable} machine={machine} />
    </section>
  );
}
