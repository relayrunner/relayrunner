import { createFileRoute } from "@tanstack/react-router";
import { AiSwitchCard } from "@/components/ai-switch";
import { DeleteWorkspaceCard } from "@/components/delete-workspace";
import { SettingsDetail } from "@/components/settings-detail";
import { PageHeader } from "@/components/page-header";
import { WorkspaceMark } from "@/components/workspace-menu";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getWorkspaceAi } from "@/lib/ai";
import { canManage } from "@/lib/roles";
import { formatDate } from "@/lib/time-zone";

export const Route = createFileRoute("/_authed/_workspace/settings/general")({
  loader: ({ context }) => getWorkspaceAi(context.current.workspace.id),
  component: GeneralSettingsPage,
});

function GeneralSettingsPage() {
  const { current } = Route.useRouteContext();
  const { workspace, role } = current;
  const ai = Route.useLoaderData();

  return (
    <section>
      <PageHeader title="General">
        Your workspace is one GitHub account with the RelayRunner App installed. Its name and logo
        come from GitHub.
      </PageHeader>
      <div className="grid grid-cols-1 gap-4">
        <Card className="py-4">
          <CardHeader className="px-4">
            <CardTitle className="flex items-center gap-2.5 text-sm wrap-anywhere">
              <WorkspaceMark
                name={workspace.name}
                logo={workspace.logo}
                className="size-6 text-xs"
              />
              {workspace.name}
            </CardTitle>
          </CardHeader>
          <CardContent className="px-4">
            <dl className="grid gap-2 text-sm">
              <SettingsDetail label="Slug">
                <span className="font-mono">{workspace.slug}</span>
              </SettingsDetail>
              <SettingsDetail label="Your role">
                <span className="capitalize">{role}</span>
              </SettingsDetail>
              <SettingsDetail label="Created">{formatDate(workspace.createdAt)}</SettingsDetail>
            </dl>
          </CardContent>
        </Card>
        <AiSwitchCard {...ai} workspaceId={workspace.id} manager={canManage(role)} />
        {role === "owner" && <DeleteWorkspaceCard workspace={workspace} />}
      </div>
    </section>
  );
}
