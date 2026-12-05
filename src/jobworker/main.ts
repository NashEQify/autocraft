// The job worker (`autocraft-server jobworker serve`): a process of its own Deployment that claims queued jobs and runs them, so
// the runner keeps only its singletons. It registers and beats into `job_workers` every BEAT_MS, and passes on each `jobs_ready`
// notification and every POLL_MS behind it. A pass records the ends of its jobs, stops those cancelled, past their deadline or whose
// lease another holder took, wakes the parked jobs whose time came (wakeDue) and takes back the running jobs whose lease ran out
// (reclaimExpired), both of which any worker may do at any time. Then, while the setting job_host is `workers`, the pipeline does not
// drain and its event-loop delay and memory are under WORKER_LAG_MAX_MS and workerMaxMb, it claims up to its room
// (AUTOCRAFT_JOB_WORKER_JOBS) with claimReady, whose block rules in the database keep exclusive steps one at a time across workers.
// Its jobs run in this process (src/runner/job-host.ts, mode `inproc`); a step flagged `isolate` runs in a process of its own.
// It hosts workspace tool calls as a pool worker does (src/build/workspace-host.ts) while job_host is `workers`.
//
// On SIGTERM it marks itself draining and claims nothing more; each job is stopped as SIGTERM stopped its process: a wait that can
// park parks (stopParking), the others resume as after a stop (endJob), which gives their leases up. It gives up the tool host's
// serve leases, removes its row and exits, within AUTOCRAFT_STOP_TIMEOUT. A job whose ended work does not unwind (stuck) makes it
// claim nothing more and exit once its jobs have ended, for its Deployment to start a fresh one.
import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { startWorkspaceHost, toolHostMode, type WorkspaceHost } from "../build/workspace-host.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import {
  beatJobWorker, claimReady, countQueuedRuns, JOBS_READY_CHANNEL, loadLogCursors, loadRunningStates, removeJobWorker, setPids,
} from "../data/jobs/index.ts";
import type { Db } from "../db/index.ts";
import { closeDb, dbTarget, openDb, setDbRole } from "../db/open.ts";
import { envVar } from "../env.ts";
import { dbReady, PROBE_HEADERS, startHealthServer } from "../health.ts";
import { CALLER_STALE_MS } from "../remote/room.ts";
import { AUTOPILOT_USER } from "../runner/autopilot.ts";
import { codeVersion } from "../runner/core-health.ts";
import type { DeadlineLimits } from "../runner/deadlines.ts";
import { JobHost } from "../runner/job-host.ts";
import { JobLogCopy, logsDir } from "../runner/job-log.ts";
import { watchJobStalls } from "../runner/job-run.ts";
import { routeConsoleToJobs } from "../runner/job-scope.ts";
import { reclaimExpired } from "../runner/lifecycle.ts";
import { wakeDueJobs } from "../runner/park.ts";
import { workerMaxMb } from "../runner/pool.ts";
import { SAVED_STATE_VERSION } from "../runner/saved-state.ts";
import { claimRulesOf, loadSteps } from "../runner/steps.ts";
import { BEAT_MS, HOST_CLOSE_MS, WORKER_LAG_MAX_MS } from "../runner/worker-main.ts";

/** How often a worker passes when no `jobs_ready` notification wakes it (on SQLite, always). */
export const POLL_MS = 2000;
/** Jobs a worker runs at once (AUTOCRAFT_JOB_WORKER_JOBS, default 24). */
export const jobWorkerRoom = (): number => Number(envVar("JOB_WORKER_JOBS")) || 24;

export type JobWorkerOptions = {
  db: Db;
  /** Database the processes of its isolated jobs open (a SQLite path or a postgres:// URL). */
  dbTarget: string;
  /** The directory of the jobs' log files. */
  logs: string;
  /** This process as the holder of its jobs' leases (default holderId()). Tests run several workers in one process. */
  holder?: string;
  /** Jobs it runs at once (default jobWorkerRoom()). */
  room?: number;
  /** Time between passes without a notification (default POLL_MS). */
  pollMs?: number;
  /** Time a job gets to stop before it is killed (default 10 s). */
  killAfterMs?: number;
  /** How long an ended job's leftover work may run on before the worker drains (default SETTLE_MS). */
  settleMs?: number;
  log?: (line: string) => void;
};

export class JobWorker {
  readonly db: Db;
  /** Runs the jobs this worker claims and supervises them until they end. */
  readonly host: JobHost;
  readonly room: number;
  /** It stops: it claims nothing more, and its row says so. */
  draining = false;
  /** A job's ended work still runs (onStuck): it claims nothing more and exits once its jobs have ended. */
  stuck = false;
  /** The setting job_host as its last pass read it. */
  jobHost: "runner" | "workers" = "runner";
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly lag = monitorEventLoopDelay({ resolution: 20 });
  private lagMs = 0;
  private rssMb = 0;
  private readonly startedAt = new Date().toISOString();
  private toolHost: WorkspaceHost | null = null;
  private readonly hostStop = new AbortController();
  private wake: (() => void) | null = null;
  private stopped: Promise<void> | null = null;

  constructor(o: JobWorkerOptions) {
    this.db = o.db;
    this.log = o.log ?? ((l) => console.log(`jobworker: ${l}`));
    this.room = o.room ?? jobWorkerRoom();
    this.pollMs = o.pollMs ?? POLL_MS;
    mkdirSync(o.logs, { recursive: true });
    this.host = new JobHost({
      db: o.db, dbTarget: o.dbTarget, logs: o.logs, killAfterMs: o.killAfterMs ?? 10_000, log: this.log,
      ...(o.holder !== undefined && { holder: o.holder }), ...(o.settleMs !== undefined && { settleMs: o.settleMs }),
      onStuck: (id) => this.onStuck(id),
    });
    this.lag.enable();
  }

  /** This worker as the holder of its jobs' leases and its row's id. */
  get holder(): string {
    return this.host.holder;
  }

  private onStuck(id: number): void {
    if (!this.stuck) this.log(`job ${id}: its work still runs after its end; claiming nothing more, exiting once the other jobs have ended`);
    this.stuck = true;
    this.wake?.();
  }

  /** Whether it claims new jobs now: not stopping, no stuck job, its event-loop delay and memory under their limits. */
  mayClaim(): boolean {
    return !this.draining && !this.stuck && !this.host.stopping && this.lagMs < WORKER_LAG_MAX_MS && this.rssMb < workerMaxMb();
  }

  /** Reads its event-loop delay (p99 since the last beat) and memory, and writes its row. */
  async beat(): Promise<void> {
    this.lagMs = Math.round(this.lag.percentile(99) / 1e6);
    this.lag.reset();
    this.rssMb = Math.round(process.memoryUsage().rss / 2 ** 20);
    await beatJobWorker(this.db, {
      id: this.holder, version: codeVersion(), saved_version: SAVED_STATE_VERSION, started_at: this.startedAt, beat_at: new Date().toISOString(),
      active: this.host.running.size, room: this.room, rss_mb: this.rssMb, lag_ms: this.lagMs, draining: this.draining || this.stuck,
    });
  }

  /** Runs one part of a pass; a failure is logged and the pass goes on. */
  private async part(name: string, fn: () => Promise<unknown>): Promise<void> {
    try { await fn(); } catch (e) { this.log(`${name}: ${(e as Error)?.message ?? String(e)}`); }
  }

  /** One pass (see the module comment). Returns the ids of the jobs it claimed. */
  async pass(): Promise<number[]> {
    const { db, host } = this;
    await this.part("ends", () => host.recordEnds());
    await this.part("running", async () => {
      const mine = [...host.running.keys()];
      if (mine.length) await host.checkRunning(await loadRunningStates(db, mine, Date.now(), CALLER_STALE_MS));
      await host.copyRunningLogs();
    });
    await this.part("wake parked jobs", () => wakeDueJobs(db));
    await this.part("expired job leases", () => reclaimExpired(db, { skip: (id) => host.mine(id), stop: (r) => host.stopLeft(r), log: this.log }));
    const cfg = await freshConfig(db, [SETTINGS.jobHost.name, SETTINGS.pipelineEnabled.name, SETTINGS.stepParallel.name, SETTINGS.sessionCapMinutes.name]);
    this.jobHost = cfg.jobHost;
    // While the pipeline drains nothing new starts; automatic jobs wait while it is off (as the runner's start pass).
    if (cfg.jobHost !== "workers" || cfg.pipelineDraining || !this.mayClaim()) return [];
    const free = this.room - host.running.size;
    if (free <= 0) return [];
    const steps = await loadSteps();
    const claimed = await claimReady(db, {
      holder: this.holder, limit: free,
      rules: (job) => {
        const step = steps.get(job.step);
        // An unknown step is the runner's to fail; a job woken right after it parked here waits until its end is recorded.
        if (!step || host.mine(job.id) || (job.requested_by === AUTOPILOT_USER && !cfg.pipelineEnabled)) return null;
        return claimRulesOf(job, step, steps, cfg.stepParallel, host.logPath(job.id));
      },
    });
    if (!claimed.length) return [];
    const cursors = await loadLogCursors(db, claimed.filter((c) => c.resumes > 0).map((c) => c.id));
    const limits: DeadlineLimits = { sessionCapMinutes: cfg.sessionCapMinutes };
    for (const c of claimed) {
      const step = steps.get(c.step)!;
      const logPath = host.logPath(c.id);
      const started = await host.start(c, step.name, c.epoch, logPath, JobLogCopy.open(c.id, logPath, cursors.get(c.id)), host.deadline(step.name, c.limit ?? undefined, limits), limits, step.isolate ? "spawn" : "inproc");
      // A process of its own: one that takes over on this machine stops what it left by its pid.
      if (started?.pid) await setPids(db, [{ id: c.id, pid: started.pid }]).catch((e: unknown) => this.log(`job ${c.id}: pid not stored: ${(e as Error).message}`));
    }
    return claimed.map((c) => c.id);
  }

  /** Passes on each `jobs_ready` notification and every `pollMs` until `signal` aborts or a stuck job's worker has no job left, then stops. */
  async serve(signal: AbortSignal): Promise<void> {
    const db = this.db;
    // Serves leased model calls' workspace tool calls under workspace_tool_host `pool` while jobs run on workers; a worker whose
    // event loop lags, or that drains, takes no new workspace.
    this.toolHost = startWorkspaceHost(db, this.hostStop.signal, {
      holder: this.holder,
      accepting: async () => !this.hostStop.signal.aborted && !this.draining && !this.stuck && this.lagMs < WORKER_LAG_MAX_MS && this.jobHost === "workers" && (await toolHostMode(db)) === "pool",
      log: this.log,
    });
    const ready = db.listen(JOBS_READY_CHANNEL, () => this.wake?.());
    await this.beat().catch((e: unknown) => this.log(`beat: ${(e as Error).message}`));
    const beats = setInterval(() => void this.beat().catch((e: unknown) => this.log(`beat: ${(e as Error).message}`)), BEAT_MS);
    try {
      while (!signal.aborted && !(this.stuck && !this.host.running.size)) {
        try {
          await this.pass();
        } catch (e) {
          this.log(`pass: ${(e as Error)?.stack ?? String(e)}`);
        }
        await new Promise<void>((resolve) => {
          const done = (): void => { clearTimeout(t); signal.removeEventListener("abort", done); this.wake = null; resolve(); };
          const t = setTimeout(done, this.pollMs);
          this.wake = done;
          signal.addEventListener("abort", done, { once: true });
        });
      }
    } finally {
      clearInterval(beats);
      ready?.off();
      await this.stop();
    }
  }

  /**
   * Claims nothing more (its row says draining), gives the tool host's serve leases up (at most HOST_CLOSE_MS) while each running
   * job stops and its end is recorded (a parkable wait parks, the rest resume as after a stop), then removes its row.
   */
  stop(): Promise<void> {
    this.stopped ??= (async () => {
      this.draining = true;
      await this.beat().catch((e: unknown) => this.log(`beat: ${(e as Error).message}`));
      this.hostStop.abort();
      let timer: NodeJS.Timeout | undefined;
      // The database may be gone: the leases then run out, and another worker takes them over.
      const closed = Promise.race([this.toolHost?.close().catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, HOST_CLOSE_MS); })]);
      await this.host.stop();
      await closed;
      clearTimeout(timer);
      this.lag.disable();
      await removeJobWorker(this.db, this.holder).catch((e: unknown) => this.log(`row not removed: ${(e as Error).message}`));
      if (this.host.unrecorded.size) this.log(`${this.host.unrecorded.size} job ends not recorded; their leases run out and another worker takes them back`);
    })();
    return this.stopped;
  }

  /** The metrics in Prometheus text: the queued runs waiting for a worker, and this worker's running jobs. */
  async metrics(): Promise<string> {
    const waiting = await countQueuedRuns(this.db);
    return [
      "# HELP autocraft_job_runs_waiting Job runs queued and not claimed by any worker yet.",
      "# TYPE autocraft_job_runs_waiting gauge",
      `autocraft_job_runs_waiting ${waiting}`,
      "# HELP autocraft_job_runs_active Job runs this worker runs now.",
      "# TYPE autocraft_job_runs_active gauge",
      `autocraft_job_runs_active ${this.host.running.size}`,
      "",
    ].join("\n");
  }

  /** Answers GET /metrics (metrics); false for any other request. */
  async serveMetrics(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/metrics") return false;
    const body = await this.metrics();
    res.writeHead(200, { ...PROBE_HEADERS, "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return true;
  }
}

/**
 * `autocraft-server jobworker serve`: the worker on the database role `jobworker`, with the probes and /metrics on
 * AUTOCRAFT_HEALTH_LISTEN when it is set (ready while the database answers and it does not drain). Exits 1 after a stuck job.
 */
export async function jobWorkerMain(): Promise<number> {
  setDbRole("jobworker");
  // Each in-process job's output goes to its own log.
  routeConsoleToJobs();
  const db = await openDb();
  const worker = new JobWorker({ db, dbTarget: dbTarget(), logs: logsDir(), pollMs: Number(envVar("JOB_WORKER_POLL_MS")) || POLL_MS });
  const stopStalls = watchJobStalls(() => [...worker.host.running.keys()].map(String));
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());
  // Each job gets its kill time to stop; a stop that takes longer than the bound exits anyway, and the leases it held run out.
  const stopMs = (Number(envVar("STOP_TIMEOUT")) || 25) * 1000;
  ac.signal.addEventListener("abort", () => void setTimeout(() => (console.error("jobworker: stop timed out; exiting"), process.kill(process.pid, "SIGKILL")), stopMs).unref(), { once: true });
  const listen = envVar("HEALTH_LISTEN");
  const health = listen
    ? await startHealthServer(listen, async () => !worker.draining && !worker.stuck && await dbReady(db), () => (worker.draining ? "draining" : `${worker.host.running.size} jobs`), (req, res) => worker.serveMetrics(req, res)).then(
        (h) => (console.log(`jobworker: health endpoints and /metrics on ${h.url}`), h),
        (e: Error) => (console.error(`jobworker: health listener not started: ${e.message}`), null),
      )
    : null;
  console.log(`jobworker: started as ${worker.holder}, ${worker.room} jobs at once`);
  try {
    await worker.serve(ac.signal);
  } finally {
    stopStalls();
    await health?.close();
    await closeDb();
  }
  console.log("jobworker: stopped");
  return worker.stuck ? 1 : 0;
}
