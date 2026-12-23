import {
  type AgentId,
  agentById,
  agentIds,
  agentName,
  isAgentLogin,
  type RunAgent,
} from "@relayrunner/api-types";
import { GitCommitHorizontalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/workspace-menu";
import { authDisabled } from "@/lib/auth-client";
import { cn } from "@/lib/utils";

/** A commit's short sha, as GitHub shows it. */
export const shortSha = (sha: string) => sha.slice(0, 7);

/** A GitHub account's small avatar and its name, the login unless `name` is given. */
export function GithubUser({
  login,
  name = login,
  nameClassName,
}: {
  login: string;
  name?: string;
  nameClassName?: string;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <UserAvatar
        user={{ name, image: githubAvatar(login) }}
        className="size-4 border-0 text-[8px]"
      />
      <span className={cn("truncate", nameClassName)}>{name}</span>
    </span>
  );
}

// The people in sample data have no GitHub account, and a stranger may own the name: show initials.
const githubAvatar = (login: string) =>
  authDisabled ? null : `https://github.com/${encodeURIComponent(login)}.png?size=32`;

const AVATAR = "size-4 shrink-0 rounded-full text-[8px]";

/**
 * A coding agent's small avatar, the one GitHub shows for it. On white, since some are a dark logo
 * on a clear background. Faded and dashed when only a branch name suggests it.
 */
const AgentAvatar = ({ id, likely, z }: { id: AgentId; likely: boolean; z?: number }) => (
  <span
    className="relative flex shrink-0 rounded-full"
    style={z === undefined ? undefined : { zIndex: z }}
  >
    <UserAvatar
      user={{ name: agentName(id), image: agentById(id)?.avatar }}
      className={cn(
        AVATAR,
        "border-black/10 bg-white",
        likely && "opacity-60 outline-1 outline-muted-foreground outline-dashed",
      )}
    />
  </span>
);

/** A person's small avatar from GitHub. */
const PersonAvatar = ({ login, className }: { login: string; className?: string }) => (
  <UserAvatar
    user={{ name: login, image: githubAvatar(login) }}
    className={cn(AVATAR, "border-0", className)}
  />
);

/** One line of a byline's hover: an avatar, a name and what they did. */
const TipLine = ({ avatar, name, role }: { avatar: ReactNode; name: string; role: string }) => (
  <span className="flex items-center gap-2">
    {avatar}
    {name}
    <span className="ml-auto pl-4 opacity-70">{role}</span>
  </span>
);

/**
 * Who made a run or pull request: the person's avatar with any coding agents tucked behind it, and
 * the person's name. Hovering lists each. With only agents (an agent's own account started it, or
 * no person is known), the agents and the first one's name.
 */
export function Byline({
  login,
  agent,
  nameClassName,
}: {
  login: string | null;
  agent?: RunAgent | null;
  nameClassName?: string;
}) {
  const agents = agentIds(agent ?? null);
  const person = login && !(agents.length && isAgentLogin(login)) ? login : null;
  if (!agents.length)
    return person ? <GithubUser login={person} nameClassName={nameClassName} /> : null;
  const likely = agent?.likely ?? false;
  const role = likely ? "Likely, from its branch name" : person ? "Co-author" : "Author";
  const name = person ?? agentName(agents[0]!);
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="flex shrink-0 items-center [&>*]:ring-[1.5px] [&>*]:ring-card [&>*+*]:-ml-1">
              {person && <PersonAvatar login={person} className="relative z-10" />}
              {/* Each one over the next, the person over them all. */}
              {agents.map((id, i) => (
                <AgentAvatar key={id} id={id} likely={likely} z={agents.length - i} />
              ))}
            </span>
            <span className={cn("truncate", nameClassName)}>{name}</span>
          </span>
        </TooltipTrigger>
        <TooltipContent className="grid min-w-44 gap-1 py-2">
          {person && (
            <TipLine avatar={<PersonAvatar login={person} />} name={person} role="Author" />
          )}
          {agents.map((id) => (
            <TipLine
              key={id}
              avatar={<AgentAvatar id={id} likely={likely} />}
              name={agentName(id)}
              role={role}
            />
          ))}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/**
 * Who started a run, with any coding agents behind it, and its short commit, under a run or job's
 * name. With `repository`, the commit links to GitHub, for places that aren't already inside a
 * link. Nothing for runs from before either was stored.
 */
export function CommitBy({
  actor,
  agent,
  sha,
  repository,
  className,
}: {
  actor: string | null;
  /** The coding agents behind the commit, tucked behind who started it. */
  agent?: RunAgent | null;
  sha: string | null;
  repository?: string;
  className?: string;
}) {
  if (!actor && !agent && !sha) return null;
  const commit = sha && (
    <>
      <GitCommitHorizontalIcon aria-hidden className="size-3.5 shrink-0" />
      <span className="font-mono">{shortSha(sha)}</span>
    </>
  );
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-x-2.5", className)}>
      <Byline login={actor} agent={agent} />
      {commit &&
        (repository ? (
          <a
            href={`https://github.com/${repository}/commit/${sha}`}
            target="_blank"
            rel="noreferrer"
            title="Open the commit on GitHub"
            className="inline-flex shrink-0 items-center gap-1 underline-offset-4 hover:text-foreground hover:underline"
          >
            {commit}
          </a>
        ) : (
          <span className="inline-flex shrink-0 items-center gap-1">{commit}</span>
        ))}
    </span>
  );
}
