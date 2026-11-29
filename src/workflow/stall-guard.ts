// The stall guard: a started workflow, and an open merge batch, never sits still without anyone knowing why. After every planner
// pass each live workflow (item_workflows `running`) and each active merge batch must show at least one of: a queued or running job
// for it (for an item: one that names it, or a repo job of a step that works its due action; for a batch: its repo's merge job), a
// queued or leased model call or a live build task about it, a job the pass proposed for it, or a named wait whose end AutoCraft
// re-checks (a person, the contributor, CI or GitHub, a Task Runner, a registered backoff with its time, a step held for a stated
// reason). A due action alone does not count: an action that never becomes a job is the stall this guards against.
//
// An item or batch that shows none for STALL_PASSES passes in a row and STALL_GRACE_MS is re-planned from scratch (a full pass, with
// the job fingerprints that could hold it back dropped, so stale incremental state or an "unchanged since a job that handled nothing"
// record cannot hide it). Still idle in a pass after that, it is stalled: the status line says so, the health checks count it, and
// one audit row records it with the plan facts. It is re-planned at most once per REPLAN_EVERY_MS: idle again for the threshold within
// that time (the re-plan's job handled nothing for it), it is stalled, not re-planned again. It clears as soon as something moves it
// again. A stall is a bug of AutoCraft's own.
import type { WaitCode } from "../core/codes.ts";
import { isWork } from "../core/assignment.ts";
import type { Action, WaitKind } from "../core/plan.ts";
import type { PlanSet } from "../core/plan-set.ts";
import type { StallRecord } from "../data/jobs/types.ts";
import { dropItemFps, loadItemJobTrail, loadStalls, saveStalls } from "../data/jobs/index.ts";
import { addAudit } from "../data/control/index.ts";
import { bulkWrites } from "../core/plan-changes.ts";
import { loadActiveBatches } from "../data/merge/index.ts";
import { loadLiveCallItems } from "../data/runners/index.ts";
import { loadLiveTaskRefs } from "../data/build/index.ts";
import { listWorkflows } from "../data/workflow/index.ts";
import type { Db } from "../db/index.ts";
import { publishDelayMs, RUNS_WAIT_NOTE } from "../merge/batch-store.ts";
import { t } from "../i18n/index.ts";
import { batchOutrun } from "../core/rules.ts";

/**
 * Decision: two passes in a row and five minutes. Passes run on every change, so two can be seconds apart, before the job a pass
 * proposed is even queued; the planner's fallback timer is five minutes (autopilot.ts PLAN_EVERY_MS), so a quiet instance still
 * looks again within that time. A failure-detection threshold, not a pipeline wait: nothing waits on it.
 */
export const STALL_PASSES = 2;
export const STALL_GRACE_MS = 5 * 60_000;
/** Decision: one re-plan per item or batch per hour. A re-plan runs a full pass and the jobs of the lanes that work it again. */
export const REPLAN_EVERY_MS = 60 * 60_000;

/** Steps whose repo jobs work the repo's merge batches (src/runner/autopilot.ts merge lane): they count for batches, and the merge job for an item outside one only through its due merge (a direct merge, or the batch it goes into). */
const BATCH_STEPS: ReadonlySet<string> = new Set(["merge", "checks"]);

/**
 * System waits on AutoCraft's own steps: each is moved by a job, a call, a build or the workflow pass, never by the outside, so it
 * names nothing that ends it by itself. Every other system wait is external (CI, GitHub, a sync, a timer, a switch, a capacity).
 */
const OWN_WAITS: ReadonlySet<WaitCode> = new Set([
  "premerge", "verification", "batch", "leg", "hand-over", "not-handed-over", "fix-running", "ci-running", "revision", "lint", "followups", "triage", "unplanned", "no-step",
]);

/** What the guard reads of an item's plans: the PR's review-to-merge plan and the triage plan together. */
export type PlanSummary = {
  state: string;
  /** The kinds of the due work actions that may run. */
  actions: string[];
  wait: string | null; waitKind: WaitKind | null; waitCode: WaitCode | null;
  /** The PR's CI at its head ("pending" while it runs); null for an issue. */
  ci: string | null;
};

export type StallInput = {
  /** The pass's time (ms). */
  at: number;
  workflows: { id: number; repo: string; number: number; kind: "pr" | "issue"; prNumber: number | null; step: string | null }[];
  /** By `repo#number`. */
  plans: ReadonlyMap<string, PlanSummary>;
  /** Queued and running jobs, and the jobs the pass proposed; `refs`: the items each names (`repo#number`). */
  jobs: { step: string; repo: string | null; refs: string[] }[];
  /** Per step, the action kinds its lane works (autopilot.ts LANE_KINDS). */
  stepKinds: ReadonlyMap<string, ReadonlySet<string>>;
  /** Items of queued or leased model calls. */
  calls: ReadonlySet<string>;
  /** Live build tasks. */
  tasks: { id: number; repo: string; number: number | null }[];
  batches: { id: number; repo: string; state: string; prNumber: number | null; taskId: number | null; retries: number; updatedAt: string; summary: string | null; members: number[] }[];
  /** Items whose due action the pass held back for a named reason (a pause, a limit, a backoff, no Task Runner, capacity, scope), with it. */
  holds: ReadonlyMap<string, string>;
  /** Workflows whose check keeps failing: the health checks show them already. */
  failing: ReadonlySet<number>;
};

/**
 * One workflow or batch that nothing moved in the pass. `fps`: what a re-plan drops of its repo's job fingerprints, the per-item ones
 * of its `numbers` and the repo jobs' of the `steps` whose lanes work its due actions.
 */
export type Idle = {
  key: string; kind: "item" | "batch"; repo: string; number: number | null; workflowId: number | null; batchId: number | null; detail: string;
  fps: { numbers: number[]; steps: string[] };
};

const refOf = (repo: string, n: number): string => `${repo}#${n}`;

/** What the guard reads beside the pass's Plans and jobs. 4 statements in one wave, usable inside the caller's `together`. */
export async function loadStallReads(db: Db): Promise<Pick<StallInput, "workflows" | "calls" | "tasks" | "batches">> {
  const [wfs, calls, tasks, batches] = await db.together(() => Promise.all([listWorkflows(db, { states: ["running"] }), loadLiveCallItems(db), loadLiveTaskRefs(db), loadActiveBatches(db)]));
  return {
    workflows: wfs.map((w) => ({ id: w.id, repo: w.repo, number: w.number, kind: w.kind, prNumber: w.prNumber ?? null, step: w.step ?? null })),
    calls: new Set(calls.flatMap((c) => c.items.map((i) => refOf(i.repo, i.number)))),
    tasks,
    batches: batches.map((b) => ({ id: b.id, repo: b.repo, state: b.state, prNumber: b.pr_number, taskId: b.task_id, retries: b.retries, updatedAt: b.updated_at, summary: b.summary, members: b.members.map((m) => m.number) })),
  };
}

const workKinds = (actions: readonly Action[]): string[] => actions.filter((a) => isWork(a) && a.permission?.ok).map((a) => a.kind);

/** The plan summaries of the workflows' items and PRs and of the batch PRs, from the pass's Plans. */
export function planSummary(plans: Pick<PlanSet, "prs" | "items">, reads: Pick<StallInput, "workflows" | "batches">): Map<string, PlanSummary> {
  const wanted = new Set<string>();
  for (const w of reads.workflows) { wanted.add(refOf(w.repo, w.number)); if (w.prNumber !== null) wanted.add(refOf(w.repo, w.prNumber)); }
  for (const b of reads.batches) if (b.prNumber !== null) wanted.add(refOf(b.repo, b.prNumber));
  const out = new Map<string, PlanSummary>();
  for (const { facts, plan } of plans.prs) {
    const ref = refOf(facts.repo, facts.number);
    if (wanted.has(ref)) out.set(ref, { state: plan.state, actions: workKinds(plan.actions), wait: plan.wait, waitKind: plan.waitKind, waitCode: plan.waitCode ?? null, ci: facts.ci });
  }
  for (const { facts, plan } of plans.items) {
    const ref = refOf(facts.repo, facts.number);
    if (!wanted.has(ref)) continue;
    const pr = out.get(ref);
    if (!pr) { out.set(ref, { state: plan.state, actions: workKinds(plan.actions), wait: plan.wait, waitKind: plan.waitKind, waitCode: plan.waitCode ?? null, ci: null }); continue; }
    // A PR's triage actions move it too; the review-to-merge plan's wait comes first.
    pr.actions.push(...workKinds(plan.actions));
    if (pr.wait === null && plan.wait !== null) Object.assign(pr, { wait: plan.wait, waitKind: plan.waitKind, waitCode: plan.waitCode ?? null });
  }
  return out;
}

/** Whether the plan names a wait that something outside AutoCraft's own steps ends. */
function namedWait(p: PlanSummary): boolean {
  if (p.ci === "pending") return true;
  if (p.wait === null || p.waitKind === null) return false;
  if (p.waitKind !== "system") return true;
  return p.waitCode == null || !OWN_WAITS.has(p.waitCode);
}

const planText = (ref: string, p: PlanSummary | undefined): string =>
  !p ? `${ref}: no plan` : `${ref}: state ${p.state}, actions [${p.actions.join(", ")}], wait ${p.wait ?? "-"}${p.waitCode ? ` (${p.waitCode})` : ""}, CI ${p.ci ?? "-"}`;

/** The workflows and batches nothing moves in this pass. Pure. */
export function idleOf(x: StallInput): Idle[] {
  const out: Idle[] = [];
  const jobRefs = new Set(x.jobs.flatMap((j) => j.refs));
  const taskRefs = new Set(x.tasks.flatMap((k) => (k.number === null ? [] : [refOf(k.repo, k.number)])));
  const liveTasks = new Set(x.tasks.map((k) => k.id));
  // Repo jobs that name no item work every item of their repo whose due action their lane takes.
  const repoJobs = x.jobs.filter((j) => j.repo !== null && !j.refs.length && !BATCH_STEPS.has(j.step));
  const batchJobRepos = new Set(x.jobs.filter((j) => j.repo !== null && BATCH_STEPS.has(j.step)).map((j) => j.repo!));
  const mergeJobRepos = new Set(x.jobs.filter((j) => j.repo !== null && j.step === "merge").map((j) => j.repo!));

  const idleBatches = new Set<number>();
  for (const b of x.batches) {
    const pr = b.prNumber === null ? undefined : x.plans.get(refOf(b.repo, b.prNumber));
    const moving = batchJobRepos.has(b.repo) || (b.taskId !== null && liveTasks.has(b.taskId)) || pr?.ci === "pending"
      || (b.prNumber !== null && (jobRefs.has(refOf(b.repo, b.prNumber)) || x.calls.has(refOf(b.repo, b.prNumber))))
      // Waits that end by themselves or by a person: the push retry's time, the approval of the batch PR's runs, the rebuild of a batch
      // the default branch outran (its note names the time).
      || (b.prNumber === null && x.at - Date.parse(b.updatedAt) < publishDelayMs(b.retries)) || b.summary === RUNS_WAIT_NOTE || batchOutrun(b.summary);
    if (moving) continue;
    idleBatches.add(b.id);
    out.push({
      key: `batch:${b.id}`, kind: "batch", repo: b.repo, number: b.prNumber, workflowId: null, batchId: b.id,
      fps: { numbers: b.prNumber === null ? [] : [b.prNumber], steps: [...BATCH_STEPS] },
      detail: `batch #${b.id} ${b.state}, PR ${b.prNumber === null ? "-" : `#${b.prNumber}`}, members [${b.members.map((m) => `#${m}`).join(", ")}], CI ${pr?.ci ?? "-"}${b.summary ? `, ${b.summary}` : ""}`,
    });
  }
  const batchOf = new Map<string, (typeof x.batches)[number]>();
  for (const b of x.batches) for (const m of b.members) batchOf.set(refOf(b.repo, m), b);
  // A repo whose train has a batch that moves: the merges due there wait for it.
  const trainRepos = new Set(x.batches.filter((b) => !idleBatches.has(b.id)).map((b) => b.repo));

  for (const w of x.workflows) {
    const refs = [refOf(w.repo, w.number), ...(w.prNumber !== null && w.prNumber !== w.number ? [refOf(w.repo, w.prNumber)] : [])];
    if (x.failing.has(w.id)) continue;
    const moves = refs.some((ref) => {
      if (jobRefs.has(ref) || x.calls.has(ref) || taskRefs.has(ref) || x.holds.has(ref)) return true;
      const p = x.plans.get(ref);
      const batch = batchOf.get(ref);
      if (batch) return !idleBatches.has(batch.id);
      if (!p) return false;
      if (namedWait(p)) return true;
      if (p.actions.includes("merge") && (trainRepos.has(w.repo) || mergeJobRepos.has(w.repo))) return true;
      return repoJobs.some((j) => j.repo === w.repo && p.actions.some((k) => x.stepKinds.get(j.step)?.has(k)));
    });
    if (moves) continue;
    const batch = refs.map((r) => batchOf.get(r)).find((b) => b !== undefined);
    const due = refs.flatMap((r) => x.plans.get(r)?.actions ?? []);
    const steps = [...x.stepKinds].filter(([, kinds]) => due.some((k) => kinds.has(k))).map(([step]) => step).sort();
    out.push({
      key: `item:${refs[0]}`, kind: "item", repo: w.repo, number: w.number, workflowId: w.id, batchId: batch?.id ?? null,
      fps: { numbers: [...new Set([w.number, ...(w.prNumber !== null ? [w.prNumber] : [])])], steps },
      detail: [`workflow ${w.id} at step ${w.step ?? "-"}`, ...refs.map((r) => planText(r, x.plans.get(r))), ...(batch ? [`its merge batch #${batch.id} is stalled`] : [])].join("; "),
    });
  }
  return out;
}

/**
 * What the runner keeps of each idle workflow or batch between passes, and of each re-planned one for REPLAN_EVERY_MS after its
 * re-plan also while it moves. `passes`: idle passes in a row, 0 while it moves; `moved`: it moved since its re-plan; `fps` as on Idle.
 */
export type Tracked = StallRecord & { passes: number; moved?: boolean; fps?: Idle["fps"] };

export type Tracking = {
  next: Map<string, Tracked>;
  /** To re-plan from scratch now. */
  replan: Tracked[];
  /** Stalled in this pass, for the first time in this stall: one audit row each. */
  stalled: Tracked[];
  /** Stalled before, moving again. */
  cleared: Tracked[];
};

/**
 * Moves the tracked entries on with one pass's idle list. `at` is the pass's time: a pass that began before the re-plan was
 * written does not count as the pass after it. `last`: the last thing that happened to each, read by the caller. Pure.
 */
export function trackStalls(prev: ReadonlyMap<string, Tracked>, idle: readonly Idle[], at: number, last: (i: Idle) => string | null = () => null): Tracking {
  const next = new Map<string, Tracked>(), replan: Tracked[] = [], stalled: Tracked[] = [], cleared: Tracked[] = [];
  const iso = new Date(at).toISOString();
  for (const i of idle) {
    const was = prev.get(i.key);
    // Idle again after moving: the threshold counts from now.
    const e: Tracked = was && was.passes > 0
      ? { ...was, passes: was.passes + 1, detail: i.detail, workflowId: i.workflowId, batchId: i.batchId, fps: i.fps }
      : was
        ? { ...was, since: iso, passes: 1, detail: i.detail, workflowId: i.workflowId, batchId: i.batchId, fps: i.fps }
        : { key: i.key, kind: i.kind, repo: i.repo, number: i.number, workflowId: i.workflowId, batchId: i.batchId, since: iso, replannedAt: null, stalledAt: null, last: null, detail: i.detail, passes: 1, fps: i.fps };
    const past = e.passes >= STALL_PASSES && at - Date.parse(e.since) >= STALL_GRACE_MS;
    // A re-plan's room: none yet, or the last one is an hour old and it moved after it.
    const mayReplan = e.replannedAt === null || (e.moved === true && at - Date.parse(e.replannedAt) >= REPLAN_EVERY_MS);
    if (mayReplan) {
      if (past) { e.replannedAt = iso; e.moved = false; replan.push(e); }
    } else if (e.stalledAt === null && at > Date.parse(e.replannedAt!) && (!e.moved || past)) {
      // Still idle in the pass after its re-plan, or idle again for the threshold after the re-plan's work handled nothing for it.
      e.stalledAt = iso;
      e.last = last(i);
      stalled.push(e);
    }
    next.set(i.key, e);
  }
  for (const [k, e] of prev) {
    if (next.has(k)) continue;
    if (e.stalledAt !== null) cleared.push(e);
    // A re-planned entry is kept while it moves, for its next idle spell within the hour.
    if (e.replannedAt !== null && at - Date.parse(e.replannedAt) < REPLAN_EVERY_MS) next.set(k, { ...e, passes: 0, moved: true, stalledAt: null, last: null });
  }
  return { next, replan, stalled, cleared };
}

/** The entries to store: the stalled ones. */
export const storedStalls = (m: ReadonlyMap<string, Tracked>): StallRecord[] =>
  [...m.values()].filter((e) => e.stalledAt !== null).map(({ passes: _, moved: _m, fps: _f, ...e }) => e).sort((a, b) => a.since.localeCompare(b.since) || a.key.localeCompare(b.key));

/** Entries as a new runner takes them over from the stored mark: stalled already, so their stall is not recorded again. Stored entries have no `fps`: a re-plan of one drops none. */
export const resumedStalls = (stored: readonly StallRecord[]): Map<string, Tracked> => new Map(stored.map((s) => [s.key, { ...s, passes: STALL_PASSES }]));

/** The status line of a stalled workflow, in the reader's words. */
export const stallLine = (s: Pick<StallRecord, "since">): string =>
  t("Stalled: no step can run and nothing it waits for is known (since {time} UTC)", { time: s.since.slice(11, 16) });

/** The runner's state of the guard: the tracked entries and what it stored last. Undefined before its first pass (then it takes the stored mark over). */
export type GuardState = { tracked: Map<string, Tracked>; stored: string };

/**
 * Runs the guard on one planner pass's idle list: re-plans what has been idle past the threshold (a full pass, the job fingerprints
 * that could hold it back dropped), records each new stall once in the audit with its plan facts and the last thing that happened to it, and
 * stores the stalled entries for the status lines, the health checks and the `stalls` command. Returns the new state, and whether
 * the planner should pass again at once (a re-plan was written).
 */
export async function guardPass(db: Db, prev: GuardState | undefined, pass: { at: number; idle: Idle[] }, log: (line: string) => void): Promise<{ state: GuardState; replan: boolean }> {
  const was = prev ?? { tracked: resumedStalls(await loadStalls(db)), stored: "" };
  const ends = new Map<string, string>();
  const tracking = trackStalls(was.tracked, pass.idle, pass.at, (i) => ends.get(i.key) ?? null);
  // The last thing that happened to each new stall: the newest job that handled the item, or the batch's own last change.
  if (tracking.stalled.length) {
    const items = tracking.stalled.filter((e) => e.kind === "item" && e.number !== null);
    const trail = await loadItemJobTrail(db, items.map((e) => ({ repo: e.repo, number: e.number! })));
    for (const e of tracking.stalled) {
      const last = e.kind === "item" ? trail.get(`${e.repo}#${e.number}`)?.at(-1) : undefined;
      e.last = last ? `job ${last.job_id} at ${last.at.slice(0, 16)}: ${last.outcome ?? "handled"}` : e.kind === "batch" ? `batch #${e.batchId}: ${e.detail}` : "no job has handled it";
    }
  }
  if (tracking.replan.length) {
    const items = tracking.replan.map((e) => ({ repo: e.repo, numbers: e.fps?.numbers ?? [], steps: e.fps?.steps ?? [] }));
    await bulkWrites(db, "stall guard", async () => { await dropItemFps(db, items); });
    for (const e of tracking.replan) log(`stall guard: ${e.key} has had no job, call or named wait since ${e.since.slice(11, 16)} UTC; re-planning from scratch (${e.detail})`);
  }
  if (tracking.stalled.length) {
    await addAudit(db, tracking.stalled.map((e) => ({
      login: "pipeline", action: "stall", target: e.kind === "item" ? `${e.repo}#${e.number}` : `${e.repo} batch #${e.batchId}`,
      details: { kind: e.kind, workflow: e.workflowId, batch: e.batchId, since: e.since, replannedAt: e.replannedAt, last: e.last, plan: e.detail },
    })));
    for (const e of tracking.stalled) log(`stall guard: ${e.key} is stalled since ${e.since.slice(11, 16)} UTC, also after a re-plan: ${e.detail}; last: ${e.last}`);
  }
  for (const e of tracking.cleared) log(`stall guard: ${e.key} moves again (stalled since ${e.since.slice(11, 16)} UTC)`);
  const list = storedStalls(tracking.next), value = JSON.stringify(list);
  if (value !== was.stored) await saveStalls(db, list);
  return { state: { tracked: tracking.next, stored: value }, replan: tracking.replan.length > 0 };
}
