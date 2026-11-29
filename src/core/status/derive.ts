// Each item's state (states.ts) derived from the planner's pass: the plan's due actions and own wait, and the executors that carry
// them (queued and running jobs with the items they name, the pass's proposals, the work leases, the lanes' blocks and the steps'
// gate holds, all as structured values). Pure. The invariants are checked here as well: a violation is a flag beside the item's
// state, with its evidence; only an item that derives to no state is `fault`.
import { needsQuestion, refusalWho, type RefusalCode, type WaitCode, type Who } from "../codes.ts";
import type { ActionKind, EndedWorkflow, WaitKind } from "../plan.ts";
import { askedLogins } from "../../workflow/asked.ts";
import { RULE_STARTER } from "../../workflow/types.ts";
import {
  deadlineOf, labelOf, NO_HOLDER_MS, PROGRESS_AUTO_MS, PROGRESS_STARTED_MS, STATES,
  type Executor, type ExternalKind, type HoldScope, type Label, type On, type Owner, type StateKind, type Step,
} from "./states.ts";

/** An action as the plan row stores it: its kind and the code of the refusal that holds it. */
export type DueAction = { kind: ActionKind; refused?: RefusalCode };

/** What the derivation reads of one item: its plans and a few facts the plan row leaves out. */
export type StateInput = {
  repo: string; number: number; kind: "pr" | "issue";
  gh: "OPEN" | "MERGED" | "CLOSED";
  /** The PR's plan state, else the item's. `hasPr`: the row has a PR plan (an issue, or a PR outside the PR facts, has none). */
  planState: string; itemState: string | null; hasPr: boolean;
  head: string | null;
  actions: readonly DueAction[];
  /** The plan's own wait, kept also when some action may run; `waitUntil`: when a timed wait ends (ms), when the facts hold it. */
  wait: string | null; waitKind: WaitKind | null; waitCode: WaitCode | null; waitUntil: number | null;
  /** The live maintainer workflow; null when none is live. */
  workflow: { state: string; startedBy: string; approvedBy: string | null; approved: boolean; waitsForAuthor: boolean } | null;
  ended: EndedWorkflow | null;
  /** In a merge batch that is building or checking, or our own integration PR. */
  train: boolean;
  /** An issue's open PR. */
  openPr: number | null;
};

/** A queued or running job, or a job the pass proposes (`proposed`, id 0). `refs`: the item numbers a job of the repo names. */
export type JobRef = { id: number; step: string; state: "queued" | "running" | "proposed"; repo: string | null; number: number | null; refs?: readonly number[]; startedAt: string | null; requestedAt: string | null };
/** An item in a lane's list of the pass that the lane's next job will not take, and why: outside the scope, a refusal, no Task Runner. */
export type LaneMark = { kind: string; why: "outside" | "refused" | "capacity"; refusal: string | null; blocked: string };
/** Why the gate queued no job of a step this pass, as a class: `switch` is a person's (a daily limit of 0), `ci` an external wait. */
export type GateKind = "capacity" | "timer" | "breaker" | "switch" | "ci" | "none";
/** `holder`: what a hold of kind `none` waits for, when it names one (a step's input to change). */
export type GateNote = { why: string; kind: GateKind; until?: number | null; holder?: string };
/**
 * The key a gate hold is kept under (Executors.gates): the step's for every item, the step's in one repo, or the step's for one item.
 * An item reads its own hold first, then its repo's, then the step's.
 */
export const gateKey = (step: string, repo?: string | null, number?: number | null): string =>
  repo == null ? step : number == null ? `${step}@${repo}` : `${step}@${repo}#${number}`;
/** A workflow as the status reads it: a live one, or the latest ended one that holds or backlogs the item. */
export type WorkflowView = {
  state: string; startedBy: string; approvedBy: string | null; takenBy: string | null; recAt: string | null;
  ask: { at: string; posted: boolean; unsent: string | null } | null;
  stoppedBy: string | null; stoppedAt: string | null;
};

export type Executors = {
  jobs: readonly JobRef[];
  /** The action kinds a job of the step works on (none for steps that are not about listed items). */
  kindsOfStep: (step: string) => readonly string[];
  /** The steps whose jobs work on the action kind. */
  stepsOfKind: (kind: string) => readonly string[];
  /** The step's job time limit, ms. */
  stepMaxMs: (step: string) => number;
  /** The job that holds each item's work lease, by `repo#number`. */
  leases?: ReadonlyMap<string, number>;
  /** The lanes' marks of the pass, by `repo#number`. */
  lanes?: ReadonlyMap<string, readonly LaneMark[]>;
  /** The gate's first hold for not queueing a step this pass, by gateKey: per step, per step and repo, or per step and item. */
  gates?: Readonly<Record<string, GateNote>>;
  /** Live workflows, and an issue's under its PR too, by `repo#number`. */
  workflows?: ReadonlyMap<string, WorkflowView>;
  /** The latest ended workflow that holds or backlogs the item, an issue's under its PR too, by `repo#number`. */
  ended?: ReadonlyMap<string, WorkflowView>;
};

export type Invariant = "I1" | "I2" | "I3" | "I4" | "I5" | "I6" | "I7" | "I8";
export const INVARIANTS: Record<Invariant, string> = {
  I1: "every open item derives to a declared state",
  I2: "running work has an executor",
  I3: "queued work names what holds it",
  I4: "a question is open on the item: in the inbox of its starter and participants, or found with the Items filter",
  I5: "waiting for the author has the ask posted",
  I6: "every queued job is for work its item has due",
  I7: "a hold or backlog names who set it and when",
  I8: "waiting for another item waits for an open item that moves",
};

/** One item's state as stored (item_status). `key` names the condition `since` counts from; `stepSince`: when the Working step first became due at the head. */
export type StatusRow = {
  repo: string; number: number; kind: "pr" | "issue"; head: string | null;
  state: StateKind; label: Label; step: Step | null;
  on: On | null; holder: string | null;
  executor: Executor | null; executorId: number | null;
  external: ExternalKind | null; externalRef: string | null;
  scope: HoldScope | null;
  owner: Owner | null;
  /** Held and backlog: who set it; asking: the people the question names, when any (any maintainer with write access may answer). */
  who: string | null;
  /**
   * Asking: where the question shows. `inbox`: an open question on the item, in the inbox of the people it names and of whoever wrote
   * in its conversation; `filter`: an open question nobody started, which the repo's maintainers find with the Items filter; `line`:
   * only the item's state line, before the workflow pass opens the question.
   */
  delivered: "inbox" | "filter" | "line" | null;
  waitCode: string | null;
  /** The invariants that failed beside the state, comma-separated, and their evidence. */
  flags: string | null; flagDetail: string | null;
  /** The wait or refusal in words. */
  detail: string | null;
  /** Triage or bookkeeping that runs beside the main state. */
  background: string | null;
  key: string; since: string; stepSince: string | null; deadlineAt: string | null; progressAt: string | null;
};
/** What a pass reads of the stored row. */
export type PrevRow = { key: string; since: string; label: string; step: string | null; head: string | null; stepSince: string | null };

const MIN = 60_000;
/** A question of a started item that is only on its state line: the workflow pass puts it in the inbox within a pass or two. */
export const NOT_LISTED_MS = 15 * MIN;
/** A queued job of an item for work it no longer has due: the job's own start would find nothing. */
export const STALE_JOB_MS = 15 * MIN;

export const STEP_OF: Record<ActionKind, Step | null> = {
  review: "review", carry: "review", "post-review": "review", "issue-review": "review", "issue-review-post": "review",
  verify: "verify", "approve-ci": "merge", premerge: "premerge", merge: "merge",
  fixup: "fix", conflict: "fix", cifix: "fix", lint: "fix", postmerge: "followups", followups: "followups",
  classify: "triage", referee: "triage", prioritize: "triage", embed: "triage", dupes: "triage", "dupes-compare": "triage", label: "triage",
  act: "act", implement: "implement", unassign: null,
};
/** Work beside the main state: triage and bookkeeping never set or hide it. */
const BACKGROUND: ReadonlySet<ActionKind> = new Set(["classify", "referee", "prioritize", "embed", "dupes", "dupes-compare", "label", "post-review", "postmerge", "unassign"]);
export const isBackground = (k: ActionKind): boolean => BACKGROUND.has(k);

type WaitClass =
  | { to: "asking" } | { to: "author" } | { to: "unpicked" } | { to: "ended" }
  | { to: "held"; scope: HoldScope } | { to: "car" }
  | { to: "external"; kind: ExternalKind }
  | { to: "queued"; on: On; step?: Step }
  | { to: "running"; executor: Executor; step: Step };
const ask = { to: "asking" } as const, author = { to: "author" } as const, unpicked = { to: "unpicked" } as const;
const ext = (kind: ExternalKind): WaitClass => ({ to: "external", kind });
const q = (on: On, step?: Step): WaitClass => ({ to: "queued", on, ...(step ? { step } : {}) });
const held = (scope: HoldScope): WaitClass => ({ to: "held", scope });

/** The state each wait or refusal code leads to; null: a code that is never a state of its own (a fault). A new code fails tsc here. */
const WAIT: Record<WaitCode, WaitClass | null> = {
  "pipeline-off": held("repo"), scope: unpicked, ended: { to: "ended" }, duplicate: ask, blocked: ask, "not-approved": ask, "unaccepted-head": ask,
  "not-handed-over": q("none", "merge"), "actor-gone": ask, "actor-unknown": ext("github-data"), "box-identity": held("instance"), "request-unnamed": ask,
  "repo-off": held("repo"), breaker: q("breaker"), "author-ask": author, untracked: unpicked, unplanned: unpicked, other: ask,
  answer: ask, "not-started": unpicked, ci: ext("ci"), "ci-unreported": ext("ci"), "mergeable-unknown": ext("github-data"), "mergeable-stuck": ask, premerge: q("timer", "premerge"),
  verification: q("capacity", "verify"), "verification-failed": ask, "verification-error": ask, "ci-approval": ext("ci"), "ci-approval-failed": ask, "ci-approval-denied": ask,
  batch: { to: "car" }, overlap: q("none", "merge"), "batch-failed": ask,
  // The repo's merge line (decide.ts lineHolds): a direct merge or branch update waits its turn behind the batch or the PR ahead of it.
  "batch-wait": q("capacity", "merge"), "update-line": q("capacity", "fix"), "changes-requested": ask, "merge-refused": ask, "refusal-retry": ext("github-data"), "base-update": q("none", "fix"),
  "sign-in": ask, "hand-over": q("none", "merge"), followups: q("timer", "followups"), leg: { to: "running", executor: "leg", step: "merge" }, "base-off-default": ask,
  "no-ci": ask, "review-hold": q("timer", "review"), "review-failed": q("timer", "review"), "review-cap": q("timer", "review"), "fix-contributor": author,
  "fix-running": q("none", "review"), "fix-failed": ask, "conflict-contributor": author, "conflict-person": author, "update-contributor": author, "conflict-cap": q("timer", "fix"), "conflict-retry": q("timer", "fix"), "fix-retry": q("timer", "fix"),
  // GitHub refused our push for a permission the GitHub App lacks: held until the grant, whose installation webhook lets the step run again.
  "push-permission": held("instance"),
  // Retries spent on the infrastructure: a workspace that gets ready supersedes the hold row, and it ends by itself at its time.
  "infra-hold": q("timer", "fix"),
  // Past the cap of infrastructure holds at the head: a named stop that asks no maintainer, released by a deploy, an operator's Try again or a new head.
  "infra-stop": held("instance"),
  "ci-contributor": author, "ci-running": ext("ci"), "ci-fix-failed": ask, "ci-own-breakage": ask, "ci-nothing-to-fix": ask, "ask-unsent": q("timer", "fix"),
  "ask-failed": ask, lint: q("capacity", "fix"), screenshots: ask, revision: q("capacity", "implement"), "revision-failed": ask, "implement-question": ask,
  "implement-stuck": ask, "implement-off": held("step"), "implement-ended": ask, "implement-room": q("capacity", "implement"),
  "implement-start-retry": q("timer", "implement"), "implement-retry": q("timer", "implement"), "issue-review-retry": q("timer", "review"), "act-retry": q("timer", "act"),
  "issue-reporter": author, "open-pr": ext("item"), draft: author, mirror: ext("github-data"), triage: q("capacity", "triage"), "open-request": unpicked,
  "outside-hold": q("timer"),
  // A plan that names no step and no wait is the decision's bug (decide.ts NO_STEP): always a fault.
  "no-step": null,
};
/**
 * Waits on the author that need no ask of AutoCraft's on record: the step that sets them posts its comment (fix-up, conflict, CI fix,
 * the issue's reporter ask), or the author already knows (their own draft, a conflict only they resolve, a branch GitHub shows them as out of date).
 */
const AUTHOR_TOLD: ReadonlySet<WaitCode> = new Set(["fix-contributor", "conflict-contributor", "ci-contributor", "issue-reporter", "draft", "conflict-person", "update-contributor"]);
/** Plan states where the review stopped the automatic path for a person: on started work, a question the workflow pass opens. */
const REVIEW_STOPS: ReadonlySet<string> = new Set(["opus-hold", "opus-close"]);

/** The class of a wait, with who it is on: a contributor's wait is the author's; a person's wait that needs a question is a question. */
function classOf(code: WaitCode | null, who: Who | null, approved: boolean): WaitClass | null {
  if (who === "contributor") return author;
  if (code === null) return who === "person" ? ask : null;
  if (who === "person" && needsQuestion(code, "person", approved)) return ask;
  return WAIT[code];
}

const BACKLOG_STATES: ReadonlySet<string> = new Set(["backlog", "held-backlog"]);
const ASKING: ReadonlySet<string> = new Set(["recommending", "blocked"]);
const GATE_ON: Record<Exclude<GateKind, "switch" | "ci">, On> = { capacity: "capacity", timer: "timer", breaker: "breaker", none: "none" };

/** The jobs of the pass, indexed once. */
/** `unstarted`: the items of the pass that derive to Not started, by `repo#number` (deriveAll sets it for the items that wait for another). */
export type ExecIndex = Executors & { byRef: Map<string, JobRef[]>; byRepo: Map<string, JobRef[]>; global: JobRef[]; byId: Map<number, JobRef>; unstarted?: ReadonlySet<string> };
export function indexExecutors(ex: Executors): ExecIndex {
  const byRef = new Map<string, JobRef[]>(), byRepo = new Map<string, JobRef[]>(), global: JobRef[] = [], byId = new Map<number, JobRef>();
  const push = (m: Map<string, JobRef[]>, k: string, j: JobRef) => { const l = m.get(k); if (l) l.push(j); else m.set(k, [j]); };
  for (const j of ex.jobs) {
    if (j.id) byId.set(j.id, j);
    if (j.repo === null) global.push(j);
    else if (j.number === null) push(byRepo, j.repo, j);
    else push(byRef, `${j.repo}#${j.number}`, j);
  }
  return { ...ex, byRef, byRepo, global, byId };
}

const RANK = { running: 0, queued: 1, proposed: 2 } as const;
const first = (l: JobRef[]): JobRef | null => l.sort((a, b) => RANK[a.state] - RANK[b.state])[0] ?? null;

/**
 * The job that carries the item's action: a job of the item, or a job of its repo or of no repo that names it (its refs, or the
 * work lease it holds on the item). `other`: a job of the step that does not name the item; it holds the step meanwhile.
 */
function carrier(ex: ExecIndex, i: StateInput, fits: (j: JobRef) => boolean): { job: JobRef | null; other: JobRef | null } {
  const ref = `${i.repo}#${i.number}`, lease = ex.leases?.get(ref);
  const wide = [...(ex.byRepo.get(i.repo) ?? []), ...ex.global].filter(fits);
  const names = (j: JobRef) => (j.id !== 0 && j.id === lease) || !!j.refs?.includes(i.number);
  return { job: first([...(ex.byRef.get(ref) ?? []).filter(fits), ...wide.filter(names)]), other: first(wide.filter((j) => !names(j))) };
}
const fitsKind = (ex: ExecIndex, kind: string) => (j: JobRef) => ex.kindsOfStep(j.step).includes(kind);
const fitsStep = (ex: ExecIndex, step: Step) => (j: JobRef) => ex.kindsOfStep(j.step).some((k) => STEP_OF[k as ActionKind] === step);

type Core = Omit<StatusRow, "repo" | "number" | "kind" | "head" | "label" | "key" | "since" | "stepSince" | "deadlineAt" | "progressAt" | "owner" | "flags" | "flagDetail">
  & { started: boolean; live: boolean; untilMs: number | null; evidenceAt: string | null; flag: { invariant: Invariant; detail: string } | null };
type Base = { started: boolean; live: boolean; background: string | null };
const core = (state: StateKind, o: Partial<Core> & Base): Core => ({
  state, step: null, on: null, holder: null, executor: null, executorId: null, external: null, externalRef: null, scope: null, who: null, delivered: null,
  waitCode: null, detail: null, untilMs: null, evidenceAt: null, flag: null, ...o,
});
const iso = (ms: number): string => new Date(ms).toISOString();

/** The state before the invariants that need time are applied: what the plan and the executors say now. */
function classify(i: StateInput, ex: ExecIndex): Core {
  const ref = `${i.repo}#${i.number}`;
  const wf = i.workflow, view = ex.workflows?.get(ref);
  const live = wf !== null;
  // A person started or approved it: not a row the automatic merge rule started that nobody took over.
  const started = live && (wf.startedBy !== RULE_STARTER || wf.approvedBy !== null || !!view?.takenBy);
  const background = i.actions.filter((a) => BACKGROUND.has(a.kind) && !a.refused).map((a) => STEP_OF[a.kind] ?? a.kind)[0] ?? null;
  const base: Base = { started, live, background };
  if (i.gh === "MERGED") return core("merged", base);
  if (i.gh === "CLOSED") return core("closed", base);
  if (i.ended === "backlog" || BACKLOG_STATES.has(i.planState) || i.itemState === "held-backlog") {
    const e = ex.ended?.get(ref);
    return core("backlog", { ...base, who: e?.stoppedBy ?? null, evidenceAt: e?.stoppedAt ?? null, ...(ex.ended && (!e?.stoppedBy || !e.stoppedAt) ? { flag: { invariant: "I7", detail: "in backlog, and nothing names who put it there or when" } } : {}) });
  }
  // A car that is building or checking may still merge the PR, also once it is held.
  if (i.train) return core("running", { ...base, step: "merge", executor: "car", detail: i.ended === "stopped" ? "in a merge batch; held, and the batch may still merge it" : "in a merge batch" });
  if (i.ended === "stopped") {
    const e = ex.ended?.get(ref);
    return core("held", { ...base, scope: "item", who: e?.stoppedBy ?? null, evidenceAt: e?.stoppedAt ?? null, ...(ex.ended && (!e?.stoppedBy || !e.stoppedAt) ? { flag: { invariant: "I7", detail: "held, and the hold names nobody or no time" } } : {}) });
  }
  if (wf && ASKING.has(wf.state)) return asking(i, ex, base, null, i.waitCode, true);
  if (wf?.waitsForAuthor) {
    const a = view?.ask;
    if (a && !a.posted) return core("queued", { ...base, step: "fix", on: "timer", holder: "author-ask", detail: `the ask to the author is not posted yet: ${a.unsent ?? "-"}` });
    return core("author", { ...base, detail: i.wait, evidenceAt: a?.at ?? null, ...(ex.workflows && !a ? { flag: { invariant: "I5", detail: "waits for the author, and no ask to them is on record" } } : {}) });
  }

  const main = i.actions.filter((a) => !BACKGROUND.has(a.kind));
  const free = main.find((a) => !a.refused);
  if (free) return dueState(i, ex, free.kind, base);
  if (main.length) {
    const r = main[0]!.refused!;
    return fromClass(i, ex, classOf(r, refusalWho(r), !!wf?.approved), base, STEP_OF[main[0]!.kind], r);
  }
  if (i.wait !== null) return fromClass(i, ex, classOf(i.waitCode, i.waitKind, !!wf?.approved), base, null, i.waitCode);
  if (live && REVIEW_STOPS.has(i.planState) && !runningJobOf(ex, i)) return asking(i, ex, base, "review", null, false);
  if (live && i.planState === "draft" && !runningJobOf(ex, i)) return core("author", { ...base, detail: "a draft" });
  return idle(i, ex, base, `plan state ${i.planState}${i.itemState ? `/${i.itemState}` : ""}: nothing is due and nothing is awaited`);
}

/** Nothing main is due and nothing awaited: a job of the item still running carries it; else an item nobody started, or a stall. */
function idle(i: StateInput, ex: ExecIndex, base: Base, why: string, detail: string | null = null): Core {
  const job = runningJobOf(ex, i);
  if (job) return core("running", { ...base, step: stepOfJob(ex, job), executor: "job", executorId: job.id, detail: job.step, evidenceAt: job.startedAt });
  if (!base.live) return core("unpicked", { ...base, detail: detail ?? (i.planState === "draft" ? "a draft" : null) });
  return core("fault", { ...base, flag: { invariant: "I1", detail: why }, detail });
}

const runningJobOf = (ex: ExecIndex, i: StateInput): JobRef | null => {
  const { job } = carrier(ex, i, (j) => j.state === "running" && ex.kindsOfStep(j.step).some((k) => !BACKGROUND.has(k as ActionKind)));
  return job?.state === "running" ? job : null;
};
const stepOfJob = (ex: ExecIndex, j: JobRef): Step | null => ex.kindsOfStep(j.step).map((k) => STEP_OF[k as ActionKind]).find((s) => s !== null && s !== "triage") ?? null;

/** `open`: the live workflow is in a state that asks (an open question on the item). */
function asking(i: StateInput, ex: ExecIndex, base: Base, step: Step | null, code: WaitCode | null, open: boolean): Core {
  const view = ex.workflows?.get(`${i.repo}#${i.number}`);
  // The question is the repo's: any maintainer with write access may answer it. `who` keeps the people it names, when any.
  const named = view ? askedLogins(view) : i.workflow ? askedLogins(i.workflow) : [];
  const listed = open || (!!view && ASKING.has(view.state));
  const delivered = !listed ? "line" : named.length ? "inbox" : "filter";
  return core("asking", { ...base, step, waitCode: code, detail: i.wait, who: named.length ? named.join(",") : null, delivered, evidenceAt: listed ? view?.recAt ?? null : null });
}

/**
 * The holder prefix of queued work no Task Runner may take, followed by the step whose calls it waits to place: the item's state line
 * names the runners it waits for (src/workflow/waits.ts), and the people whose work it is are told (src/core/runner-room.ts).
 */
export const TAKERS = "takers:";

/** A due action that may run: the job that carries it, or what holds it back. */
function dueState(i: StateInput, ex: ExecIndex, kind: ActionKind, base: Base): Core {
  const ref = `${i.repo}#${i.number}`, step = STEP_OF[kind];
  const { job, other } = carrier(ex, i, fitsKind(ex, kind));
  const mark = ex.lanes?.get(ref)?.find((m) => m.kind === kind);
  if (job?.state === "running") return core("running", { ...base, step, executor: "job", executorId: job.id, detail: job.step, evidenceAt: job.startedAt });
  // A queued job no Task Runner may take waits for the takers, not for room: it does not start until one may (src/runner/runner.ts startJobs).
  if (job?.state === "queued" && mark?.why === "capacity") return core("queued", { ...base, step, on: "capacity", holder: `${TAKERS}${job.step}`, detail: `${mark.blocked}; ${job.step} job ${job.id} queued`, evidenceAt: job.requestedAt });
  if (job?.state === "queued") return core("queued", { ...base, step, on: "capacity", holder: `job:${job.id}`, detail: `${job.step} queued`, evidenceAt: job.requestedAt });
  if (job) return core("queued", { ...base, step, on: "none", holder: `proposed:${job.step}`, detail: `${job.step} proposed this pass` });
  if (mark?.why === "outside") return base.live ? core("queued", { ...base, step, on: "none", detail: mark.blocked }) : core("unpicked", { ...base, detail: mark.blocked });
  if (mark?.why === "refused" && mark.refusal) return fromClass(i, ex, classOf(mark.refusal as WaitCode, refusalWho(mark.refusal as RefusalCode), !!i.workflow?.approved), base, step, mark.refusal as WaitCode);
  const steps = ex.stepsOfKind(kind);
  if (mark?.why === "capacity") return core("queued", { ...base, step, on: "capacity", holder: `${TAKERS}${steps[0] ?? kind}`, detail: mark.blocked });
  // The item's own hold (its own backoff, its PR's batch waiting to be published) holds it also while a job of the repo goes on.
  const own = steps.map((s) => ex.gates?.[gateKey(s, i.repo, i.number)]).find((n) => n !== undefined);
  if (own) return gateState(base, step, steps, own);
  if (other) return core("queued", { ...base, step, on: "capacity", holder: `job:${other.id}`, detail: `${other.step} job ${other.id || "proposed"} of the repo is ${other.state}; a later one takes it` });
  const gate = steps.map((s) => ex.gates?.[gateKey(s, i.repo)] ?? ex.gates?.[s]).find((n) => n !== undefined);
  if (gate) return gateState(base, step, steps, gate);
  return core("queued", { ...base, step, on: "none", detail: `${kind} due; no job proposed this pass` });
}

/** The state a gate hold gives the item's due step. */
function gateState(base: Base, step: Step | null, steps: readonly string[], gate: GateNote): Core {
  if (gate.kind === "switch") return core("held", { ...base, step, scope: "step", detail: gate.why });
  if (gate.kind === "ci") return core("external", { ...base, step, external: "ci", detail: gate.why });
  const until = gate.until ?? null;
  const holder = gate.kind === "none" ? gate.holder ?? null : until !== null ? `until:${iso(until)}` : `step:${steps[0]}`;
  return core("queued", { ...base, step, on: GATE_ON[gate.kind], holder, untilMs: until, detail: gate.why });
}

function fromClass(i: StateInput, ex: ExecIndex, c: WaitClass | null, base: Base, step: Step | null, code: WaitCode | null): Core {
  const o = { ...base, waitCode: code, detail: i.wait };
  if (c === null) return core("fault", { ...o, flag: { invariant: "I1", detail: `wait ${code ?? "-"} of kind ${i.waitKind ?? "-"} maps to no state` } });
  switch (c.to) {
    // A person's wait of an item with no live workflow asks nobody: nobody started it, and any maintainer may.
    case "asking": return base.live ? asking(i, ex, o, step, code, false) : idle(i, ex, o, "", i.wait);
    case "author": {
      if (!base.live) return idle(i, ex, o, "", i.wait);
      const posted = code !== null && AUTHOR_TOLD.has(code);
      return core("author", { ...o, step, ...(posted ? {} : { flag: { invariant: "I5", detail: `waits for the author (${code ?? "-"}), and no ask to them is on record` } }) });
    }
    case "unpicked": return base.live ? core("fault", { ...o, flag: { invariant: "I1", detail: `started work the plan treats as not started (${code ?? "-"})` } }) : idle(i, ex, o, "", i.wait);
    case "ended": return base.live ? asking(i, ex, o, step, code, false) : idle(i, ex, o, "", "its last workflow ended");
    case "held": {
      // The repo's switch holds only automatic work: an item nobody started is not started, and work a person started that it holds is a fault.
      if (code === "repo-off" && !base.live) return idle(i, ex, o, "", i.wait);
      if (code === "repo-off" && base.started) return core("fault", { ...o, flag: { invariant: "I1", detail: "the repo's switch holds work a person started" } });
      return core("held", { ...o, step, scope: c.scope });
    }
    case "car": return core("running", { ...o, step: "merge", executor: "car" });
    case "running": return core("running", { ...o, step: c.step, executor: c.executor });
    case "external": {
      const other = c.kind === "item" && i.openPr !== null ? `${i.repo}#${i.openPr}` : null;
      // An item nobody started that waits for one nobody started is not started either: it moves once a person starts that one.
      if (other !== null && !base.live && ex.unstarted?.has(other)) return core("unpicked", { ...o, step, detail: `waits for ${other}, which nobody has started` });
      return core("external", { ...o, step, external: c.kind, externalRef: other });
    }
    case "queued": {
      const s = c.step ?? step;
      // Work of ours the wait says is going on: a job that names the item carries it when one runs.
      const { job } = s ? carrier(ex, i, (j) => j.state === "running" && fitsStep(ex, s)(j)) : { job: null };
      if (job) return core("running", { ...o, step: s, executor: "job", executorId: job.id, evidenceAt: job.startedAt });
      const until = c.on === "timer" ? i.waitUntil : null;
      const holder = c.on === "none" ? null : until !== null ? `until:${iso(until)}` : `wait:${code ?? "-"}`;
      return core("queued", { ...o, step: s, on: c.on, holder, untilMs: until });
    }
  }
}

/** The stored row's fields `since` is carried across passes by: the same state, step, holder class and (running) executor. */
const keyOf = (c: Core): string => [c.state, c.step ?? "", c.on ?? "", c.external ?? "", c.scope ?? "", c.state === "running" ? `${c.executor}:${c.executorId ?? ""}` : ""].join("|");

/** The item's row: its state, `since` from the evidence or carried from `prev` while the key holds, its deadlines, and the invariants checked on it. */
export function deriveStatus(i: StateInput, ex: ExecIndex, prev: PrevRow | undefined, nowMs: number): StatusRow {
  const c = classify(i, ex);
  const key = keyOf(c);
  const since = c.evidenceAt ?? (prev?.key === key ? prev.since : iso(nowMs));
  const label = labelOf(c.state, c.on);
  const job = c.executor === "job" && c.executorId !== null ? ex.byId.get(c.executorId) : undefined;
  const stepMaxMs = job ? ex.stepMaxMs(job.step) : null;
  const age = nowMs - Date.parse(since);
  const flags: { invariant: Invariant; detail: string }[] = c.flag ? [c.flag] : [];
  if (c.state === "running" && c.executor === null) flags.push({ invariant: "I2", detail: `${c.step ?? "-"} runs with no executor` });
  if (c.state === "queued" && c.on === "none" && c.holder === null && age > NO_HOLDER_MS) flags.push({ invariant: "I3", detail: `${c.step} due since ${since}; no job, call, block or timer names it (${c.detail ?? "-"})` });
  if (c.state === "asking" && c.delivered === "line" && age > NOT_LISTED_MS) flags.push({ invariant: "I4", detail: `a maintainer must decide since ${since} and no question is open on the item: ${c.detail ?? c.waitCode ?? "-"}` });
  const working = label === "Working";
  // The progress clock counts from when the step first became due at this head, across the resources it alternated between.
  const stepSince = working ? (prev?.label === "Working" && prev.step === c.step && prev.head === i.head && prev.stepSince ? (prev.stepSince < since ? prev.stepSince : since) : since) : null;
  const def = STATES[c.state];
  const owner = "terminal" in def ? null : def.owner;
  const deadline = deadlineOf(c.state, { started: c.started, on: c.on, external: c.external, untilMs: c.untilMs, stepMaxMs }, Date.parse(since));
  const progress = stepSince === null ? null : Date.parse(stepSince) + (c.started ? PROGRESS_STARTED_MS : PROGRESS_AUTO_MS);
  return {
    repo: i.repo, number: i.number, kind: i.kind, head: i.head, state: c.state, label, step: c.step, on: c.on, holder: c.holder,
    executor: c.executor, executorId: c.executorId, external: c.external, externalRef: c.externalRef, scope: c.scope, owner, who: c.who, delivered: c.delivered,
    waitCode: c.waitCode, flags: flags.length ? flags.map((f) => f.invariant).join(",") : null, flagDetail: flags.length ? flags.map((f) => f.detail).join("; ") : null,
    detail: c.detail, background: c.background, key, since, stepSince, deadlineAt: deadline === null ? null : iso(deadline), progressAt: progress === null ? null : iso(progress),
  };
}

const addFlag = (r: StatusRow, invariant: Invariant, detail: string): void => {
  r.flags = r.flags ? `${r.flags},${invariant}` : invariant;
  r.flagDetail = r.flagDetail ? `${r.flagDetail}; ${detail}` : detail;
};

/**
 * A queued per-item job of the pass, queued longer than STALE_JOB_MS, for work its item does not have due (by job, invariant I6), and
 * why: `gone`, its item is merged or closed; `parked`, a person held it or put it in the
 * backlog; `not-due`, its item is open and has no work of the job's step due. `reason` says it in words.
 */
export type StaleJob = { id: number; step: string; ref: string; requestedAt: string; why: "gone" | "parked" | "not-due"; reason: string };

/** Every item's row, and the queued jobs for work no item has due; `prev` holds the stored rows by `repo#number`. */
export function deriveAll(inputs: readonly StateInput[], ex: Executors, prev: ReadonlyMap<string, PrevRow>, nowMs: number): { rows: StatusRow[]; staleJobs: StaleJob[] } {
  const idx = indexExecutors(ex);
  const rows = inputs.map((i) => deriveStatus(i, idx, prev.get(`${i.repo}#${i.number}`), nowMs));
  const byRef = new Map(rows.map((r) => [`${r.repo}#${r.number}`, r]));
  const inputOf = new Map(inputs.map((i) => [`${i.repo}#${i.number}`, i]));
  // An item that waits for another reads that one's row: one waiting for an item nobody started is derived again, as not started.
  const unstarted = new Set(rows.filter((r) => r.state === "unpicked").map((r) => `${r.repo}#${r.number}`));
  const waiting = rows.flatMap((r, k) => (r.state === "external" && r.external === "item" && r.externalRef && unstarted.has(r.externalRef) ? [k] : []));
  if (waiting.length) {
    const again = { ...idx, unstarted };
    for (const k of waiting) {
      const i = inputs[k]!, r = deriveStatus(i, again, prev.get(`${i.repo}#${i.number}`), nowMs);
      rows[k] = r;
      byRef.set(`${r.repo}#${r.number}`, r);
    }
  }
  for (const r of rows) {
    if (r.state !== "external" || r.external !== "item") continue;
    const other = r.externalRef ? byRef.get(r.externalRef) : undefined;
    if (!r.externalRef) addFlag(r, "I8", "waits for another item and names none");
    else if (other && (other.state === "merged" || other.state === "closed" || other.state === "unpicked" || other.state === "held" || other.state === "backlog" || other.state === "author"))
      addFlag(r, "I8", `waits for ${r.externalRef}, which is ${other.label}`);
  }
  // From the job: a refused action is still due (a switched-off repo refuses it, it does not take it away).
  const staleJobs: StaleJob[] = [];
  for (const [ref, jobs] of idx.byRef) {
    const i = inputOf.get(ref);
    const due = new Set((i?.actions ?? []).map((a) => a.kind as string));
    for (const j of jobs) {
      if (j.state !== "queued" || j.requestedAt === null || nowMs - Date.parse(j.requestedAt) <= STALE_JOB_MS) continue;
      const kinds = idx.kindsOfStep(j.step);
      if (!kinds.length || (i && kinds.some((k) => due.has(k)))) continue;
      const r = byRef.get(ref);
      const stale = { id: j.id, step: j.step, ref, requestedAt: j.requestedAt };
      if (i && i.gh !== "OPEN") {
        staleJobs.push({ ...stale, why: "gone", reason: `${ref} is ${i.gh === "MERGED" ? "merged" : "closed"}` });
        continue;
      }
      if ((r?.state === "held" && r.scope === "item") || r?.state === "backlog") staleJobs.push({ ...stale, why: "parked", reason: `${ref} is ${r.state === "held" ? "on hold" : "in the backlog"}` });
      else staleJobs.push({ ...stale, why: "not-due", reason: `no longer due: ${i ? i.wait ?? `${ref} has no ${j.step} work due` : `${ref} is not planned any more`}` });
      if (r) addFlag(r, "I6", `job ${j.id} (${j.step}) queued since ${j.requestedAt} for work the item does not have due`);
    }
  }
  return { rows, staleJobs };
}

/** A Working row past its state's deadline or its progress deadline at `nowMs`. */
export const delayed = (r: { label: string; deadlineAt: string | null; progressAt: string | null }, nowMs: number): boolean =>
  r.label === "Working" && ((r.deadlineAt !== null && Date.parse(r.deadlineAt) < nowMs) || (r.progressAt !== null && Date.parse(r.progressAt) < nowMs));
