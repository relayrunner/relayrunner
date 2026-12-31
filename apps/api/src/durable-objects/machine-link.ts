import { AppObject } from "./app-object.ts";
import { and, eq, inArray } from "drizzle-orm";
import type { DisconnectReason } from "@relayrunner/activity";
import { recordMachineEvent } from "../reports/activity.ts";
import { createDb, schema } from "../db/index.ts";
import {
  encodeMessage,
  PROTOCOL_VERSION,
  type JobMessage,
  type QueueEntry,
  type Skip,
} from "@relayrunner/machine-protocol";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { deleteRunner, runnerBusy, runnerOnline, type RunnerScope } from "../github/runners-api.ts";
import { workflowJobRunner } from "../github/actions-api.ts";
import { isUninstalled, installationRunnerScope } from "../github/installations.ts";
import { setJobUsage } from "../ingest/jobs.ts";
import { runJob } from "../reports/run-job.ts";
import { mintMachineRunner, registeredRunner, runnerName } from "../routing/machine-runner.ts";
import { originFromJson, type RequestOrigin } from "../machines/device-origin.ts";
import { sendEmail } from "../email.ts";
import {
  helloChanged,
  helloColumns,
  issuePendingToken,
  pausedByName,
  promotePendingToken,
  recordMacAppFirstUse,
} from "../machines/machines.ts";
import {
  placeNow,
  ROUTE_TTL_MS,
  takeHold,
  type MachineHold,
  type Route,
} from "../routing/routing.ts";
import { jobStillQueued, LOST_GRACE_MS } from "../routing/stranded-jobs.ts";
import { annotate, traced } from "../tracing.ts";
import {
  CLOSE,
  handleFrame,
  HEARTBEAT_TIMEOUT_MS,
  isStale,
  isTakeover,
  MACHINE_ID_HEADER,
  MACHINE_ORIGIN_HEADER,
  newSession,
  OFFLINE,
  statusOf,
  type MachineStatus,
  type SessionState,
} from "./machine-session.ts";
import { log } from "../log.ts";

// "wrong_place": the machine reconnected without the place the job was routed to (placeNow).
export type RunResult = "sent" | "already_sent" | "offline" | "wrong_place";

// What a workspace's Router says when it skips this machine; the name is read when sent.
export type StoredSkip = Omit<Skip, "workspace">;

// What MachineLink keeps for a route it hands to the machine, until the machine says the job is
// over. Its presence stops a redelivered webhook from minting a second runner.
interface SentRoute {
  workspaceId: string;
  // The job it was sent for. A re-run routed again on the same route is another job.
  jobId?: number;
  // When the Router gave the job this machine (Route.createdAt), so handing it back can't undo a
  // later pick.
  routedAt?: number;
  // Set while the job's runner is registered with GitHub, before anything goes to the CLI. A restart
  // leaves it behind, and `name` finds what GitHub registered by then (recover).
  registering?: {
    // Also tells this registration apart from a later one on the route.
    at: number;
    machineId: string;
    installationId: number;
    repo: string;
    name: string;
  };
  // Unset while the runner is being registered. Stored with `runner` just before the job is sent.
  sentAt?: number;
  // The job's runner and where it's registered, so a job that never reached it can go elsewhere
  // (src/routing/stranded-jobs.ts). Missing from routes sent before this was kept.
  runner?: {
    machineId: string;
    installationId: number;
    repo: string;
    id: number;
    scope: RunnerScope;
  };
  // When to check that the job reached its runner. Set until the send is confirmed, so a restart
  // before that is noticed, and again when the machine drops (watchSent).
  checkAt?: number;
  // When to check that the runner got the job, set when it's sent (checkClaim). Unset once it did, or
  // once the runner was removed because the job went elsewhere.
  claimAt?: number;
  // The job is going back to the Router (recover), which may send it here again before it answers.
  // Kept until it answers, so a restart hands the job back again.
  returning?: boolean;
  // The machine said the runner is over (finished or failed), so it can't take the job.
  runnerGone?: boolean;
  // The runner should stop, but the machine hasn't said it has: GitHub said the job is over
  // (jobEnded), or another runner took the job (checkClaim).
  ended?: boolean;
}

const SENT_KEY = "sent:";
// When a job was handed over, for how long it's kept and checked.
const handedAt = (sent: SentRoute) => sent.sentAt ?? sent.registering?.at;
// Set once the machine is removed (revoke), for good: a job sent to it that hasn't started goes
// elsewhere even while its runner is connected to GitHub.
const REVOKED_KEY = "revoked";
// One per route whose job went elsewhere because its runner here wasn't connected to GitHub
// (recover). A runner like that can hang and hold its slot, so the CLI is told to stop it. Kept
// until the machine says the runner is over, or the same job is sent here again.
const GONE_KEY = "gone:";
interface GoneRunner {
  at: number;
  // When the CLI was last told, if it was.
  toldAt?: number;
}
// How long the CLI gets to stop such a runner before the same job may come here again. It stops one
// a minute after it's told, and names the job only by its route, so two at once would be mixed up.
// A CLI that restarted has no such runner and never answers.
export const STOP_WAIT_MS = 2 * 60_000;
// How long a runner the machine started gets to connect to GitHub before its job goes elsewhere.
// Long, because a job ends after three such tries (MAX_REQUEUES), and an outage at GitHub can keep
// every runner from connecting for a while.
export const CONNECT_WITHIN_MS = 20 * 60_000;
// How often to ask GitHub whether a runner the machine started got its job. A job that went
// elsewhere first (a takeover, a cancel, another runner on the label) leaves the runner, and on an
// isolated Mac its VM, waiting for a job forever and holding the slot (checkClaim).
export const CLAIM_CHECK_MS = 2 * 60_000;
// One per route holding a slot for its job (MachineHold), whichever workspace made it.
const HOLD_KEY = "hold:";
// Jobs waiting for a slot here, per workspace whose Router counted them (setWaiting): a count from
// before the Router said which jobs, else the jobs.
const WAITING_KEY = "waiting:";
// When jobs that fit here went elsewhere because every slot was busy (spilled), for an hour.
const SPILLED_KEY = "spilled";
const SPILLED_FOR_MS = 60 * 60_000;
// Each workspace whose Router skips this machine (setSkipped), by workspace id.
const SKIPPED_KEY = "skipped:";
// The last pause or resume (notifyPaused), for a CLI that was offline for a resume.
const PAUSED_KEY = "paused";
// How many waiting jobs the CLI hears about by name (WaitingMessage.queue).
const QUEUE_SHOWN = 5;

// One per enrolled machine, addressed by machine id. Holds the machine's `relayrunner connect`
// WebSocket, so a live socket that has said hello means the machine is online. Uses the
// hibernation API: each socket's SessionState lives in its attachment, not in memory.
export class MachineLink extends AppObject {
  // Called by GET /api/machines/connect once the machine token checks out.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket.", { status: 426 });
    const machineId = request.headers.get(MACHINE_ID_HEADER);
    if (!machineId) return new Response("Missing machine id.", { status: 400 });
    annotate({ "relayrunner.machine_id": machineId });

    // One socket per machine: a newer connection wins, so a restarted CLI never waits for the
    // old socket to time out. When it pushes out a live connection from another address, someone
    // else may have the token, so the owner hears about it.
    const now = Date.now();
    const from = originFromJson(request.headers.get(MACHINE_ORIGIN_HEADER));
    let takenFrom: RequestOrigin | undefined;
    const replaced = this.ctx.getWebSockets().filter(isOpen);
    for (const old of replaced) {
      const session = attachment(old);
      if (session && isTakeover(session, from, now)) takenFrom = session.from;
      shut(old, CLOSE.replaced, "replaced");
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(newSession(machineId, now, from));
    // A restarted CLI may have left its runners behind, so check the jobs sent to them.
    if (replaced.length > 0) await this.watchSent(now);
    await this.armAlarm(now + HEARTBEAT_TIMEOUT_MS);
    await this.touch(machineId);
    // Not awaited: the email shouldn't hold up the new connection, and the socket keeps this
    // object alive while it sends.
    if (takenFrom && from)
      this.ctx.waitUntil(
        this.reportTakeover(machineId, takenFrom, from, now).catch((error: unknown) =>
          log.error("machine.takeover_not_reported", "machine takeover not reported", {
            machineId,
            error,
          }),
        ),
      );
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, frame: string | ArrayBuffer) {
    const session = attachment(ws);
    if (!session) return close(ws, CLOSE.policy, "unknown socket");
    // A socket the gateway already closed (replaced, timed out) is done, whatever it still sends.
    if (session.closedAt !== undefined) return;
    annotate({ "relayrunner.machine_id": session.machineId });
    const outcome = handleFrame(session, frame, Date.now());
    ws.serializeAttachment(outcome.state);
    // The first hello is when the machine comes online. A paused machine hears so right away.
    if (!session.hello && outcome.state.hello) {
      const db = createDb(this.env.DB);
      await recordMachineEvent(db, session.machineId, {
        type: "machine.connected",
        data: {
          runnerVersion: outcome.state.hello.runnerVersion ?? null,
          cliVersion: outcome.state.hello.cliVersion ?? null,
        },
      });
      const machine = await saveHello(db, session.machineId, outcome.state.hello);
      if (machine?.pausedAt) ws.send(pausedFrame(true, await pausedByName(db, machine)));
      else if (
        (await this.ctx.storage.get(PAUSED_KEY)) === false &&
        ws.readyState === WebSocket.OPEN
      ) {
        ws.send(pausedFrame(false, null));
        await this.ctx.storage.delete(PAUSED_KEY);
      }
      if (outcome.state.hello.hearsSkipped) {
        const skipped = await this.skipped(session.machineId);
        if (skipped.length > 0 && ws.readyState === WebSocket.OPEN) ws.send(skippedFrame(skipped));
      }
      if (outcome.state.hello.hearsJobEnded) await this.tellEnded(ws);
      if (outcome.state.hello.hearsWaiting) {
        const waiting = await this.waiting();
        if ((waiting.jobs > 0 || waiting.spilled.length > 0) && ws.readyState === WebSocket.OPEN)
          ws.send(waitingFrame(waiting));
      }
      // Rotate the token on every connect, so a copy of the token file taken earlier stops
      // working once the CLI saves the new one (TokenMessage in @relayrunner/machine-protocol).
      // Only for a socket that's still open: a newer connection that replaced it during the
      // awaits above rotates for itself, and overwriting its pending token would strand it.
      if (outcome.state.hello.rotatesToken && ws.readyState === WebSocket.OPEN) {
        const issued = await issuePendingToken(db, session.machineId);
        const current = attachment(ws);
        if (issued && current && ws.readyState === WebSocket.OPEN) {
          // Frames handled during the awaits (the status after hello) are in the attachment now.
          ws.serializeAttachment({ ...current, pendingTokenHash: issued.hash });
          ws.send(encodeMessage({ v: PROTOCOL_VERSION, type: "token", token: issued.token }));
        }
      }
    }
    if ("promote" in outcome && outcome.promote)
      await promotePendingToken(createDb(this.env.DB), session.machineId, outcome.promote);
    // A status can change what the hello said, such as the runner version after the CLI updated
    // it while connected.
    if (session.hello && outcome.state.hello && outcome.state.hello !== session.hello)
      await saveHello(createDb(this.env.DB), session.machineId, outcome.state.hello);
    if ("job" in outcome && outcome.job) await this.onJob(session.machineId, outcome.job);
    if ("reply" in outcome) {
      ws.send(outcome.reply);
      shut(ws, outcome.close.code, outcome.close.reason);
      await this.touch(session.machineId);
      await this.disconnected(session, "error");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // Finish the closing handshake; the machine started it.
    close(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
    const session = attachment(ws);
    if (!session) return;
    annotate({ "relayrunner.machine_id": session.machineId });
    await this.touch(session.machineId);
    // A close this side started (timeout, revoke, replaced, protocol error) was logged when it
    // closed, or deliberately not logged (replaced), so only the machine's own close counts here.
    // The machine may answer that close with its own code, or the socket may end with 1006 long
    // after, so the socket's mark counts too.
    if (session.closedAt === undefined && !OWN_CLOSE_CODES.has(code))
      await this.disconnected(session, "closed");
  }

  async webSocketError(ws: WebSocket) {
    const session = attachment(ws);
    if (!session) return;
    annotate({ "relayrunner.machine_id": session.machineId });
    await this.touch(session.machineId);
  }

  // Closes sockets that have gone quiet, and checks again while any remain. Also checks the jobs
  // sent to the machine that are due (checkSent).
  async alarm() {
    const now = Date.now();
    let earliest: number | undefined;
    for (const ws of this.ctx.getWebSockets()) {
      const session = attachment(ws);
      // Closed and logged already; the machine never finished the close.
      if (session?.closedAt !== undefined) continue;
      if (!session || isStale(session, now)) {
        shut(ws, CLOSE.timeout, "heartbeat timeout");
        if (session) {
          await this.touch(session.machineId);
          await this.disconnected(session, "timeout");
        }
        continue;
      }
      earliest = Math.min(earliest ?? Infinity, session.lastHeardAt);
    }
    const next = Math.min(
      earliest === undefined ? Infinity : earliest + HEARTBEAT_TIMEOUT_MS,
      (await this.checkSent(now)) ?? Infinity,
    );
    // Not setAlarm: a call that ran during the checks may have asked for one sooner.
    if (next !== Infinity) await this.armAlarm(next);
  }

  // Sets the alarm for `at`, unless it's already set sooner.
  private async armAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  // The machine dropped: each job sent to it that may not have reached its runner gets checked
  // after LOST_GRACE_MS (checkSent), or right away once the machine is `removed`. Also forgets routes
  // older than any job could still be queued.
  private async watchSent(now: number, removed = false) {
    const sent = [...(await this.ctx.storage.list<SentRoute>({ prefix: SENT_KEY }))];
    const live = (r: SentRoute) => now - (handedAt(r) ?? now) <= ROUTE_TTL_MS;
    const expired = sent.filter(([, r]) => !live(r)).map(([key]) => key);
    const gone = await this.ctx.storage.list<GoneRunner>({ prefix: GONE_KEY });
    for (const [key, { at }] of gone) if (now - at > ROUTE_TTL_MS) expired.push(key);
    if (expired.length > 0) await this.ctx.storage.delete(expired.slice(0, 128));
    const checkAt = removed ? now : now + LOST_GRACE_MS;
    const watch = Object.fromEntries(
      sent
        .filter(
          ([, r]) => (r.runner || r.registering) && (removed || r.checkAt === undefined) && live(r),
        )
        .map(([key, r]) => [key, { ...r, checkAt }]),
    );
    if (Object.keys(watch).length === 0) return;
    await this.ctx.storage.put(watch);
    await this.armAlarm(checkAt);
  }

  // Checks each sent job that's due, and returns when the next one is.
  private async checkSent(now: number): Promise<number | undefined> {
    const sent = await this.ctx.storage.list<SentRoute>({ prefix: SENT_KEY });
    let next = Infinity;
    for (const key of sent.keys()) {
      // Read again: the checks before it waited on GitHub, and the job may have moved on meanwhile.
      const route = await this.ctx.storage.get<SentRoute>(key);
      if (!route) continue;
      // A machine that dropped is checked first; the claim check waits until it's back.
      const due = route.checkAt ?? route.claimAt;
      if (due === undefined) continue;
      const at =
        due > now
          ? due
          : route.checkAt !== undefined
            ? await this.checkOne(key, route, now)
            : await this.checkClaim(key, route, now);
      if (at !== undefined) next = Math.min(next, at);
    }
    return next === Infinity ? undefined : next;
  }

  // Checks one sent job now (recover), and returns when to look at it again, if ever. When GitHub
  // couldn't say, that's soon, until the job is too old to still be queued or its installation is gone.
  private async checkOne(key: string, route: SentRoute, now: number) {
    const routeId = key.slice(SENT_KEY.length);
    // Due again until it's done, so a check a restart cuts off is made again, while one that runs
    // meanwhile (another job report) leaves it alone.
    const retryAt = now + LOST_GRACE_MS;
    await this.armAlarm(retryAt);
    await this.ctx.storage.put<SentRoute>(key, { ...route, checkAt: retryAt });
    const settle = async () => {
      const current = await this.ctx.storage.get<SentRoute>(key);
      // Removing the machine meanwhile asked for a check of its own (watchSent).
      if (current?.checkAt !== retryAt) return current?.checkAt;
      await this.ctx.storage.put<SentRoute>(key, { ...current, checkAt: undefined });
      return current.claimAt;
    };
    try {
      return (await this.recover(routeId, route)) ? undefined : await settle();
    } catch (error) {
      if (now - (handedAt(route) ?? now) > ROUTE_TTL_MS || (await this.uninstalled(route))) {
        if (route.runnerGone) await this.ctx.storage.delete(key);
        else await settle();
        return undefined;
      }
      log.warn("machine.sent_job_not_checked", "sent job not checked", { routeId, error });
      return retryAt;
    }
  }

  /**
   * Checks that the runner the machine started for a route got the route's job. A job still queued
   * is looked at again later, or goes elsewhere when the runner hasn't connected to GitHub within
   * CONNECT_WITHIN_MS (recover). One its runner took needs nothing more. A job that ran or ended
   * anywhere else (taken over, cancelled, given to another runner on its label) never comes to this
   * runner, so it's removed from GitHub and the CLI is told to stop it, which frees the slot.
   * Returns when to look again, if ever.
   */
  private async checkClaim(key: string, route: SentRoute, now: number) {
    const routeId = key.slice(SENT_KEY.length);
    const { runner, jobId } = route;
    // Sets when to look again (undefined: never), and returns it. Read again, since the machine may
    // have dropped or been removed meanwhile (watchSent), or another runner sent on the route.
    const next = async (claimAt?: number) => {
      const current = await this.ctx.storage.get<SentRoute>(key);
      if (!current || current.runner?.id !== runner?.id) return undefined;
      await this.ctx.storage.put<SentRoute>(key, { ...current, claimAt });
      return claimAt;
    };
    if (!runner || jobId === undefined || now - (route.sentAt ?? now) > ROUTE_TTL_MS) return next();
    try {
      const token = await workspaceInstallationToken(
        this.env,
        route.workspaceId,
        runner.installationId,
      );
      const job = await workflowJobRunner(token, runner.repo, jobId);
      if (job?.status === "queued") {
        const overdue = now - (route.sentAt ?? now) >= CONNECT_WITHIN_MS;
        if (overdue && (await this.recover(routeId, route))) return undefined;
        return await next(now + CLAIM_CHECK_MS);
      }
      if (job?.runnerId === runner.id) return await next();
      // Busy with another job on the same label, or already gone: nothing is waiting.
      if ((await runnerBusy(token, runner.scope, runner.id)) !== false) return await next();
      await deleteRunner(token, runner.scope, runner.id);
      log.warn("machine.runner_job_went_elsewhere", "removed a runner whose job went elsewhere", {
        routeId,
        jobId,
        status: job?.status ?? null,
        tookIt: job?.runnerName ?? null,
      });
      // A re-run may have been sent on the route meanwhile: its runner stays.
      const current = await this.ctx.storage.get<SentRoute>(key);
      if (current?.jobId !== jobId || current?.runner?.id !== runner.id) return undefined;
      await this.ctx.storage.put<SentRoute>(key, { ...current, claimAt: undefined, ended: true });
      this.tellJobEnded(routeId);
      return undefined;
    } catch (error) {
      if (await this.uninstalled(route)) return next();
      log.warn("machine.runner_claim_not_checked", "runner claim not checked", { routeId, error });
      return next(now + CLAIM_CHECK_MS);
    }
  }

  /**
   * Whether the runner sent for a job is still there to take it, for a job GitHub queued again
   * (Router.queuedAgain). It's checked on as usual from now. False once the runner is over, or was
   * stopped because the job wasn't queued then, such as while it waited for an approval.
   */
  async stillSent(routeId: string, jobId: number): Promise<boolean> {
    const key = SENT_KEY + routeId;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    if (sent?.jobId !== jobId || sent.ended || sent.runnerGone || sent.returning) return false;
    if (sent.runner && sent.claimAt === undefined && sent.checkAt === undefined)
      await this.watchClaim(key, sent);
    return true;
  }

  /**
   * Whether the job is in hand here: its runner is being registered, or may still be connecting to
   * GitHub. Its checks send it elsewhere if that fails, so the Router doesn't (Router.handOff) and
   * the orphaned job sweep leaves it alone (Router.holds). Two more checks than the runner gets to
   * connect, so checkClaim can send the job elsewhere first.
   */
  async connecting(routeId: string, jobId: number): Promise<boolean> {
    const sent = await this.ctx.storage.get<SentRoute>(SENT_KEY + routeId);
    // One going back to the Router is no longer here, and says nothing of a later try to send it.
    if (sent?.jobId !== jobId || sent.ended || sent.runnerGone || sent.returning) return false;
    return Date.now() - (handedAt(sent) ?? 0) < CONNECT_WITHIN_MS + 2 * CLAIM_CHECK_MS;
  }

  // Sets when to check that a job came to its runner (checkClaim).
  private async watchClaim(key: string, sent: SentRoute) {
    const claimAt = Date.now() + CLAIM_CHECK_MS;
    await this.ctx.storage.put<SentRoute>(key, { ...sent, claimAt });
    await this.armAlarm(claimAt);
  }

  /**
   * Forgets the runner sent for a route whose job gets another one, and tells the CLI to stop it
   * unless the machine said it's over.
   */
  async forgetSent(routeId: string): Promise<void> {
    const key = SENT_KEY + routeId;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    await this.ctx.storage.delete([key, HOLD_KEY + routeId]);
    if (sent) await this.stopRunner(routeId, sent);
  }

  // Tells the CLI to stop the runner sent for a route, unless it's over or none was sent.
  private async stopRunner(routeId: string, sent: SentRoute) {
    if (sent.runnerGone || sent.registering) return;
    const at = Date.now();
    const told = this.tellJobEnded(routeId);
    await this.ctx.storage.put<GoneRunner>(GONE_KEY + routeId, { at, ...(told && { toldAt: at }) });
  }

  // Whether the App was uninstalled since the job was sent, so GitHub will never answer about it.
  // Only our own record says so: GitHub's errors can pass.
  private async uninstalled({ runner, registering }: SentRoute) {
    const installationId = (runner ?? registering)?.installationId;
    if (installationId === undefined) return false;
    return isUninstalled(createDb(this.env.DB), installationId).catch(() => false);
  }

  /**
   * Sends a job back to its Router when it never reached the runner minted for it: GitHub still has
   * it queued, and the runner is over, not connected to GitHub, or on a machine that was
   * removed. The runner is removed first, so a machine that wakes up later can't take the job too;
   * if GitHub won't remove it, it may have just taken the job, and this throws to look again later.
   * The CLI is told to stop the runner. A job that started stays. So does one whose runner a restart
   * cut off while it was registered, if that runner turns out to be connected. Returns whether the
   * job went back.
   */
  private async recover(routeId: string, sent: SentRoute): Promise<boolean> {
    const key = SENT_KEY + routeId;
    const { jobId, registering, workspaceId } = sent;
    const target = sent.runner ?? registering;
    const revoked = (await this.ctx.storage.get<boolean>(REVOKED_KEY)) ?? false;
    const db = createDb(this.env.DB);
    let token: string | undefined;
    const getToken = async () =>
      (token ??= await workspaceInstallationToken(this.env, workspaceId, target!.installationId));
    const queued =
      target !== undefined &&
      jobId !== undefined &&
      (await jobStillQueued(db, getToken, target.repo, jobId));
    let runner = sent.runner;
    if (queued && !runner && registering) {
      const found = await registeredRunner(await getToken(), registering, () =>
        installationRunnerScope(db, registering.installationId, registering.repo),
      );
      const { machineId, installationId, repo } = registering;
      if (found) runner = { machineId, installationId, repo, ...found };
    }
    const connected =
      queued &&
      !sent.runnerGone &&
      !revoked &&
      runner !== undefined &&
      (await runnerOnline(await getToken(), runner.scope, runner.id));
    // What's kept now, unless the job was sent again meanwhile (Router.queuedAgain) or its slow
    // registration went through: that runner stays.
    const unmoved = async () => {
      const current = await this.ctx.storage.get<SentRoute>(key);
      const same =
        current?.jobId === jobId &&
        current?.runner?.id === sent.runner?.id &&
        current?.registering?.at === registering?.at;
      return same ? current : undefined;
    };
    if (!queued || connected) {
      // It started, or its runner is still there to take it. Kept for a redelivered webhook until
      // the machine says the runner is over.
      const current = await unmoved();
      if (current && (sent.runnerGone || current.returning)) await this.ctx.storage.delete(key);
      else if (current && runner && !sent.runner)
        await this.ctx.storage.put<SentRoute>(key, {
          ...current,
          registering: undefined,
          sentAt: handedAt(sent),
          runner,
          claimAt: Date.now() + CLAIM_CHECK_MS,
        });
      return false;
    }
    if (runner) await deleteRunner(await getToken(), runner.scope, runner.id);
    const current = await unmoved();
    if (!current) return true;
    await this.ctx.storage.put<SentRoute>(key, { ...current, returning: true });
    await this.ctx.storage.delete(HOLD_KEY + routeId);
    await this.stopRunner(routeId, sent);
    log.warn("machine.job_not_reached_runner", "job never reached its runner", {
      routeId,
      jobId,
      runnerGone: Boolean(sent.runnerGone),
      ...(registering && { interrupted: true }),
    });
    await this.env.ROUTER.getByName(workspaceId).requeueSent(routeId, jobId, target.machineId, {
      removed: revoked,
      ...(registering && { interrupted: true }),
      ...(sent.routedAt !== undefined && { routedAt: sent.routedAt }),
    });
    // The Router may have sent the job here again already.
    if ((await this.ctx.storage.get<SentRoute>(key))?.returning) await this.ctx.storage.delete(key);
    return true;
  }

  /**
   * Online (said hello, heard from within the heartbeat timeout), idle or busy, with its slots and
   * the jobs it reports running.
   */
  async status(): Promise<MachineStatus> {
    const ws = this.onlineSocket();
    return ws ? statusOf(attachment(ws), Date.now()) : OFFLINE;
  }

  /**
   * Holds one of the machine's slots for a route a Router is making, unless the machine has none
   * free: its other unexpired holds plus the jobs it reports running fill its slots (takeHold).
   * False then, and while an earlier runner for the route is being stopped here (GoneRunner), and
   * the Router tries its next machine. The reads and the write run with no other
   * call in between (a Durable Object's input gate stays closed across storage calls), so when
   * several workspaces pick this machine at once they can't take more slots than it has. A hold
   * ends when the machine reports the route's job started or failed, or after ROUTE_HOLD_MS.
   */
  async reserve(want: { routeId: string; workspaceId: string }): Promise<boolean> {
    const now = Date.now();
    if (await this.stopping(want.routeId, now)) return false;
    const stored = await this.ctx.storage.list<MachineHold>({ prefix: HOLD_KEY });
    const lapsed = [...stored].filter(([, hold]) => now >= hold.until).map(([key]) => key);
    if (lapsed.length > 0) await this.ctx.storage.delete(lapsed);
    const { slots, running } = await this.status();
    const hold = takeHold([...stored.values()], want, { slots, running }, now);
    if (!hold) return false;
    await this.ctx.storage.put(HOLD_KEY + want.routeId, hold);
    return true;
  }

  // Whether the CLI is stopping an earlier runner for the route, or will hear to after its hello. A
  // CLI that doesn't read `job_ended` never stops it, so there's nothing to wait for.
  private async stopping(routeId: string, now: number): Promise<boolean> {
    if (!this.jobEndedSocket()) return false;
    const gone = await this.ctx.storage.get<GoneRunner>(GONE_KEY + routeId);
    return gone !== undefined && now - (gone.toldAt ?? now) < STOP_WAIT_MS;
  }

  /**
   * Gives back the slot a route held, when its job is going elsewhere: the machine went offline
   * before the job was sent (Router.requeue), so a reconnect finds the slot free.
   */
  async dropHold(routeId: string): Promise<void> {
    await this.ctx.storage.delete(HOLD_KEY + routeId);
  }

  /**
   * Hands a claimed route's job to the machine: mints a one-job runner on the route's label, on
   * the job's own repo (src/routing/machine-runner.ts), named after the machine, and sends it in a `run`
   * message. Safe to call again for the same route and job (a redelivered webhook): only the
   * first call mints. A re-run routed again on the route is a new job, and is sent again. Each step is
   * stored with a time to check on it (checkOne), so a job a restart cuts off here is found and
   * handed back without another webhook.
   * "offline" means the machine has no live socket: the Router puts the job back in line
   * (Router.requeue).
   */
  async run(work: { route: Route; workspaceId: string }): Promise<RunResult> {
    const { route } = work;
    return traced(
      "machine.run",
      {
        "relayrunner.workspace_id": work.workspaceId,
        "relayrunner.machine_id": route.machineId,
        "relayrunner.route_id": route.id,
        "github.repository": route.repo,
        "github.job_id": route.jobId,
      },
      async (span) => {
        const result = await this.send(work);
        span.setAttribute("relayrunner.run.result", result);
        return result;
      },
    );
  }

  private async send(work: { route: Route; workspaceId: string }): Promise<RunResult> {
    const { route, workspaceId } = work;
    const key = SENT_KEY + route.id;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    if (sent && sent.jobId === route.jobId && !sent.returning) {
      // Left by a version that stored no more than the job: checked like any cut-off registration.
      if (!sent.runner && !sent.registering) await this.register(key, work);
      return "already_sent";
    }
    const socket = this.onlineSocket();
    if (!socket) return "offline";
    if (!placeOn(socket, route)) return "wrong_place";
    // Telling the CLI again to stop the route's earlier runner would stop this one.
    await this.ctx.storage.delete(GONE_KEY + route.id);
    const started = await this.register(key, work);
    // Whether the job is still this call's to send. A registration that outlasts its check loses it.
    const mine = async () => {
      const current = await this.ctx.storage.get<SentRoute>(key);
      return current?.registering?.at === started.at && !current.returning;
    };

    // Read while the runner is minted. A job the machine can't name still runs.
    const job =
      route.jobId === undefined
        ? Promise.resolve(undefined)
        : runJob(createDb(this.env.DB), workspaceId, {
            jobId: route.jobId,
            machineId: route.machineId,
          }).catch((error) => {
            log.error("machine.run_job_not_read", "run job not read", {
              routeId: route.id,
              jobId: route.jobId,
              error,
            });
            return undefined;
          });
    let jit, scope, token: string;
    try {
      token = await workspaceInstallationToken(this.env, workspaceId, route.installationId);
      ({ jit, scope } = await mintMachineRunner(token, route, () =>
        installationRunnerScope(createDb(this.env.DB), route.installationId, route.repo),
      ));
    } catch (error) {
      // Let a retry of the webhook try again.
      if (await mine()) await this.ctx.storage.delete(key);
      throw error;
    }
    const details = await job;
    const removeRunner = async () => {
      try {
        await deleteRunner(token, scope, jit.runnerId);
      } catch (error) {
        log.warn("machine.unsent_runner_not_removed", "unsent job's runner not removed", {
          routeId: route.id,
          runnerId: jit.runnerId,
          error,
        });
      }
    };
    if (!(await mine())) {
      // Its check handed the job back, so another runner takes it.
      await removeRunner();
      return "already_sent";
    }
    // Nothing reached the machine: forget the send, so the job's next try isn't "already_sent",
    // and remove the runner minted for it, so a machine that wakes up later can't take the job too.
    const unsent = async (result: "offline" | "wrong_place") => {
      await this.ctx.storage.delete(key);
      await removeRunner();
      return result;
    };
    // The socket may have closed while minting: the job goes back in line (#71).
    const live = this.onlineSocket();
    if (!live) return unsent("offline");
    // It may also have reconnected as something else. A job routed to a VM is never sent to a
    // machine that would run it on itself.
    const place = placeOn(live, route);
    if (!place) return unsent("wrong_place");
    // Stored first, since a restart right after the send would otherwise forget which runner the CLI
    // has. Until the send is confirmed below, the job is checked soon (recover).
    const sentAt = Date.now();
    const sending: SentRoute = {
      workspaceId,
      jobId: route.jobId,
      routedAt: route.createdAt,
      sentAt,
      runner: {
        machineId: route.machineId,
        installationId: route.installationId,
        repo: route.repo,
        id: jit.runnerId,
        scope,
      },
      checkAt: sentAt + LOST_GRACE_MS,
      claimAt: sentAt + CLAIM_CHECK_MS,
    };
    await this.ctx.storage.put<SentRoute>(key, sending);
    try {
      live.send(
        encodeMessage({
          v: PROTOCOL_VERSION,
          type: "run",
          routeId: route.id,
          jitConfig: jit.encodedJitConfig,
          ...(place === "vm" ? { isolated: true } : {}),
          ...(details ? { job: details } : {}),
        }),
      );
    } catch {
      // Closed since: send() throws on a socket that's closing.
      return unsent("offline");
    }
    await this.ctx.storage.put<SentRoute>(key, { ...sending, checkAt: undefined });
    await this.armAlarm(sentAt + CLAIM_CHECK_MS);
    return "sent";
  }

  // Notes that a route's runner is about to be registered, and when to check that it was sent. The
  // alarm is set first, so there's no moment when the note has none.
  private async register(key: string, work: { route: Route; workspaceId: string }) {
    const { route, workspaceId } = work;
    const { machineId, installationId, repo } = route;
    const at = Date.now();
    const checkAt = at + LOST_GRACE_MS;
    await this.armAlarm(checkAt);
    const registering = { at, machineId, installationId, repo, name: runnerName(route) };
    await this.ctx.storage.put<SentRoute>(key, {
      workspaceId,
      jobId: route.jobId,
      routedAt: route.createdAt,
      registering,
      checkAt,
    });
    return registering;
  }

  /**
   * GitHub says a job sent to this machine is over. The slot is only free once its runner exits, and
   * one that hangs would hold it for hours, so the CLI hears about it and stops a runner that's
   * still there after a grace period. Kept until the machine says the runner is over, so a CLI
   * that's reconnecting hears it after its hello. Only for the job and runner last sent on the
   * route: an earlier attempt's late webhook never stops the re-run on the same route.
   */
  async jobEnded(routeId: string, job: { jobId: number; runnerId: number }): Promise<void> {
    const key = SENT_KEY + routeId;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    if (!sent || sent.jobId !== job.jobId || sent.runner?.id !== job.runnerId) return;
    await this.ctx.storage.put<SentRoute>(key, { ...sent, ended: true });
    this.tellJobEnded(routeId);
  }

  // The live socket, when its CLI reads `job_ended`.
  private jobEndedSocket() {
    const ws = this.onlineSocket();
    return ws && attachment(ws)?.hello?.hearsJobEnded ? ws : null;
  }

  // Tells the CLI a route's job isn't coming to its runner, or is over, if it's online and reads
  // `job_ended`, and returns whether it was. One that isn't hears it after its hello (tellEnded).
  private tellJobEnded(routeId: string): boolean {
    const ws = this.jobEndedSocket();
    if (!ws) return false;
    try {
      ws.send(jobEndedFrame(routeId));
      return true;
    } catch {
      // Closed since: send() throws on a socket that's closing.
      return false;
    }
  }

  // Tells a CLI that just said hello which runners to stop, in case it wasn't listening before.
  private async tellEnded(ws: WebSocket) {
    const sent = await this.ctx.storage.list<SentRoute>({ prefix: SENT_KEY });
    for (const [key, route] of sent)
      if (route.ended && ws.readyState === WebSocket.OPEN)
        ws.send(jobEndedFrame(key.slice(SENT_KEY.length)));
    const gone = await this.ctx.storage.list<GoneRunner>({ prefix: GONE_KEY });
    for (const [key, runner] of gone) {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(jobEndedFrame(key.slice(GONE_KEY.length)));
      await this.ctx.storage.put<GoneRunner>(key, { ...runner, toldAt: Date.now() });
    }
  }

  /**
   * Tells the machine's CLI it was paused or resumed, if it's online. Routing reads the pause from
   * D1, so this is only so `relayrunner connect` can say so. A CLI that missed a resume hears it
   * after its next hello.
   */
  async notifyPaused(paused: boolean, by: string | null): Promise<void> {
    await this.ctx.storage.put(PAUSED_KEY, paused);
    this.onlineSocket()?.send(pausedFrame(paused, by));
  }

  /**
   * Notes which of a workspace's jobs wait for a slot on this machine (Router.drain), and tells
   * the machine's CLI about them over all its workspaces, if it's online and reads `waiting`.
   */
  async setWaiting(workspaceId: string, jobs: QueueEntry[]): Promise<void> {
    if (jobs.length > 0) await this.ctx.storage.put(WAITING_KEY + workspaceId, jobs);
    else await this.ctx.storage.delete(WAITING_KEY + workspaceId);
    await this.tellWaiting();
  }

  /**
   * Notes that a job that fit this machine went to another runner because every slot was busy
   * (Router.decide), so the app can say so for the next hour.
   */
  async spilled(at: number): Promise<void> {
    const kept = (await this.ctx.storage.get<number[]>(SPILLED_KEY)) ?? [];
    await this.ctx.storage.put(SPILLED_KEY, [...recent(kept, at), at]);
    await this.tellWaiting();
  }

  private async tellWaiting() {
    const ws = this.onlineSocket();
    if (ws && attachment(ws)?.hello?.hearsWaiting) ws.send(waitingFrame(await this.waiting()));
  }

  private async waiting(): Promise<{ jobs: number; queue: QueueEntry[]; spilled: number[] }> {
    const [stored, spilled] = await Promise.all([
      this.ctx.storage.list<QueueEntry[] | number>({ prefix: WAITING_KEY }),
      this.ctx.storage.get<number[]>(SPILLED_KEY),
    ]);
    let jobs = 0;
    const queue: QueueEntry[] = [];
    for (const value of stored.values()) {
      if (typeof value === "number") jobs += value;
      else {
        jobs += value.length;
        queue.push(...value);
      }
    }
    queue.sort((a, b) => a.since - b.since);
    return { jobs, queue: queue.slice(0, QUEUE_SHOWN), spilled: recent(spilled ?? [], Date.now()) };
  }

  /**
   * Notes whether a workspace's Router skips this machine for failing jobs in setup
   * (Router.machineJobEnded), and tells the machine's CLI, if it's online and reads `skipped`.
   */
  async setSkipped(machineId: string, workspaceId: string, skip: StoredSkip | null): Promise<void> {
    if (skip) await this.ctx.storage.put(SKIPPED_KEY + workspaceId, skip);
    else await this.ctx.storage.delete(SKIPPED_KEY + workspaceId);
    const ws = this.onlineSocket();
    if (ws && attachment(ws)?.hello?.hearsSkipped)
      ws.send(skippedFrame(await this.skipped(machineId)));
  }

  /**
   * Every workspace that skips this machine now, by name, for its CLI and `whoami`. Only the
   * workspaces it's still in: one it left sends it no trial job that would clear the skip.
   */
  async skipped(machineId: string): Promise<Skip[]> {
    const stored = await this.ctx.storage.list<StoredSkip>({ prefix: SKIPPED_KEY });
    if (stored.size === 0) return [];
    const ids = [...stored.keys()].map((key) => key.slice(SKIPPED_KEY.length));
    const inWorkspaces = await createDb(this.env.DB)
      .select({ id: schema.workspace.id, name: schema.workspace.name })
      .from(schema.machineWorkspace)
      .innerJoin(schema.workspace, eq(schema.workspace.id, schema.machineWorkspace.workspaceId))
      .where(
        and(
          eq(schema.machineWorkspace.machineId, machineId),
          inArray(schema.machineWorkspace.workspaceId, ids),
        ),
      );
    return inWorkspaces.map(({ id, name }) => ({
      workspace: name,
      ...stored.get(SKIPPED_KEY + id)!,
    }));
  }

  /**
   * Closes the machine's socket for good, which makes its CLI stop the jobs it's running. Jobs sent
   * to it that haven't started go elsewhere (recover), checked in the alarm so the caller doesn't
   * wait for GitHub. GitHub can't take a running job off its runner, so only the CLI stops those.
   * DELETE /api/machines/:id calls this on revoke.
   */
  async revoke(): Promise<void> {
    for (const ws of this.ctx.getWebSockets().filter(isOpen)) {
      const session = attachment(ws);
      shut(ws, CLOSE.revoked, "revoked");
      if (session) await this.disconnected(session, "revoked");
    }
    await this.ctx.storage.put(REVOKED_KEY, true);
    await this.watchSent(Date.now(), true);
  }

  /**
   * Closes the socket and wipes this object's storage and alarm. Operator deletes call this
   * (src/operator/admin-delete.ts) before the machine row goes, since nothing would ever call it again.
   */
  async purge(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) close(ws, CLOSE.revoked, "revoked");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // The machine's progress on a route. Once the job has started (the machine now says busy) or
  // the runner failed, the route stops holding the machine, here and in the Router that made it.
  private async onJob(machineId: string, job: JobMessage) {
    const key = SENT_KEY + job.routeId;
    const sent = await this.ctx.storage.get<SentRoute>(key);
    log.info("machine.job", "machine job", {
      machineId,
      routeId: job.routeId,
      state: job.state,
      message: job.message,
      known: Boolean(sent),
    });
    const done = [HOLD_KEY + job.routeId];
    if (job.state !== "started") done.push(GONE_KEY + job.routeId);
    await this.ctx.storage.delete(done);
    if (!sent) return;
    const jobId = await this.env.ROUTER.getByName(sent.workspaceId).release(job.routeId);
    if (job.usage && jobId) await setJobUsage(createDb(this.env.DB), jobId, job.usage);
    // Read again: the job may have gone back to the Router meanwhile, or been sent here once more.
    const current = await this.ctx.storage.get<SentRoute>(key);
    if (!current || current.jobId !== sent.jobId || current.runner?.id !== sent.runner?.id) return;
    if (job.state === "started") {
      // The runner is up, so the send got there; make sure the job comes to it (checkClaim). A check
      // asked for since, as when the machine is removed, still runs.
      const confirms = current.checkAt !== undefined && current.checkAt === sent.checkAt;
      if (current.runner && !current.returning && (confirms || current.claimAt === undefined))
        await this.watchClaim(key, { ...current, ...(confirms && { checkAt: undefined }) });
      return;
    }
    // The runner is over. If it never got the job, the job goes elsewhere now.
    const next = await this.checkOne(key, { ...current, runnerGone: true }, Date.now());
    if (next !== undefined) await this.armAlarm(next);
  }

  private onlineSocket() {
    const now = Date.now();
    return (
      this.ctx
        .getWebSockets()
        .find((ws) => ws.readyState === WebSocket.OPEN && statusOf(attachment(ws), now).online) ??
      null
    );
  }

  // Logs that an online machine went offline. A socket that never said hello was never online, so
  // it logs nothing.
  private async disconnected(session: SessionState, reason: DisconnectReason) {
    if (!session.hello) return;
    await this.watchSent(Date.now());
    await recordMachineEvent(createDb(this.env.DB), session.machineId, {
      type: "machine.disconnected",
      data: { reason },
    });
  }

  // Logs a takeover and emails the machine's owner, who can revoke it if it wasn't them.
  private async reportTakeover(
    machineId: string,
    was: RequestOrigin,
    now: RequestOrigin,
    at: number,
  ) {
    log.warn(
      "machine.connection_taken_over",
      "machine connection taken over from another address",
      { machineId, was, now },
    );
    const db = createDb(this.env.DB);
    const [row] = await db
      .select({ machineName: schema.machine.name, email: schema.user.email })
      .from(schema.machine)
      .innerJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      .where(eq(schema.machine.id, machineId))
      .limit(1);
    if (!row) return;
    await sendEmail(this.env, {
      to: row.email,
      template: "machine-taken-over",
      context: {
        machineName: row.machineName,
        was,
        now,
        at: new Date(at),
      },
    });
  }

  // last_seen_at is written when a connection opens or ends, not on every heartbeat. While the
  // machine is online, status() is the live answer.
  private async touch(machineId: string) {
    await createDb(this.env.DB)
      .update(schema.machine)
      .set({ lastSeenAt: new Date() })
      .where(eq(schema.machine.id, machineId));
  }
}

function jobEndedFrame(routeId: string): string {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "job_ended", routeId });
}

function skippedFrame(skipped: Skip[]): string {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "skipped", skipped });
}

function waitingFrame(waiting: { jobs: number; queue: QueueEntry[]; spilled: number[] }): string {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "waiting", ...waiting });
}

// The times within the last hour.
function recent(times: number[], now: number): number[] {
  return times.filter((at) => at > now - SPILLED_FOR_MS);
}

function pausedFrame(paused: boolean, by: string | null) {
  return encodeMessage({ v: PROTOCOL_VERSION, type: "paused", paused, by });
}

// Close codes this side sends. When the machine echoes one back, webSocketClose sees it again.
const OWN_CLOSE_CODES = new Set<number>(Object.values(CLOSE));

function attachment(ws: WebSocket) {
  return ws.deserializeAttachment() as SessionState | null;
}

// Whether the gateway hasn't closed this socket yet (shut).
function isOpen(ws: WebSocket) {
  return attachment(ws)?.closedAt === undefined;
}

// Closes a socket from this side and marks it closed, so the alarm, a late webSocketClose and a
// later replace or revoke leave it alone even while the machine never answers the close.
function shut(ws: WebSocket, code: number, reason: string) {
  const session = attachment(ws);
  if (session) {
    try {
      ws.serializeAttachment({ ...session, closedAt: Date.now() });
    } catch {
      // Already closed.
    }
  }
  close(ws, code, reason);
}

// Closing an already-closed socket throws; that's fine here.
function close(ws: WebSocket, code: number, reason: string) {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

// Where the machine on this socket runs a route's job now (placeNow).
function placeOn(ws: WebSocket, route: Route) {
  const hello = attachment(ws)?.hello;
  return hello ? placeNow(route, hello) : null;
}

// Saves what a machine's hello says about it, and returns the machine as it was. Written only when
// it changed: a deploy reconnects every machine at once, and most report the same OS and device as
// last time.
async function saveHello(
  db: ReturnType<typeof createDb>,
  machineId: string,
  hello: NonNullable<SessionState["hello"]>,
) {
  const [machine] = await db
    .select()
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .limit(1);
  const now = new Date();
  const columns = helloColumns(hello, now);
  if (machine && helloChanged(machine, columns))
    await db.update(schema.machine).set(columns).where(eq(schema.machine.id, machineId));
  if (machine) await recordMacAppFirstUse(db, machine, hello.macAppVersion, now);
  return machine;
}
