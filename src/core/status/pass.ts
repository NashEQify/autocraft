// The planner pass's part of the item state machine: the workflows and work leases it reads beside the plan, the derived rows, and
// what they change in `item_status`. The pass writes the diff in the transaction of the plan cache.
import { authorAsk, type ItemWorkflow } from "../../workflow/types.ts";
import { listWorkflows } from "../../data/workflow/index.ts";
import { loadItemLeases } from "../../data/jobs/index.ts";
import { diffItemStatus, loadItemStatus, type ItemStatusRow, type StatusDiff } from "../../data/planner/index.ts";
import type { Db } from "../../db/index.ts";
import { stepMaxMin } from "../../stages/registry.ts";
import { deriveAll, type Executors, type GateNote, type JobRef, type LaneMark, type StaleJob, type StateInput, type WorkflowView } from "./derive.ts";

export type StatusPassInput = {
  inputs: readonly StateInput[];
  jobs: readonly JobRef[];
  kindsOfStep: Executors["kindsOfStep"]; stepsOfKind: Executors["stepsOfKind"];
  lanes?: ReadonlyMap<string, readonly LaneMark[]>;
  gates?: Readonly<Record<string, GateNote>>;
  /** The stored rows, when the pass read them in its wave. */
  stored?: Map<string, ItemStatusRow>;
  nowMs: number;
};

const ref = (repo: string, number: number): string => `${repo}#${number}`;

const viewOf = (w: ItemWorkflow): WorkflowView => {
  const a = authorAsk(w);
  return {
    state: w.state, startedBy: w.startedBy, approvedBy: w.approvedBy, takenBy: w.takenBy ?? null, recAt: w.recAt ?? null,
    ask: a ? { at: a.at, posted: !!a.posted, unsent: a.unsent ?? null } : null, stoppedBy: w.stoppedBy ?? null, stoppedAt: w.stoppedAt ?? null,
  };
};

/** Each workflow under its item, and an issue's also under its implementation PR unless the PR has its own; newer rows win. */
export function byItem(rows: readonly ItemWorkflow[]): Map<string, WorkflowView> {
  const own = new Map<string, WorkflowView>(), viaIssue = new Map<string, WorkflowView>();
  for (const w of rows) {
    own.set(ref(w.repo, w.number), viewOf(w));
    if (w.kind === "issue" && w.prNumber !== null) viaIssue.set(ref(w.repo, w.prNumber), viewOf(w));
  }
  for (const [k, v] of viaIssue) if (!own.has(k)) own.set(k, v);
  return own;
}

/**
 * The live workflows, the latest ended one of each held or backlogged item (an issue's under its PR too) and the items' work
 * leases. 4 statements in one wave.
 */
export async function loadStatusFacts(db: Db, parked: readonly { repo: string; number: number }[]): Promise<{ workflows: Map<string, WorkflowView>; ended: Map<string, WorkflowView>; leases: Map<string, number> }> {
  const states = ["stopped", "backlog"] as const;
  const [live, own, ofPr, leases] = await db.together(() => Promise.all([
    listWorkflows(db, { live: true }),
    parked.length ? listWorkflows(db, { refs: [...parked], states: [...states] }) : Promise.resolve([]),
    parked.length ? listWorkflows(db, { prs: [...parked], states: [...states] }) : Promise.resolve([]),
    loadItemLeases(db),
  ]));
  return { workflows: byItem(live), ended: byItem([...own, ...ofPr].sort((a, b) => a.id - b.id)), leases };
}

const BACKLOG_STATES = new Set(["backlog", "held-backlog"]);

/** The pass's rows, what they change in the stored ones, and the queued jobs for work no item has due. */
export async function statusDiffOf(db: Db, p: StatusPassInput): Promise<{ rows: ItemStatusRow[]; diff: StatusDiff; staleJobs: StaleJob[] }> {
  const parked = p.inputs.filter((i) => i.ended === "stopped" || i.ended === "backlog" || BACKLOG_STATES.has(i.planState) || i.itemState === "held-backlog").map((i) => ({ repo: i.repo, number: i.number }));
  const [stored, facts] = await db.together(() => Promise.all([p.stored ? Promise.resolve(p.stored) : loadItemStatus(db), loadStatusFacts(db, parked)]));
  const { rows, staleJobs } = deriveAll(p.inputs, {
    jobs: p.jobs, kindsOfStep: p.kindsOfStep, stepsOfKind: p.stepsOfKind, stepMaxMs: (s) => stepMaxMin(s) * 60_000,
    ...(p.lanes ? { lanes: p.lanes } : {}), ...(p.gates ? { gates: p.gates } : {}), ...facts,
  }, stored, p.nowMs);
  return { rows, diff: diffItemStatus(rows, stored, new Date(p.nowMs).toISOString()), staleJobs };
}
