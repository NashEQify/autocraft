// What the scheduler's leader pass (src/sched/pass.ts) reads and writes: the live tasks with what their score needs, and the
// requests that wait for a unit (queued model calls, requested workspaces, queued build tasks) with the task each serves; then
// the changed scores, as row writes (no writer lock), each guarded by the request still waiting.
// reads: tasks, item_state, item_rank, item_sessions (task, item), remote_calls (runners), jobs, workspaces, build_tasks (build)
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import type { TaskTrigger } from "../../task/contract.ts";

/** A live (queued or running) task with what its score reads. Times as stored (ISO). */
export type SchedTask = {
  id: number; repo: string; number: number; kind: string; scope: string | null; pushes: boolean; trigger: TaskTrigger;
  requestedBy: string | null; createdAt: string; sessionId: number | null;
  item: { kind: string; goal: string | null; weight: number; redMain: boolean; startedBy: string | null; approvedBy: string | null };
  /** item_rank.score (null: no rank row), and whether the task's session holds a workspace of its own. */
  rank: number | null; kept: boolean;
};
/** A queued model call: the task of its job (null: none) and its stored score. */
export type SchedCall = { id: number; task: number | null; promptId: string; score: number | null };
/** A requested workspace: its owner (an item session's: `item session <id>`), whether a volume is kept for it, and its stored score. */
export type SchedWorkspace = { id: number; owner: string | null; kept: boolean; score: number | null };
/** A queued build task: its step, the task of its job (null: none) and its priority. */
export type SchedBuild = { id: number; step: string; task: number | null; priority: number };

export type SchedRequests = { tasks: SchedTask[]; calls: SchedCall[]; workspaces: SchedWorkspace[]; builds: SchedBuild[] };

const parseTrigger = (raw: string | null): TaskTrigger => {
  try { return (JSON.parse(raw ?? "{}") ?? {}) as TaskTrigger; } catch { return {} as TaskTrigger; }
};
const num = (v: unknown): number | null => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * The live tasks (tasks_live) with their item's row, rank and live session, the queued calls (remote_calls_state), the requested
 * workspaces and the queued build tasks (build_tasks_queue), each call and build with its job's task (jobs.params.task). One wave of 4 statements.
 */
export async function loadSchedRequests(db: Db): Promise<SchedRequests> {
  const q = queryDb(db);
  const { k } = q;
  const [tasks, calls, workspaces, builds] = await db.together(() => Promise.all([
    q.all(k.selectFrom("main.tasks as t").innerJoin("main.item_state as s", (j) => j.onRef("s.repo", "=", "t.repo").onRef("s.number", "=", "t.number"))
      .leftJoin("main.item_rank as r", (j) => j.onRef("r.repo", "=", "t.repo").onRef("r.number", "=", "t.number"))
      .leftJoin("main.item_sessions as ss", (j) => j.onRef("ss.id", "=", "t.session_id").on("ss.state", "=", "live").on("ss.workspace_id", "is not", null))
      .select(["t.id", "t.repo", "t.number", "t.kind", "t.scope", "t.pushes", "t.trigger", "t.requested_by", "t.created_at", "t.session_id",
        "s.kind as item_kind", "s.goal", "s.weight", "s.red_main", "s.started_by", "s.approved_by", "r.score as rank", "ss.id as kept"])
      .where("t.state", "in", ["queued", "running"])),
    q.all(k.selectFrom("main.remote_calls as c").leftJoin("main.jobs as j", "j.id", "c.job_id")
      .select(["c.id", "c.prompt_id", "c.sched_score", kx.jsonNum(db, "j.params", "$.task").as("task")]).where("c.state", "=", "queued")),
    q.all(k.selectFrom("main.workspaces").select(["id", "owner", "pvc", "sched_score"]).where("state", "=", "requested")),
    q.all(k.selectFrom("main.build_tasks as b").leftJoin("main.jobs as j", "j.id", "b.job_id")
      .select(["b.id", "b.step", "b.priority", kx.jsonNum(db, "j.params", "$.task").as("task")]).where("b.state", "=", "queued")),
  ]));
  return {
    tasks: tasks.map((r) => ({
      id: Number(r.id), repo: r.repo, number: Number(r.number), kind: r.kind, scope: r.scope ?? null, pushes: Number(r.pushes) === 1, trigger: parseTrigger(r.trigger ?? null),
      requestedBy: r.requested_by ?? null, createdAt: r.created_at, sessionId: num(r.session_id),
      item: { kind: r.item_kind, goal: r.goal ?? null, weight: Number(r.weight), redMain: r.red_main !== null, startedBy: r.started_by ?? null, approvedBy: r.approved_by ?? null },
      rank: num(r.rank), kept: r.kept !== null,
    })),
    calls: calls.map((r) => ({ id: Number(r.id), task: num(r.task), promptId: r.prompt_id, score: num(r.sched_score) })),
    workspaces: workspaces.map((r) => ({ id: Number(r.id), owner: r.owner ?? null, kept: r.pvc !== null, score: num(r.sched_score) })),
    builds: builds.map((r) => ({ id: Number(r.id), step: r.step, task: num(r.task), priority: Number(r.priority) })),
  };
}

/** The changed values of one pass: scores of queued calls and requested workspaces (null clears one), priorities of queued build tasks. */
export type SchedWrites = {
  calls: { id: number; score: number | null }[];
  workspaces: { id: number; score: number | null }[];
  builds: { id: number; priority: number }[];
};

/**
 * Writes `w`: per table one `update … from` a JSON row set per chunk of kx.JSON_CHUNK rows, guarded by the row still waiting (a call
 * queued, a workspace requested, a build task queued), sent as one batch of row writes (no writer lock): one round trip on
 * Postgres. Returns the rows changed.
 */
export async function saveSchedScores(db: Db, w: SchedWrites): Promise<number> {
  const q = queryDb(db);
  const { k } = q;
  const qs = [
    ...kx.chunks(w.calls).map((part) => k.updateTable("main.remote_calls").from(kx.valuesTable(db, part, { id: "bigint", score: "numeric" }, "v"))
      .set((eb) => ({ sched_score: eb.ref("v.score") }))
      .whereRef("main.remote_calls.id", "=", "v.id").where("main.remote_calls.state", "=", "queued")),
    ...kx.chunks(w.workspaces).map((part) => k.updateTable("main.workspaces").from(kx.valuesTable(db, part, { id: "bigint", score: "numeric" }, "v"))
      .set((eb) => ({ sched_score: eb.ref("v.score") }))
      .whereRef("main.workspaces.id", "=", "v.id").where("main.workspaces.state", "=", "requested")),
    ...kx.chunks(w.builds).map((part) => k.updateTable("main.build_tasks").from(kx.valuesTable(db, part, { id: "bigint", priority: "bigint" }, "v"))
      .set((eb) => ({ priority: eb.fn.coalesce("v.priority", "main.build_tasks.priority") }))
      .whereRef("main.build_tasks.id", "=", "v.id").where("main.build_tasks.state", "=", "queued")),
  ];
  if (!qs.length) return 0;
  const out = await retryRows(db, () => q.batch(qs, { rows: true }));
  return out.reduce((n, r) => n + r.changes, 0);
}
