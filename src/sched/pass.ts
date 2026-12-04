// The scheduler's leader pass (the resource-aware scheduler, step 3): every CORE_EVERY_MS, and soon after a job or build task ends
// or the model queue moves (src/runner/runner.ts schedTick), it scores every live task once (src/sched/score.ts) and stores the
// score of each waiting request where its dispatcher reads it: remote_calls.sched_score of a queued call, workspaces.sched_score
// of a requested workspace, and build_tasks.priority of a queued gate build, in bands above pr-build, warm and nightly. Only the
// values that changed are written, as row writes (no writer lock). Budget: PASS_CPU_MS of CPU and PASS_ROUND_TRIPS round trips;
// a pass over it says so in the runner's log, beside the stalls.
import type { Db } from "../db/index.ts";
import { loadSchedRequests, saveSchedScores, type SchedRequests, type SchedTask, type SchedWrites } from "../data/sched/index.ts";
import { itemSessionOf } from "../build/workspaces.ts";
import { BUILD_STAGES } from "./estimates.ts";
import { loadScoreContext } from "./score-read.ts";
import { priorityOf, quantize, score, taskInput, TRAIN_PRIORITY, type ScoreCtx, type ScoreInput } from "./score.ts";
import type { Task, TaskKind } from "../task/contract.ts";
import type { ItemRow } from "../item/contract.ts";

/** The CPU a pass may take, in ms, and the round trips it may make. */
export const PASS_CPU_MS = 50;
export const PASS_ROUND_TRIPS = 3;
/** The merge train's own build steps: a car's tip (src/merge/train/ci.ts) and a repin (src/merge/train/repin.ts REPIN_STEP). */
export const TRAIN_STEPS: readonly string[] = ["merge-batch", "merge-repin"];
/** The model call of a task's push check (src/task/push-check.ts): its stage is push-check, every other call's is calls. */
const PUSH_CHECK_PROMPT = "task.push-check";

export type PassResult = {
  /** Each live task's score at its first stage, by task id: the runner's task-job order reads it. */
  scores: Map<number, number>;
  /** Rows changed. */
  written: number;
  /** CPU of the scoring, ms, and the pass's round trips and statements. */
  cpuMs: number;
  roundTrips: number;
  statements: number;
};

const byLogin = (login: string | null) => (login === null ? null : { login, at: "", via: "github" as const });

/** A SchedTask as the score reads it, at stage `from`. */
function inputOf(t: SchedTask, from?: string): ScoreInput {
  const task = { item: { repo: t.repo, number: t.number }, kind: t.kind as TaskKind, scope: t.scope as Task["scope"], pushes: t.pushes, trigger: t.trigger, requestedBy: byLogin(t.requestedBy), createdAt: t.createdAt };
  const row = {
    kind: t.item.kind as ItemRow["kind"], goal: t.item.goal as ItemRow["goal"], weight: t.item.weight, redMain: t.item.redMain ? [] : null,
    approved: byLogin(t.item.approvedBy), started: byLogin(t.item.startedBy),
  };
  return taskInput(task, row, { rank: t.rank, kept: t.kept }, from);
}

/**
 * The scores of one pass and the values that changed, from the rows read. Pure. A request whose task is not live keeps a NULL
 * score (one it had is cleared); a build task is banded only when it is a gate build of a live task (BUILD_STAGES) or one of the
 * merge train's (TRAIN_STEPS), and never when its priority is below 0 (pr-build, warm, nightly).
 */
export function planScores(rows: SchedRequests, ctx: ScoreCtx, nowMs: number): { scores: Map<number, number>; writes: SchedWrites } {
  const tasks = new Map(rows.tasks.map((t) => [t.id, t]));
  const bySession = new Map(rows.tasks.flatMap((t) => (t.sessionId === null ? [] : [[t.sessionId, t] as const])));
  const scores = new Map(rows.tasks.map((t) => [t.id, score(inputOf(t), ctx, nowMs)]));
  const at = (t: SchedTask | undefined, from: string, kept?: boolean): number | null => {
    if (!t) return null;
    const i = inputOf(t, from);
    return quantize(score(kept === undefined ? i : { ...i, kept }, ctx, nowMs));
  };
  const writes: SchedWrites = { calls: [], workspaces: [], builds: [] };
  for (const c of rows.calls) {
    const s = at(c.task === null ? undefined : tasks.get(c.task), c.promptId === PUSH_CHECK_PROMPT ? "push-check" : "calls");
    if (s !== c.score) writes.calls.push({ id: c.id, score: s });
  }
  for (const w of rows.workspaces) {
    const session = itemSessionOf(w);
    const s = at(session === null ? undefined : bySession.get(session), w.kept ? "session" : "seed", w.kept);
    if (s !== w.score) writes.workspaces.push({ id: w.id, score: s });
  }
  for (const b of rows.builds) {
    if (b.priority < 0) continue;
    let p: number | null = null;
    if (TRAIN_STEPS.includes(b.step)) p = TRAIN_PRIORITY;
    else if (BUILD_STAGES.includes(b.step) && b.task !== null && tasks.has(b.task)) p = priorityOf(score(inputOf(tasks.get(b.task)!, b.step), ctx, nowMs));
    if (p !== null && p !== b.priority) writes.builds.push({ id: b.id, priority: p });
  }
  return { scores, writes };
}

const cpuNow = (): number => {
  const u = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** One pass at `nowMs`: one read wave (the context's cached reads join it), the scoring, and one batch of the changed rows. */
export async function schedPass(db: Db, nowMs: number, o: { log?: (line: string) => void } = {}): Promise<PassResult> {
  let cpuMs = 0;
  const { value, stats } = await db.meter(async () => {
    const [rows, ctx] = await db.together(() => Promise.all([loadSchedRequests(db), loadScoreContext(db, nowMs)]));
    const cpu = cpuNow();
    const plan = planScores(rows, ctx, nowMs);
    cpuMs = cpuNow() - cpu;
    const n = plan.writes.calls.length + plan.writes.workspaces.length + plan.writes.builds.length;
    const written = n ? await saveSchedScores(db, plan.writes) : 0;
    return { scores: plan.scores, written, requests: rows.calls.length + rows.workspaces.length + rows.builds.length };
  });
  const out: PassResult = { scores: value.scores, written: value.written, cpuMs, roundTrips: stats.roundTrips, statements: stats.statements };
  if (cpuMs > PASS_CPU_MS || stats.roundTrips > PASS_ROUND_TRIPS) {
    o.log?.(`scheduler pass over budget: ${cpuMs.toFixed(1)} ms CPU (budget ${PASS_CPU_MS}), ${stats.roundTrips} round trips (budget ${PASS_ROUND_TRIPS}), `
      + `${value.scores.size} tasks, ${value.requests} requests, ${value.written} rows written`);
  }
  return out;
}
