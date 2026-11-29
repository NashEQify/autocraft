// decidePr: the review-to-merge rules for one open PR, in one place. Pure: no database, no clock (facts carry `now`).
import {
  BATCHABLE, OFF_DEFAULT_REASON, passesNote, autoEligible, PREMERGE_DEFECT_REASON, PREMERGE_UNSURE_REASON, PREMERGE_FAILED_REASON, PREMERGE_MAX_TRIES, premergeRetryAt, RETRY_AFTER_MS,
  RULE_LABELS, RULE_SIZES, RULE_TIERS, UNSURE_REASON, VERIFY_UNAVAILABLE, ciAllows, conflictNote, verifyAllows, verifyOk,
  FIXUP_MAX_ATTEMPTS, CIFIX_FINAL_STATES, CIFIX_INFRA_RERUNS, BATCH_ALONE_FAILS, CIFIX_MAX_PUSHES_PER_PR, CIFIX_MAX_TRIES, CIFIX_MAX_TRIES_PER_PR, RUNS_PERMISSION, STATE_REFUSAL, TRANSIENT_REFUSAL, BASE_UPDATES_BEFORE_BATCH, grantFixes,
  WORKSPACE_HOLD,
} from "./rules.ts";
import { IMPLEMENT_RETRIES } from "./backoff.ts";
import { UNCHECKED_REASON } from "./sensitive.ts";
import { inFlightNow, isWork, unassignActions } from "./assignment.ts";
import { mayRun, permitted } from "./authority.ts";
import type { Refusal, WaitCode, Why } from "./codes.ts";
import { mergeAllowed, personWork, pushAllowed } from "./gates.ts";
import { liveAttempt, ownImplementation } from "./implementation.ts";
import type { Action, MergePath, PassFacts, Plan, PlanState, PrFacts, QueueState, UnsentAsk, WorkflowFact } from "./plan.ts";
import { byScore } from "./work-score.ts";

/** The start of a statement for a reason line: one line, at most 80 characters. */
const excerpt = (t: string): string => { const s = t.replace(/\s+/g, " ").trim(); return s.length > 80 ? `${s.slice(0, 79).trimEnd()}…` : s; };

type PremergeState = "none" | "clean" | "fix" | "defect" | "unsure" | "failed" | "retry";
export type Entry = { state: QueueState; path: MergePath; reasons: string[]; note: string | null; conflictNote: string | null; premerge: PremergeState | null; premergeDefects: number; handed: boolean; noCi: boolean; refusedReason: string | null };

/** An errored verification that AutoCraft runs again (retryAt): the PR waits for verification, as before its first run. */
const verifyRetries = (f: PrFacts): boolean => f.verification?.state === "error" && f.verification.retryAt !== undefined;

const verifyState = (f: PrFacts): QueueState | null => {
  const s = f.verification?.state;
  if (verifyOk(s) || s === VERIFY_UNAVAILABLE) return null;
  return s === "failed" ? "verify-failed" : s === "error" && !verifyRetries(f) ? "verify-error" : "waiting-verify";
};

const verifyFailed = (f: PrFacts): boolean => f.verification?.state === "failed" || (f.verification?.state === "error" && !verifyRetries(f));

// ---- the maintainer workflow (src/workflow)

/** The PR's live maintainer workflow, or null. */
export const workflowOf = (f: Pick<PrFacts, "workflow">): WorkflowFact | null => f.workflow ?? null;

/** AutoCraft writes on the PR (comments, CI run approvals): automatic work in a repo that is on, or the work a person started, in any repo. */
export const writesOn = (f: Pick<PrFacts, "repoOn" | "workflow" | "standing">): boolean => f.repoOn || personWork(f);
/** A maintainer approved the PR for merge: its work runs in the approved job of each per-repo step, apart from the repo's other work (src/runner/concurrency.ts). */
export const approvedForMerge = (f: Pick<PrFacts, "workflow">): boolean => !!workflowOf(f)?.approved;
/** CI at the head has not failed and can let the PR merge once it passes: Verify and the pre-merge review run while it runs. */
const ciOpen = (f: PrFacts): boolean => f.ci !== "failure" && !unmergeable(f).length;
/**
 * Verify may run at the head: always on a merge entry, which has no review; on another PR approved for merge only once, at the head it merges: CI not failed and its pre-merge review there
 * without a defect that stops it, or its leg handed it to the merge queue at that head, which a person's answer does past a failed pre-merge review
 * (src/preapproval). Until then the PR waits for those steps, not for verification. A result carried from an earlier head costs nothing and is recorded at once.
 */
const verifyDue = (f: PrFacts): boolean =>
  !approvedForMerge(f) || mergeEntry(f) || !!f.verifyCarry || (ciOpen(f) && (f.handOver || (f.premerge?.head === f.head && f.premerge.hasFindings && f.premerge.defects === 0)));
/** The queue states in which the pre-merge review of a PR on its way to a merge runs: while CI runs or waits for its run approval, beside Verify, or as the last step. */
const PREMERGE_STATES: readonly QueueState[] = ["waiting-premerge", "waiting-ci", "ci-approval", "waiting-verify"];
/** The pre-merge review is due at the head before CI's answer: the head will merge as it is unless CI fails, so the review does not wait for CI. */
const premergeEarly = (f: PrFacts, e: Entry): boolean =>
  e.state !== "waiting-premerge" && PREMERGE_STATES.includes(e.state) && (e.path === "rule" || e.path === "maintainer") && (e.premerge === "none" || e.premerge === "retry")
  && ciOpen(f) && f.mergeable !== "CONFLICTING" && !f.draft && !baseUpdateDue(f);
/**
 * An unstarted PR that the workflow takes up by itself: a small or medium bug fix on the merge rule's criteria.
 * Not once its workflow (an implementation PR's: its issue's) ended: stopped, sent to the backlog, closed or done with an answer that
 * runs nothing, it means hands off until someone starts it. A question of the rule's that nobody answered before the author pushed
 * (`superseded`) gives the PR back to the rule.
 */
export const onAutoPath = (f: PrFacts): boolean => !workflowOf(f) && (!f.endedWorkflow || f.endedWorkflow === "superseded") && autoEligible(f);
/** A draft: no work and no merge until it is marked ready for review. */
export const isDraft = (f: Pick<PrFacts, "draft" | "gone">): boolean => f.draft && !f.gone;
/** The head has no review that stands, so one is due once nothing holds it: a person who started the PR chose it, and the auto path chose by label and flags; a merge entry is never reviewed. */
const reviewDue = (f: PrFacts): boolean => !f.draft && !!f.head && !mergeEntry(f) && !f.carriable && !(f.review && f.review.head === f.head && !f.review.staleActionable);
/** An auto-path PR whose base or diff keeps it outside the merge rule before a review read it: the review could merge nothing, so it is not made. Our own push that broke CI is repaired first. */
const ruledOut = (f: PrFacts): boolean => !!f.ruledOut?.length && !f.brokeByUs && onAutoPath(f) && reviewDue(f);
/** An open PR that nobody started and that is not on the auto path: it gets no model work. */
export const notStarted = (f: PrFacts): boolean => !workflowOf(f) && (!onAutoPath(f) || ruledOut(f));
/**
 * The merge entry: the PR goes to the merge queue with no Opus review; the pre-merge review, Verify, CI and GitHub's gates still apply. Once it
 * owes a review (core/evidence.ts neededReview), the PR goes the way of a reviewed one.
 */
export const mergeEntry = (f: PrFacts): boolean => workflowOf(f)?.entry === "merge" && !f.reviewOwed;
/** A started PR not approved for merge stops when its steps are done, for a person's answer to the recommendation. */
export const NOT_APPROVED_REASON = "not approved for merge";
/** The review's own fix-up runs on the auto path, for the fix-up and implement entries and once merge is approved; a review-entry PR that is not approved waits for its recommendation instead. */
export const fixAllowed = (f: PrFacts): boolean => {
  const w = workflowOf(f);
  return w ? w.entry === "fixup" || w.entry === "implement" || w.approved : onAutoPath(f);
};

/**
 * Where the automatic fix-up of a pre-merge review's defects is at the head (up to PREMERGE_FIX_ROUNDS rounds per PR, fewer when a
 * defect comes back after a round): it can be made, it is under way (linting, being pushed, or
 * pushed and not in the mirror yet), the rounds are used up, or there is none to make (no defect, a defect in a file no fix-up may edit, a PR nobody approved
 * or already handed over, a branch or approval that takes no push).
 */
export function premergeFix(f: PrFacts): "fix" | "running" | "used" | "none" {
  const row = f.premerge, w = workflowOf(f);
  if (!row?.hasFindings || row.defects === 0 || f.handOver || (w && !w.approved && w.entry !== "merge")) return "none";
  // A round that failed for a reason of AutoCraft's own or the infrastructure's is under way until its retry.
  if (f.premergeFixRunning || f.premergeRetry || f.lint.some((l) => l.source === "premerge")) return "running";
  if (f.premergeFixUsed) return "used";
  return row.fixesSafe && f.pushable && pushAllowed(f, "fixup") ? "fix" : "none";
}

/**
 * A merge leg that the pre-merge review's defects stopped at `head` gives way to a fix-up round when one can be made there now, as for
 * a fresh stop: a stop made while the rule gave those defects no round (a defect without fix text, or fewer rounds) is lifted.
 */
export const premergeStopLifts = (f: PrFacts | null | undefined, head: string): boolean => !!f && f.head === head && premergeFix(f) === "fix";

/** Why nothing merges the PR, whoever approves it: only CI's answer on a head lets it merge, and only the default branch is merged into. */
const unmergeable = (f: PrFacts): string[] => [
  ...(f.ci === "none" && f.repoFacts.noCi ? ["the repo has no CI checks"] : []),
  ...(f.baseOffDefault ? [OFF_DEFAULT_REASON] : []),
];

const fixing = (f: PrFacts): boolean => ["fix", "running"].includes(premergeFix(f));

/**
 * The latest review of a PR approved for merge has fixes, or a hold, that do not block it (src/core/review-blocking.ts): they are not made, and
 * are filed in its follow-up issue, once per reviewed head. The review's head is the PR's head or leads to it through our own pushes (a
 * fix-up of its blocking fixes, a base merge), so the filing is planned at the PR's head; a stale review is read again first. A carried
 * review's filing is the row at its `filingHead`: filed there once, and retried there while it sent nothing.
 */
export const reviewFollowUpsDue = (f: PrFacts): boolean => reviewFollowUpsOwed(f) && !f.followUps?.reviewHeads.includes(f.review!.filingHead) && !f.followUps?.retry?.reviewHeads.includes(f.review!.filingHead);
const reviewFollowUpsOwed = (f: PrFacts): boolean => {
  const r = f.review;
  return filesFollowUps(f) && !!f.head && !!r && r.followUps > 0 && r.leadsToHead && !r.stale;
};

/**
 * Who files follow-ups: a PR approved for merge (the findings that do not stop it), and a PR on the automatic path (only the doubts its
 * reviews could not settle). The automatic path files once the merge is due, so a PR that never merges files nothing.
 */
const filesFollowUps = (f: PrFacts): boolean => !!workflowOf(f)?.approved || onAutoPath(f);
const filesAtOnce = (f: PrFacts): boolean => !!workflowOf(f)?.approved;

/**
 * The pre-merge review at the head of a PR approved for merge found defects that do not stop it, and none that do: the PR goes on to merge,
 * and those defects are filed in its follow-up issue (a later head's comment on it), once per head.
 */
export const followUpsDue = (f: PrFacts): boolean => followUpsOwed(f) && !f.followUps?.heads.includes(f.head!) && !f.followUps?.retry?.heads.includes(f.head!);
const followUpsOwed = (f: PrFacts): boolean => {
  const pm = f.premerge;
  return filesFollowUps(f) && !!f.head && pm?.head === f.head && pm.hasFindings && pm.followUps > 0 && pm.defects === 0;
};

/** A filing of either source whose try sent nothing waits for its retry (src/core/rules.ts unsentAsk), and the merge waits with it until the last one. */
const followUpsRetrying = (f: PrFacts): boolean =>
  (followUpsOwed(f) && !!f.followUps?.retry?.heads.includes(f.head!)) || (reviewFollowUpsOwed(f) && !!f.followUps?.retry?.reviewHeads.includes(f.review!.filingHead));

/** The queue entry of a PR that has a take or take-fix review at its head (or merged at the reviewed head), or of a merge-entry PR (no review needed). */
export function queueEntry(f: PrFacts, merged: boolean, open: boolean): Entry {
  const mx = mergeEntry(f);
  const r = mx ? null : f.review!;
  const reasons: string[] = [];
  if (r && r.verdict !== "take") reasons.push("review asks for fixes");
  if (r?.unsure) reasons.push(UNSURE_REASON);
  const w = workflowOf(f);
  if (w && !w.approved && !mx) reasons.push(NOT_APPROVED_REASON);
  if (!RULE_SIZES.includes(f.size)) reasons.push(`size ${f.size}`);
  if (!f.label || !RULE_LABELS.includes(f.label)) reasons.push(f.label ? `label ${f.label}` : "no settled label");
  else if (f.labelUnsure) reasons.push("label settled by an unsure referee");
  if (!RULE_TIERS.includes(f.tier)) reasons.push(f.author ? "author not on the whitelist" : "author unknown");
  reasons.push(...(f.sensitive ?? []));
  for (const c of f.statementConflicts) reasons.push(`conflicts with ${c.where}: "${excerpt(c.text)}" (${c.reason})`);
  if (f.verification?.state === VERIFY_UNAVAILABLE) reasons.push(`not verified: ${f.verification.summary ?? "Verify cannot build this repo"}`);
  const never = unmergeable(f);
  reasons.push(...never);
  if (open && verifyFailed(f)) reasons.push(`verification ${f.verification!.state === "failed" ? "failed" : "errored"}: ${excerpt(f.verification!.summary ?? f.verification!.note ?? "no detail")}`);
  // A merge refused for a reason other than the state of CI or mergeable waits for nothing that changes by itself: a person is asked.
  if (open && refusalStuck(f)) reasons.push(`the merge was refused: ${excerpt(f.lastMerge!.reason!)}`);
  const stuckUnknown = open ? unknownStuck(f) : null;
  if (stuckUnknown) reasons.push(stuckUnknown);
  if (open && f.screenshots) reasons.push(`the screenshots show a regression: ${excerpt(f.screenshots.summary ?? "no detail")}`);
  // The leg of a PR approved for merge handed it to the merge queue at this head (handOver names the approval). The approval says the change is wanted, so an unsure review does not undo it, not even one made after the hand-over.
  const handed = f.handOver;

  // The pre-merge review gates what the rule would merge, and every merge-entry PR; its blocking reasons count before the path is decided.
  let premerge: PremergeState | null = null;
  let defects = 0;
  if (open && !never.length && (!reasons.length || mx)) {
    const row = f.premerge;
    defects = row?.defects ?? 0;
    if (!row) premerge = "none";
    else if (!row.hasFindings) premerge = row.tries >= PREMERGE_MAX_TRIES ? "failed" : "retry";
    else if (!row.defects) premerge = row.unsure ? "unsure" : "clean";
    else premerge = fixing(f) ? "fix" : "defect";
    if (premerge === "defect") reasons.push(PREMERGE_DEFECT_REASON);
    else if (premerge === "unsure") reasons.push(PREMERGE_UNSURE_REASON);
    else if (premerge === "failed") reasons.push(PREMERGE_FAILED_REASON);
    // The pre-merge review caches the diff, so a diff still unchecked after it is a reason; before it the PR waits for it.
    else if (premerge === "clean" && f.sensitive === null) reasons.push(UNCHECKED_REASON);
  } else if (open && !never.length && f.operator?.premerge && fixing(f)) {
    // The leg of an approved PR outside the rule waits for the fix-up of its pre-merge review's defects.
    premerge = "fix";
    defects = f.premerge!.defects;
  }
  const e: Entry = { state: "needs-decision", path: null, reasons, note: null, conflictNote: null, premerge, premergeDefects: defects, handed, noCi: f.ci === "none" && f.repoFacts.noCi, refusedReason: null };

  if (open && f.gateFailureNote) e.note = f.gateFailureNote;
  // A maintainer's formal block comes before everything else.
  if (open && f.changesRequested) { e.state = "changes-requested"; e.note = f.changesRequested.why; return e; }

  e.state = stateOf(f, e, merged, open && f.heldBacklog);
  if (open && f.mergeable === "CONFLICTING" && f.conflict) e.conflictNote = conflictNote(f.conflict.bucket, f.conflict.base);
  // A rule-path PR without a clean pre-merge review keeps its own state: a batch must not land it.
  if (f.batch && BATCHABLE.includes(e.state) && (e.path !== "rule" || e.premerge === "clean")) e.state = f.batch;
  // CI that passes only by main's failures says so where nothing else is noted.
  if (open && !e.note && f.vsMain && "passing" in f.vsMain) e.note = passesNote(f.vsMain.passing);
  return e;
}

function stateOf(f: PrFacts, e: Entry, merged: boolean, held: boolean): QueueState {
  if (merged) return "merged";
  if (held) return "held-backlog";
  const mx = mergeEntry(f);
  if (!mx && f.review!.verdict === "take-fix") return "needs-fix-up";
  // A started PR merges on its approval, as its approver once the merge is handed over: the rule merges only what nobody started.
  // A merge entry's blocking pre-merge review or failed verification stops it; its leg carries it to a person's answer.
  if (unmergeable(f).length || f.screenshots) e.path = null;
  else if (mx) e.path = e.handed ? "operator" : e.premerge === "defect" || e.premerge === "unsure" || e.premerge === "failed" || verifyFailed(f) ? null : "maintainer";
  else if (!e.reasons.length) e.path = workflowOf(f) && !e.handed ? "maintainer" : "rule";
  else if (e.handed) e.path = "operator";
  if (f.mergeable === "CONFLICTING") return "conflict";
  if (f.ci === "failure") return "ci-failed";
  if ((f.runs?.waiting ?? 0) > 0) return "ci-approval";
  const toFix = (): QueueState => {
    const n = e.premergeDefects;
    e.note = `pre-merge review: ${n} defect${n === 1 ? "" : "s"} to fix`;
    return "needs-fix-up";
  };
  if (!e.path && e.premerge === "fix" && ciAllows(f.ci)) return toFix();
  // A maintainer sees the verification result before the item's blocker is shown.
  // A verification still to come is what the PR waits for only once it may run (verifyDue); before that, the steps that lead to it.
  const v = verifyState(f) === "waiting-verify" && !verifyDue(f) ? null : verifyState(f);
  if (!e.path) return v === "verify-failed" || v === "verify-error" ? "needs-decision" : v ?? "needs-decision";
  if (!ciAllows(f.ci) || f.mergeable !== "MERGEABLE") return "waiting-ci";
  if (v && !(e.path === "operator" && f.verifyOverride && (v === "verify-failed" || v === "verify-error"))) return v;
  if ((e.path === "rule" || e.path === "maintainer") && e.premerge) {
    if (e.premerge === "none" || e.premerge === "retry") return "waiting-premerge";
    if (e.premerge === "fix") return toFix();
  }
  if (f.lastMerge?.outcome === "refused") {
    e.refusedReason = f.lastMerge.reason;
    return "refused";
  }
  return e.path === "operator" ? "decision-answered-merge" : "ready";
}

/**
 * True when the PR may be merged now (ready, approved, or retried after a refusal). Not while its implementation session
 * revises it: the merge (or a batch) waits for the revision's push and the review of the new head. Not on the maintainer
 * path, whose merge is handed to its approver first (it then takes the operator path). Not a PR the checks say is closed (`draft`).
 */
const eligible = (f: PrFacts, e: Entry): boolean =>
  !f.draft && ownImplementation(f)?.state !== "revising" && e.path !== null && e.path !== "maintainer" && verifyAllows(e.path, f.verification?.state, f.verifyOverride) && ciAllows(f.ci) && f.mergeable === "MERGEABLE"
  && (e.state === "ready" || e.state === "decision-answered-merge" || e.state === "refused");

/** The longest a refused merge waits for its CI or mergeable state to change before it is tried again anyway (refusedAsBefore). Registered in the waits (Refused merge re-check). */
export const REFUSED_RECHECK_MS = 30 * 60_000;

/**
 * A PR refused at its current head waits until its CI or mergeable state differs from what GitHub reported at the refusal, for
 * REFUSED_RECHECK_MS at most: a change those two states do not show costs that long, not a stop.
 */
const refusedAsBefore = (f: PrFacts, e: Entry): boolean => {
  const m = f.lastMerge;
  if (e.state !== "refused" || m?.outcome !== "refused") return false;
  if (f.runsApprovedAfterMerge || transientRetry(f)) return false;
  if (m.at !== undefined && f.now - Date.parse(m.at) >= REFUSED_RECHECK_MS) return false;
  return m.ci === null || m.mergeable === null || (m.ci === f.ci && m.mergeable === f.mergeable);
};

const rereadDue = (f: PrFacts, pass: PassFacts): boolean => pass.rereadPaceAt <= f.now && (f.diffPending?.lastRead == null || f.now - f.diffPending.lastRead >= RETRY_AFTER_MS);

const premergeRetryDue = (f: PrFacts): boolean => {
  const row = f.premerge;
  if (!row) return true;
  if (row.hasFindings) return false;
  const at = premergeRetryAt(row);
  return at !== null && f.now >= at;
};

/** What a plan waits on: its code, who settles it, and the sentence a person reads. */
export type Wait = Why<WaitCode>;
const person = (code: WaitCode, text: string): Wait => ({ code, who: "person", text });
const contributor = (code: WaitCode, text: string): Wait => ({ code, who: "contributor", text });
const system = (code: WaitCode, text: string): Wait => ({ code, who: "system", text });
/** The backoff of AutoCraft's own retry of a stopped implementation (src/implement/start-retry.ts). */
export const ownRetryWait = (r: { n: number; dueAt: number }): Wait =>
  system("implement-retry", `AutoCraft tries the implementation again at ${new Date(r.dueAt).toISOString().slice(11, 16)} UTC (retry ${r.n} of ${IMPLEMENT_RETRIES})`);
/** The wait as a plan holds it. */
export const waitFields = (w: Wait | null): Pick<Plan, "wait" | "waitKind"> & { waitCode: WaitCode | null } => ({ wait: w?.text ?? null, waitKind: w?.who ?? null, waitCode: w?.code ?? null });

/** What a started PR waits on when its steps stopped for a person (its recommendation, or a blocker). */
export const MAINTAINER_ANSWER_WAIT = "a maintainer's answer";
const ANSWER = person("answer", MAINTAINER_ANSWER_WAIT);
const LEG = system("leg", "its pre-approved merge");
/** What an item stopped at a blocker waits on. */
const ASKS_AGAIN = person("blocked", "a maintainer's answer to the question it stopped with");
const BATCH = system("batch", "its batch");
/** What an item nobody started waits on in a repo that is off: AutoCraft does no automatic work there. */
export const REPO_OFF = person("repo-off", "a maintainer to start it, or automatic work to be switched on for the repo");
const REQUEST_ENDS = system("leg", "the end of the fix-up request, which can no longer run");
const RED_CI = person("ci-fix-failed", "a person to look at the red CI");
/** What a push that may not be made waits on: the repo's switch for a PR nobody started, or the maintainer's answer the started review ends with. */
const pushOff = (f: Pick<PrFacts, "repoOn" | "workflow" | "standing">): Wait => (writesOn(f) ? ANSWER : REPO_OFF);
const RESOLVE = person("conflict-person", "a person to resolve the conflict");
/** GitHub refused our push for a permission the GitHub App lacks (grantFixes): the installation webhook of the grant lets the step run again. */
const PUSH_PERMISSION = system("push-permission", "the GitHub App's Workflows permission: GitHub refused AutoCraft's push because it changes CI workflow files, and the push runs again once the permission is granted");
/** The step's retries at the head failed on the infrastructure (INFRA_HOLD): a workspace that gets ready, or the hold's backoff, lets it run again. */
const infraHold = (what: string, why: string | undefined, at: number | undefined): Wait =>
  system("infra-hold", `${what}${why?.startsWith(WORKSPACE_HOLD) ? " once a workspace of the repo gets ready, or" : ""}${hhmm(at) || " later"}; ${why ?? "the infrastructure failed"}`);
/** Past the cap of infrastructure holds at the head (INFRA_STOP): a named stop that asks no maintainer; a deploy, a person's go-on command or a new head releases it once. */
const infraStop = (what: string, why: string | undefined): Wait =>
  system("infra-stop", `${what} after a deploy, a person's go-on command or a new head: ${why ?? "the infrastructure kept failing"}`);
const hhmm = (ms: number | undefined): string => (ms === undefined ? "" : ` after ${new Date(ms).toISOString().slice(11, 16)} UTC`);
/** Our merge of the base failed for a reason of AutoCraft's own or GitHub's: it runs again after its backoff (PATCH_RETRY_DELAYS_MS). */
const conflictRetry = (c: NonNullable<PrFacts["conflict"]>): Wait =>
  system("conflict-retry", `AutoCraft's next merge of ${c.base} into its branch${hhmm(c.until)}${c.stop ? `; the last one did not go through: ${c.stop}` : ""}`);
/** The fix-up failed for a reason of AutoCraft's own or GitHub's: it runs again after its backoff. */
const fixRetry = (r: { at: number; why: string } | undefined): Wait =>
  system("fix-retry", `AutoCraft's next try at the review's fixes${hhmm(r?.at)}${r?.why ? `; the last try did not go through: ${r.why}` : ""}`);
const CI_AUTHOR = contributor("ci-contributor", "the contributor to fix CI");
const AUTHOR_FIXES = contributor("fix-contributor", "the contributor's fixes");

const WAITS: Partial<Record<QueueState, Wait>> = {
  "waiting-ci": system("ci", "CI or GitHub's mergeable state"), "waiting-premerge": system("premerge", "the pre-merge review"), "waiting-verify": system("verification", "verification"),
  "needs-decision": ANSWER, "in-batch": BATCH, "batch-checking": BATCH,
  // A batch a person or a review closed: nothing puts the PR into a batch again but a person, whose answer hands it over anew. A batch it failed
  // alone in on CI has its own wait (aloneWait).
  "batch-failed": person("batch-failed", "a person: its merge batch was closed before it merged"),
  "verify-failed": person("verification-failed", "a person: verification failed"), "verify-error": person("verification-error", "a person: verification errored"),
  "changes-requested": person("changes-requested", "the maintainer's review"), refused: system("refusal-retry", "a change in CI or mergeable state"),
};

/** The workflow's merge is approved and its leg works on it, or the next workflow pass starts the leg (or asks), and the PR is not handed over yet. */
const legWorks = (f: PrFacts): boolean => f.may.workflow?.state === "running" && f.may.workflow.approvedBy !== null && !f.handOver;

/** Runs that GitHub holds until someone approves them: AutoCraft does, unless the repo is off or it tried or cannot. */
function runsWait(f: PrFacts): Wait {
  const text = "approval of CI runs";
  switch (f.runs?.blocked) {
    case "off": return REPO_OFF;
    case "denied": return person("ci-approval-denied", `a person to grant ${RUNS_PERMISSION}, or to approve the CI runs on GitHub`);
    case "failed": case "unsupported": return person("ci-approval-failed", text);
    default: return system("ci-approval", text);
  }
}

/** What a review that the review gate holds waits on. */
function reviewHoldWait(h: NonNullable<PrFacts["reviewHold"]>): Wait {
  const code = { ci: "ci", cap: "review-cap", failed: "review-failed", blocked: "review-hold", interval: "review-hold" } as const;
  // A review that failed for good is tried again only for a person, or at a new commit.
  return { code: code[h.kind], who: h.person || (h.kind === "failed" && h.until === undefined) ? "person" : "system", text: h.wait };
}

/** The wait of started work while GitHub writes go out as the box account: nobody's started work counts then (data/access standing). */
export const BOX_IDENTITY_WAIT = "an operator to switch AutoCraft to its GitHub App: started work runs as the person who started it only through the app";

const goneWait = (login: unknown, repo: unknown): Wait => person("actor-gone", `a maintainer of ${repo} to answer, approve or start it again: ${login}, whom it runs for, does not settle there`);
const unknownWait = (login: unknown, repo: unknown): Wait => system("actor-unknown", `GitHub's answer on ${login}'s access to ${repo}`);

/** What an implementation waits on while the person it runs for does not count on the repo; null when they do. */
export function standingWait(im: Pick<NonNullable<PrFacts["implementation"]>, "queuedBy" | "standing" | "boxIdentity">, repo: string): Wait | null {
  if (im.standing === "yes") return null;
  if (im.standing === "no") return goneWait(im.queuedBy, repo);
  return im.boxIdentity ? person("box-identity", BOX_IDENTITY_WAIT) : unknownWait(im.queuedBy, repo);
}

/** What a step that paused itself on the repo (its circuit breaker) waits on, with the cause the trip names. */
const breakerWait = (stage: string, reason: unknown): Wait =>
  person("breaker", `the circuit breaker of ${stage} to be resumed${typeof reason === "string" && reason ? ` (${reason})` : ""}`);

/** A refusal as a wait: what ends it. */
function waitOf(why: Refusal): Wait {
  const { stage, login, repo } = why.params ?? {};
  switch (why.code) {
    case "repo-off": return REPO_OFF;
    case "breaker": return breakerWait(String(stage), why.params?.reason);
    case "actor-gone": return goneWait(login, repo);
    case "actor-unknown": return unknownWait(login, repo);
    case "box-identity": return person(why.code, BOX_IDENTITY_WAIT);
    case "blocked": return ASKS_AGAIN;
    case "unaccepted-head": return person(why.code, "a maintainer to accept the author's new commits");
    case "not-approved": return person(why.code, "a maintainer's approval of the work");
    case "not-handed-over": return system(why.code, "the workflow's steps before the merge");
    case "ended": return person(why.code, "a maintainer to start it again");
    case "duplicate": return person(why.code, "a maintainer to start it or the item it duplicates");
    case "request-unnamed": return person(why.code, "a maintainer to ask for the fix-up again");
    case "scope": return system(why.code, "not in scope");
    case "untracked": return system(why.code, "the pipeline to track the item");
    case "unplanned": return system(why.code, "the plan to have the action again");
    case "author-ask": return { code: why.code, who: "contributor", text: "the author's push" };
    case "pipeline-off": return person(why.code, "the pipeline to be on");
    case "other": return why;
  }
}

/** The actions that only tell GitHub what was decided: nothing waits on them. */
export const TELLS: ReadonlySet<Action["kind"]> = new Set(["label", "post-review"]);
/** What a plan waits on when every action that is due is refused: what ends the first refusal. Null when one may run, or none is due. */
export function refusedWait(actions: readonly Action[]): Wait | null {
  const work = actions.filter((a) => isWork(a) && !TELLS.has(a.kind));
  const first = work[0]?.permission;
  return first && !first.ok && !actions.some((a) => isWork(a) && a.permission?.ok) ? waitOf(first.why) : null;
}

/** The wait of an implementation (its issue, or its PR) whose next step needs the repo's Implement feature while it is off. A switch a maintainer flips: a system wait, live. */
export const implementOffWait = (repo: string): string => `Implement is off for ${repo}`;

/** Red CI at the PR's current head: at the reviewed head, our own push that broke it, or the review gate's red CI at a new head. */
export const redAtHead = (f: PrFacts): boolean =>
  (!!f.review && f.review.head === f.head && f.ci === "failure") || !!f.brokeByUs || !!f.gateRed || (f.reviewHold?.kind === "ci" && f.reviewHold.red === true);

/**
 * What an implementation PR's head needs from its session: the review's fixes (a take-fix at the head), red CI, or both; null
 * when no revision is due. One revision per head: a head a revision started from waits for the revision's push, a new
 * review or a person.
 */
export function reviseOf(f: PrFacts): { review: boolean; ci: boolean } | null {
  const im = ownImplementation(f), r = f.review;
  if (!im || im.state !== "pr-opened" || f.ghState !== "OPEN" || !f.head || im.revisedHeads.includes(f.head)) return null;
  if (f.draft || !notHeld(f) || f.changesRequested || f.mergeable === "CONFLICTING") return null;
  const atHead = !!r && r.head === f.head && !r.stale;
  // A hold or close review at the head is a person's to settle.
  if (atHead && (r.verdict === "hold" || r.verdict === "close")) return null;
  const review = atHead && r.verdict === "take-fix" && r.fixes > 0;
  const ci = redAtHead(f);
  return review || ci ? { review, ci } : null;
}

/** ask-retry: the ask comment never reached GitHub and is due again after a backoff (fixup.unsent). */
/** retry: the last try failed for a reason of AutoCraft's own or GitHub's and runs again after its backoff (fixup.retry). */
export type FixupBucket = "fix" | "unapproved" | "cannot-push" | "ask" | "ask-retry" | "asked" | "hold" | "retry" | "permission" | "infra" | "infra-stop";
const notHeld = (f: PrFacts): boolean => f.inScope && !f.integration && !f.heldBacklog;

/** Where a take-fix review at the current head stands with the fix-up: the bucket and whether the step has recorded a final row for the head. */
export function fixupOf(f: PrFacts): { bucket: FixupBucket; done: boolean } | null {
  const r = f.review, x = f.fixup;
  if (!fixAllowed(f) || mergeEntry(f)) return null;
  if (ownImplementation(f) || !r || !x || r.verdict !== "take-fix" || r.head !== f.head || r.stale || f.draft || !notHeld(f) || f.ghState !== "OPEN") return null;
  // A maintainer's changes-requested review is the person's to resolve first.
  if (f.mergeable === "CONFLICTING" || x.fixes === 0 || f.changesRequested) return null;
  const has = (s: string) => x.recorded.includes(s);
  const commenting = writesOn(f);
  // A PR a person approved for merge is never handed to its contributor: what our fix-up cannot make goes back to that person, as a question (fix-cannot-run).
  const owned = mergeOwned(f);
  const toPerson = { bucket: "hold", done: false } as const;
  // Heads held before the repo got comment approval are asked once it has it.
  const ask = (held: boolean): { bucket: FixupBucket; done: boolean } => (owned ? toPerson : f.quiet ? { bucket: "cannot-push", done: true } : commenting ? { bucket: x.unsent ? "ask-retry" : "ask", done: false } : { bucket: "cannot-push", done: held });
  if (has("asked") && !f.pushable) return owned ? toPerson : { bucket: "asked", done: true };
  if (has("comment-failed") || x.unsent === "final") return { bucket: "cannot-push", done: true };
  // A stored patch waits for its lint task, or for the backoff of a push or check tried again later: no new try, no ask.
  // A push refusal that a permission grant ends holds the head until the grant, asking nobody.
  if (!has("pushed") && has("push-denied") && grantFixes(x.held)) return { bucket: "permission", done: false };
  // Retries spent on the infrastructure hold the head until a workspace gets ready or the hold's backoff ends, asking nobody.
  if (!has("pushed") && x.infraStop) return { bucket: "infra-stop", done: false };
  if (!has("pushed") && x.infra) return { bucket: "infra", done: false };
  if (has("pushed") || has("push-denied")) return { bucket: "hold", done: true };
  if (has("linting")) return x.retry ? { bucket: "retry", done: false } : { bucket: "hold", done: true };
  if (has("cannot-push") && !f.pushable) return ask(true);
  // A fix-up we cannot make (too large, or the tries are used) goes to the contributor as the review's fix list, once per head.
  const askOnce = (held: boolean): { bucket: FixupBucket; done: boolean } => (has("asked") && !owned ? { bucket: "asked", done: true } : ask(held));
  if (has("too-large")) return askOnce(true);
  if (!f.pushable) return ask(false);
  if (x.retry) return { bucket: "retry", done: false };
  if (x.attempts + 1 > FIXUP_MAX_ATTEMPTS) return commenting ? askOnce(false) : { bucket: "hold", done: false };
  return { bucket: pushAllowed(f, "fixup") ? "fix" : "unapproved", done: false };
}

/** The last refusal came from GitHub or the network and was tried once only: the merge is tried again. */
const transientRetry = (f: PrFacts): boolean => f.lastMerge?.outcome === "refused" && !!f.lastMerge.reason && TRANSIENT_REFUSAL.test(f.lastMerge.reason) && (f.lastMerge.refusals ?? 1) < 2;

/** Why the PR merges only on its own, never in an integration batch, or null. */
const aloneWhy = (f: PrFacts): string | null =>
  f.verification?.state === VERIFY_UNAVAILABLE ? "Verify cannot build it" : f.verifyOverride ? "its merge was approved past its verification" : f.mainFix ? "it fixes the red default branch" : null;

/**
 * GitHub reports the PR behind a default branch that requires up-to-date branches (or the merge step was refused for it), or the merge step
 * found its CI ran on a default branch that changed since in what the PR touches (src/merge/fresh.ts), its CI is green, and the conflict
 * step merges the base into it: the branch may be pushed to (in a repo that is Off, only for work a person started), and the default branch did not outrun BASE_UPDATES_BEFORE_BATCH
 * updates of it in a row. A PR that merges only on its own and is behind has no batch to go to and GitHub refuses it until it is up to date, so its
 * branch is updated however often the default branch outruns it; one that is only stale stops after the cap and merges on its green CI (staleAccepted).
 * Verify and the merge wait for the updated head.
 */
export const baseUpdateDue = (f: PrFacts): boolean =>
  (((f.behind || f.staleCi) && (f.baseUpdates < BASE_UPDATES_BEFORE_BATCH || (f.behind && aloneWhy(f) !== null))) || aloneUpdate(f)) && f.mergeable === "MERGEABLE" && ciAllows(f.ci)
  && f.conflict?.bucket === "merge" && f.conflict.baseOk && !f.changesRequested && !f.inActiveBatch && !f.draft && fixAllowed(f) && conflictWanted(f) && pushAllowed(f, "conflict");

/**
 * The PR failed alone in an integration batch, fewer than BATCH_ALONE_FAILS times in its workflow: a failure of its own on the default branch
 * as it is now, which no new batch changes. Its branch is updated from the default branch (baseUpdateDue), so its CI runs there, and a red
 * result goes to the CI fix like any other.
 */
const aloneUpdate = (f: PrFacts): boolean => !!f.failedAlone && f.failedAlone.count < BATCH_ALONE_FAILS;

/**
 * What a PR that failed alone in a batch waits on while its branch update is not due: a person once it failed alone again after AutoCraft
 * updated its branch, or when its branch cannot be updated at all; else what the update waits for.
 */
function aloneWait(f: PrFacts): Wait {
  const a = f.failedAlone!, c = f.conflict;
  const failed = `it failed alone in a merge batch${a.count > 1 ? ` ${a.count} times` : ""} (${excerpt(a.reason)})`;
  if (!aloneUpdate(f)) return person("batch-failed", `a person: ${failed}, also after AutoCraft updated its branch from the default branch`);
  if (!f.pushable || !c?.baseOk || ["ask", "ask-retry", "asked", "held"].includes(c.bucket)) {
    const why = c?.stop ? `: ${excerpt(c.stop)}` : !f.pushable ? ": it may not push to it" : "";
    return person("batch-failed", `a person: ${failed}, and AutoCraft cannot update its branch from the default branch${why}`);
  }
  if (!fixAllowed(f) || !pushAllowed(f, "conflict") || c.bucket === "unapproved") return pushOff(f);
  if (c.bucket === "retry") return conflictRetry(c);
  if (c.bucket === "capped") return system("conflict-cap", "conflict merge cap for today reached; next merge tomorrow");
  if (c.bucket === "linting") return system("lint", "the lint run of the update of its branch");
  if (f.changesRequested) return person("changes-requested", "the maintainer's review");
  if (f.draft) return contributor("draft", "the pull request to be marked ready for review");
  if (f.inActiveBatch) return BATCH;
  if (c.bucket === "done") return system("base-update", "the mirror to show the update of its branch from the default branch");
  if (f.mergeable !== "MERGEABLE") return system("mergeable-unknown", "GitHub's merge state, before its branch is updated from the default branch");
  if (!ciAllows(f.ci)) return system("ci", "CI at its head, before its branch is updated from the default branch");
  // A review of the head that went stale: it is read again before any push of ours.
  return system("review-hold", "a fresh review of its head, before its branch is updated from the default branch");
}

/** A PR found behind (or with stale CI) that no update of ours brings up to date in time (or at all): it merges through an integration batch, built on the default branch. */
const batchFallback = (f: PrFacts): boolean => (f.behind || f.staleCi) && !baseUpdateDue(f);

/** Why the PR's branch is updated from the default branch, for its wait. */
const updateWhy = (f: PrFacts): string => (aloneUpdate(f) ? "as it failed alone in a merge batch: its CI runs on the default branch as it is now"
  : f.behind ? "which requires up-to-date branches" : "which changed what it touches since its CI ran");

/**
 * What a PR that merges only on its own waits on when it is behind a default branch that requires up-to-date branches (or its CI is stale)
 * and no update of ours is due: an update in progress or capped for the day, a push that may not be made, or else a person, since no step
 * of AutoCraft brings the branch up to date. Null when it is not such a PR, or when CI or the mergeable state is what it waits on. A PR
 * that is only stale, with no update of ours to come, waits on nothing: GitHub does not refuse it, so it merges on the CI it has (staleAccepted).
 */
function behindAloneWait(f: PrFacts): Wait | null {
  const alone = aloneWhy(f);
  if (alone === null || !(f.behind || f.staleCi) || baseUpdateDue(f) || f.inActiveBatch || f.draft || f.mergeable !== "MERGEABLE" || !ciAllows(f.ci)) return null;
  const c = f.conflict;
  if (f.changesRequested) return WAITS["changes-requested"]!;
  if (c?.baseOk && (c.bucket === "linting" || c.bucket === "done")) return system("base-update", `the update of its branch from the default branch, ${updateWhy(f)}`);
  if (c?.baseOk && c.bucket === "retry") return conflictRetry(c);
  if (c?.baseOk && c.bucket === "infra-stop") return infraStop(`the update of its branch from ${c.base}`, c.stop);
  if (c?.baseOk && c.bucket === "infra") return infraHold(`the update of its branch from ${c.base}`, c.stop, c.until);
  if (c?.baseOk && c.bucket === "capped" && c.until !== undefined) return system("conflict-cap", `the update of its branch from the default branch, capped for today; next after ${new Date(c.until).toISOString().slice(11, 16)} UTC`);
  if (!f.behind) return null;
  if (f.pushable && c?.baseOk && (c.bucket === "unapproved" || !fixAllowed(f) || !pushAllowed(f, "conflict"))) return pushOff(f);
  // GitHub shows the author the branch as out of date, with its update button: theirs to press, or to let maintainers push.
  if (!f.pushable && c?.baseOk) return contributor("update-contributor", `the author to update its branch from the default branch, which requires up-to-date branches, or to allow edits by maintainers: AutoCraft may not push to it, and it merges only on its own, as ${alone}`);
  const why = !c?.baseOk ? "its base is not a branch AutoCraft merges" : "the update of its branch did not go through";
  return person("merge-refused", `a person to update its branch on GitHub: it is behind the default branch, which requires up-to-date branches, and ${why}; it merges only on its own, as ${alone}`);
}

/** A PR that merges only on its own, refused for stale CI, that no update of ours brings up to date: it merges on the CI it has. */
const staleAccepted = (f: PrFacts): boolean => f.staleCi && !f.behind && aloneWhy(f) !== null && !baseUpdateDue(f) && behindAloneWait(f) === null;

/** The last merge try was refused for a reason that is not about CI, mergeable or the head, and nothing changed since: only a person can clear it. */
export function refusalStuck(f: PrFacts): boolean {
  const m = f.lastMerge;
  if (m?.outcome !== "refused" || !m.reason || STATE_REFUSAL.test(m.reason) || f.runsApprovedAfterMerge) return false;
  if (transientRetry(f)) return false;
  return m.ci === null || m.mergeable === null || (m.ci === f.ci && m.mergeable === f.mergeable);
}

/** GitHub still reports the mergeable state as unknown after every re-read: the reason a person is asked, or null. */
export function unknownStuck(f: PrFacts): string | null {
  const u = f.unknown;
  if (!u || f.mergeable === "MERGEABLE" || f.mergeable === "CONFLICTING" || !u.stuck) return null;
  return `GitHub still reports the merge state as unknown after being asked to compute it (unknown since ${u.since.slice(0, 16).replace("T", " ")})`;
}

/** The CI fix is done with nothing to fix while the queue reads CI as failing: the reason a person is asked, or null. */
export function ciFixIdle(f: PrFacts): string | null {
  const c = f.cifix;
  if (f.ci !== "failure" || f.mergeable === "CONFLICTING" || !c || !c.states.includes("skipped") || c.states.some((s) => s !== "skipped" && CIFIX_FINAL_STATES.includes(s)) || cifixBucket(f) !== "done") return null;
  return `CI fails, but the CI fix has nothing to fix${c.skipReason ? ` (${excerpt(c.skipReason)})` : ""}`;
}

/**
 * comment-wait: the step's comment never reached GitHub and the step runs again after a backoff (cifix.unsent). ci-running: a required check
 * at the head still runs, so the failed run's log cannot be read and its failed jobs cannot be rerun yet. read-wait: the failure log could not
 * be read yet and is read again after a backoff (cifix.readAgainAt).
 */
export type CifixBucket = "unreviewed" | "comment-wait" | "retry" | "infra-hold" | "infra-stop" | "work" | "unapproved" | "cannot-push" | "formatting" | "linting" | "collect" | "rerun" | "rerun-wait" | "ci-running" | "read-wait" | "failed" | "capped" | "done";

/** A person approved the PR's merge (or started it at the merge queue): its red CI is AutoCraft's to fix, and what the CI fix gives up on goes back to that person, never to the contributor. */
export const mergeOwned = (f: PrFacts): boolean => { const w = workflowOf(f); return !!w && (w.approved || w.entry === "merge"); };

/** The CI fix may have the failed jobs rerun: the repo approves CI reruns, and a review read the head (none at a head the contributor pushed). */
export const cifixMayRerun = (f: PrFacts): boolean => writesOn(f) && !f.gateRed;

/** CI is red at the head, the review gate waits on it, and no take review covers the head. */
function unreviewedRed(f: PrFacts): boolean {
  const r = f.review;
  // A take review is repaired by the CI fix itself: at the head (normal path) or at an earlier head (our own breakage or the review gate's red CI).
  const take = mergeEntry(f) || (!!r && (r.verdict === "take" || r.verdict === "take-fix") && !(r.head === f.head && r.stale));
  // The checks are read at the current head when it is not the reviewed head (gateRed); otherwise the plan's CI state is.
  const red = f.gateRed === true || f.ci === "failure";
  return f.ghState === "OPEN" && red && f.reviewHold?.kind === "ci" && f.reviewHold.red === true && !take && !f.draft && notHeld(f)
    && f.mergeable !== "CONFLICTING" && !f.changesRequested && !f.brokeByUs;
}

/** Where the CI fix step stands for a PR whose CI fails at the reviewed head, or null when it is no candidate. */
export function cifixBucket(f: PrFacts): CifixBucket | null {
  const r = f.review, c = f.cifix;
  if (ownImplementation(f)) return null;
  // Our own push that turned the checks red is repaired against the pushed head, whose review is still the one of the head before.
  const broke = !!f.brokeByUs || !!f.gateRed;
  // The next review waits for green CI at a head no take review covers, and the CI fix needs a take review: the contributor is asked once.
  if (c && unreviewedRed(f)) {
    if (CIFIX_FINAL_STATES.some((s) => c.states.includes(s)) || c.unsent === "final") return "done";
    return writesOn(f) && !f.quiet ? (c.unsent ? "comment-wait" : "unreviewed") : "cannot-push";
  }
  // A merge-entry PR has no review to work from: its CI is fixed against its head. A review-entry PR not approved for merge gets no fix work.
  const mx = mergeEntry(f);
  if (!fixAllowed(f) || !c || f.ghState !== "OPEN" || (f.ci !== "failure" && !broke) || f.draft || !notHeld(f)) return null;
  if (!mx && (!r || (r.verdict !== "take" && r.verdict !== "take-fix") || (r.head !== f.head && !broke) || (r.stale && !broke))) return null;
  if (f.mergeable === "CONFLICTING" || f.changesRequested) return null;
  if (!mx && r!.verdict === "take-fix") {
    const fx = fixupOf(f);
    if (fx && ["fix", "unapproved", "ask", "ask-retry", "retry", "infra", "infra-stop"].includes(fx.bucket)) return null;
  }
  // On a PR a person approved for merge, asking the contributor was never the CI fix's to do: such a row ends nothing.
  const owned = mergeOwned(f);
  const has = (s: string) => c.states.includes(s) && !(s === "asked" && owned && !c.askedPatch);
  if (CIFIX_FINAL_STATES.some(has) || c.unsent === "final") return "done";
  if (c.unsent) return "comment-wait";
  // A failure of AutoCraft's own or the infrastructure's at the head is no try: it waits out its retry, or the hold (a stored patch too).
  if (c.infraStop) return "infra-stop";
  if (c.infraHold) return "infra-hold";
  if (c.retry) return "retry";
  if (has("linting")) return "linting";
  if (c.formattingTask !== null || has("formatting")) return c.formattingTask !== null && c.formatterEnded ? "collect" : "formatting";
  if (has("capped")) return "failed";
  if (c.totalPushes >= CIFIX_MAX_PUSHES_PER_PR || c.totalTries >= CIFIX_MAX_TRIES_PER_PR) return "capped";
  if (c.tries >= CIFIX_MAX_TRIES) return "failed";
  // Nothing is read or rerun before every required check at the head has ended.
  if (c.running) return "ci-running";
  if (c.readAgainAt !== undefined) return "read-wait";
  // A transient failure read since the latest rerun gets the next one, up to CIFIX_INFRA_RERUNS per head (the step records a failed try past them).
  if (c.infraRuns && (c.reruns ?? (c.rerunAt === null ? 0 : 1)) < CIFIX_INFRA_RERUNS) return "rerun";
  if (c.rerunAt !== null && !(c.checksAt && c.checksAt > c.rerunAt)) return "rerun-wait";
  if (!f.pushable && (!writesOn(f) || f.quiet)) return "cannot-push";
  if (f.pushable && !pushAllowed(f, "cifix")) return "unapproved";
  return "work";
}

/** The CI fix step's action bucket: what it does next, or null when it does nothing. */
function cifixOf(f: PrFacts): "work" | "collect" | "rerun" | "capped" | "ask" | "other" | null {
  const b = cifixBucket(f);
  if (b === null) return null;
  if (b === "unreviewed") return "ask";
  // A fix given up or capped at this head: the contributor is asked once.
  // Not on a quiet pull request, not for our own breakage, and not when the fix-up already asked at this head: one comment per head.
  // A PR a person approved for merge goes back to that person instead (its workflow stops with the question).
  if ((b === "failed" || b === "capped") && writesOn(f) && !f.quiet && !f.brokeByUs && !mergeOwned(f) && fixupOf(f)?.bucket !== "asked") return "ask";
  // No rerun at a head the contributor pushed that no review has read.
  if (b === "rerun") return cifixMayRerun(f) ? "rerun" : "other";
  return b === "work" || b === "collect" || b === "capped" ? b : "other";
}

/** A step's comment that never reached GitHub, due again at `until` (ms). */
const unsentWait = (what: string, until?: number): Wait => system("ask-unsent", `${what} again ${until === undefined ? "later" : `after ${new Date(until).toISOString().slice(11, 16)}`}: the last one did not reach GitHub`);
const unsentUntil = (u: UnsentAsk | undefined): number | undefined => (u && u !== "final" ? u.until : undefined);

/** What stops a started PR whose fixes nobody approved: a conflict or red CI (failures only where main fails do not count: src/mainci/no-new.ts). */
export const unapprovedStop = (f: PrFacts): "conflict" | "ci" | null =>
  !workflowOf(f) || fixAllowed(f) ? null : f.mergeable === "CONFLICTING" ? "conflict" : f.ci === "failure" ? "ci" : null;

/**
 * Who settles a PR's conflict with its base branch once its merge is approved: the conflict step merges the base in, and the fixes follow;
 * or the contributor or another person has to resolve it, and nothing is fixed or merged before.
 */
export type ConflictPath = "merge" | "contributor" | "person";
/**
 * Whether the PR is wanted at its head, so the base branch may be merged into it: a merge entry, a take or take-fix review there, an
 * approved merge (AutoCraft makes the fixes a hold asks for itself), or a person's fix-up queued at the head. An approved merge waits while
 * the review of the head is stale: it is read again first, as before every other push of ours.
 */
export function conflictWanted(f: PrFacts): boolean {
  const r = f.review, stale = !!r && r.head === f.head && r.stale;
  return mergeEntry(f) || !!(r && (r.verdict === "take" || r.verdict === "take-fix") && r.head === f.head && !r.stale) || (!!workflowOf(f)?.approved && !stale) || !!f.operator?.fix;
}

/** The conflict path of a started PR; null when it does not conflict, or when nothing at its head says it is wanted (conflictWanted). */
export function conflictPath(f: PrFacts | null): ConflictPath | null {
  if (f?.mergeable !== "CONFLICTING") return null;
  if (!conflictWanted(f)) return null;
  const path = settlesConflict(f);
  // A PR a person approved for merge is never left to its contributor: that person is asked (conflict-person).
  return path === "contributor" && mergeOwned(f) ? "person" : path;
}
/**
 * The conflict path of a PR once a person's fix-up is queued at its head: that fix-up makes the PR wanted (conflictWanted), so the base branch
 * is merged in first also where the review holds it and nobody approved the merge.
 */
export const fixupConflictPath = (f: PrFacts | null): ConflictPath | null =>
  conflictPath(f && !f.operator?.fix ? { ...f, operator: { hold: false, premerge: false, ...f.operator, fix: { attempts: 0 } } } : f);
/** Who settles the conflict of a PR that is wanted, whatever says so. */
export function settlesConflict({ conflict: c, pushable }: Pick<PrFacts, "conflict" | "pushable">): ConflictPath {
  if (!c?.baseOk) return "person";
  switch (c.bucket) {
    // The approval of the merge is the approval of this push as well; `done`: pushed, and the mirror does not show it yet.
    case "merge": case "unapproved": case "done": return "merge";
    case "linting": return pushable ? "merge" : "person";
    // The daily cap holds only PRs whose merge nobody approved; an approved merge lifts it.
    case "capped": case "retry": case "permission": case "infra": case "infra-stop": return "merge";
    case "ask": case "ask-retry": case "asked": return "contributor";
    default: return "person";
  }
}
/** Nobody but the contributor or another person can settle the conflict. */
export const byHand = (p: ConflictPath | null): p is "contributor" | "person" => p === "contributor" || p === "person";

/** What a PR waits on when its conflict or CI fix is left to the contributor. */
const stuckWait = (f: PrFacts): Wait | null => {
  // A started PR nobody approved gets no fix work: what stops it is a maintainer's to settle.
  if (unapprovedStop(f)) return ANSWER;
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "capped") return system("conflict-cap", "conflict merge cap for today reached; next merge tomorrow");
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "retry") return conflictRetry(f.conflict);
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "permission") return PUSH_PERMISSION;
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "infra-stop") return infraStop(`AutoCraft's next merge of ${f.conflict.base} into its branch`, f.conflict.stop);
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "infra") return infraHold(`AutoCraft's next merge of ${f.conflict.base} into its branch`, f.conflict.stop, f.conflict.until);
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "ask-retry") return unsentWait("the comment asking the contributor to resolve the conflict", f.conflict.until);
  if (f.mergeable === "CONFLICTING" && f.conflict && ["ask", "asked", "held"].includes(f.conflict.bucket)) {
    // The person who approved the merge settles a conflict our step could not, whether or not the contributor was asked too.
    if (mergeOwned(f)) return RESOLVE;
    return f.conflict.bucket === "held" ? (writesOn(f) || f.quiet ? RESOLVE : REPO_OFF) : contributor("conflict-contributor", "the contributor to resolve the conflict");
  }
  if (f.mergeable === "CONFLICTING" && f.conflict?.bucket === "unapproved" && fixAllowed(f)) return pushOff(f);
  if (f.mergeable === "CONFLICTING" && f.conflict) {
    if (f.inActiveBatch) return BATCH;
    // A base branch the conflict step may not merge.
    if (!f.conflict.baseOk) return RESOLVE;
    if (f.conflict.bucket === "linting") {
      if (f.lint.some((l) => l.step === "conflict" && !l.ended)) return system("lint", "the lint run of the conflict resolution");
      if (!f.pushable) return RESOLVE;
      if (!pushAllowed(f, "conflict")) return pushOff(f);
    }
  }
  const cf = cifixBucket(f);
  if (cf === "unapproved") return pushOff(f);
  // A finished formatter run or lint task whose patch may not be delivered.
  const undelivered = f.pushable ? (pushAllowed(f, "cifix") ? null : pushOff(f)) : f.quiet ? RED_CI : writesOn(f) ? null : REPO_OFF;
  const linted = cf === "linting" && f.lint.some((l) => l.step === "cifix" && l.ended);
  if (undelivered && (cf === "collect" || linted)) return undelivered;
  if (cf === "formatting" || (cf === "linting" && !linted)) return system("ci-running", "the formatter or lint run of the CI fix");
  if (cf === "rerun-wait") return system("ci-running", "the rerun of the failed CI jobs");
  if (cf === "ci-running") return system("ci-running", "the CI run to finish before the CI fix reads its log");
  if (cf === "read-wait") return system("ci-running", `the CI failure log, read again${f.cifix?.readAgainAt === undefined ? "" : ` after ${new Date(f.cifix.readAgainAt).toISOString().slice(11, 16)}`}: GitHub had no new log to download yet`);
  if (cf === "rerun" && !writesOn(f)) return REPO_OFF;
  if (cf === "comment-wait") return unsentWait("the CI fix comment", unsentUntil(f.cifix?.unsent));
  if (cf === "retry") return system("fix-retry", `AutoCraft's next try at the CI fix${hhmm(f.cifix?.retry?.at)}; the last try did not go through: ${f.cifix?.retry?.why ?? ""}`);
  if (cf === "infra-stop") return infraStop("AutoCraft's next try at the CI fix", f.cifix?.infraStop);
  if (cf === "infra-hold") return infraHold("AutoCraft's next try at the CI fix", f.cifix?.infraHold?.why, f.cifix?.infraHold?.at);
  if (cf === "done" && (f.cifix?.askedPatch || (f.cifix?.states.includes("asked") && !mergeOwned(f)))) return CI_AUTHOR;
  if (cf === "done" && (f.cifix?.states.includes("comment-failed") || f.cifix?.unsent === "final")) return person("ask-failed", "a person: the CI fix comment failed");
  if (cf === "done" && f.cifix?.states.includes("pushing")) return system("ci-running", "the push of the CI fix");
  if (cf === "done" && f.cifix?.states.some((s) => s === "push-denied" || s === "cannot-push")) return person("ci-fix-failed", "a person to fix CI: the CI fix could not push");
  if (cf === "failed" || cf === "capped") return f.brokeByUs ? person("ci-own-breakage", f.brokeByDrift ? "a person to fix CI, which fails since the base branch moved" : "a person to fix CI our push broke") : f.quiet || mergeOwned(f) ? RED_CI : writesOn(f) ? CI_AUTHOR : REPO_OFF;
  return cf === "cannot-push" ? (f.quiet ? RED_CI : REPO_OFF) : null;
};

/** What a PR waits on when the review waits for red CI and the CI fix could not start: the contributor was asked, or a person decides. Null when the ask is still due. */
const unreviewedWait = (f: PrFacts): Wait | null => {
  if (!f.cifix || !unreviewedRed(f)) return null;
  const s = f.cifix.states;
  if (s.includes("asked")) return CI_AUTHOR;
  if (!writesOn(f)) return REPO_OFF;
  if (s.includes("comment-failed") || f.cifix.unsent === "final") return person("ask-failed", "a person: the comment to the contributor failed");
  if (f.cifix.unsent) return unsentWait("the comment asking the contributor to fix CI", f.cifix.unsent.until);
  if (s.includes("skipped")) return person("ci-nothing-to-fix", `a person: CI is red and the CI fix has nothing to fix${f.cifix.skipReason ? ` (${excerpt(f.cifix.skipReason)})` : ""}`);
  return CIFIX_FINAL_STATES.some((x) => s.includes(x)) ? RED_CI : null;
};

/** Actions that work the PR towards merge (a push, a base merge, a review of a new head, a pre-merge review, the merge), as against comment-only asks. */
export const worksOn = (a: Action): boolean => {
  const b = a.params?.bucket;
  switch (a.kind) {
    // A contributor's push during our work leaves a new head to review: the PR is still ours to carry on.
    case "review": case "carry": return true;
    case "fixup": return b === "fix";
    case "conflict": return b === "merge";
    case "cifix": return b === "work" || b === "collect" || b === "rerun";
    case "merge": case "premerge": case "lint": case "implement": return true;
    default: return false;
  }
};

/** Queue states on the path to merge: the PR stays assigned in them unless a stage gave it up. */
const PROGRESS_STATES: ReadonlySet<string> = new Set(["ready", "waiting-ci", "waiting-premerge", "waiting-verify", "ci-approval", "decision-answered-merge", "needs-fix-up", "ci-failed", "refused"]);

/** What the merge landed still needs its review: none is stored, or the last try failed and may be repeated. */
export const landedOpen = (pm: NonNullable<PrFacts["postmerge"]>): boolean =>
  pm.why !== null && pm.mergedAt >= pm.since && (!pm.review || !!pm.review.error?.startsWith("retry:"));

/** The unassign action of an open PR: kept while it is on the path to merge (in flight, in a batch, work due, a progress state), released in every other state and when a stage gave it up. */
function unassignOf(f: PrFacts, state: PlanState, actions: Action[]): Action[] {
  const fx = fixupOf(f), cf = cifixBucket(f);
  const inBatch = state === "in-batch" || state === "batch-checking" || f.inActiveBatch;
  const flying = inFlightNow(f, state);
  const waitingToReview = (f.reviewHold?.kind === "ci" && !f.reviewHold.red) || f.reviewHold?.kind === "interval";
  const working = actions.some(worksOn) || inBatch || flying;
  // A conflicting PR whose conflict step has nothing to do (asked, held, not approved, done) waits on its author, whatever the queue state says.
  const conflictStuck = f.mergeable === "CONFLICTING" && !!f.conflict && !["merge", "linting", "capped", "ask-retry", "retry", "permission", "infra"].includes(f.conflict.bucket);
  // A comment that did not reach GitHub is posted again by the pipeline after its backoff: the PR stays ours meanwhile.
  const retrying = (f.mergeable === "CONFLICTING" && (f.conflict?.bucket === "ask-retry" || f.conflict?.bucket === "retry" || f.conflict?.bucket === "permission" || f.conflict?.bucket === "infra")) || fx?.bucket === "ask-retry" || fx?.bucket === "retry" || fx?.bucket === "permission" || fx?.bucket === "infra" || cf === "comment-wait" || cf === "retry" || cf === "infra-hold";
  // A PR that failed alone in a batch is still worked while its branch update runs or waits for something other than a person.
  const batchGaveUp = state === "batch-failed" && !(f.failedAlone && aloneUpdate(f) && aloneWait(f).who !== "person");
  const gaveUp = state === "opus-close" || state === "verify-failed" || state === "verify-error" || batchGaveUp || conflictStuck
    || (!!fx && (fx.bucket === "cannot-push" || fx.bucket === "asked" || fx.bucket === "infra-stop" || (fx.bucket === "hold" && !fx.done))) || cf === "failed" || cf === "capped" || cf === "cannot-push" || cf === "done" || cf === "infra-stop"
    || (state === "ci-approval" && !writesOn(f)) || ownImplementation(f)?.state === "stuck";
  const keep = working || retrying || (!gaveUp && (waitingToReview || PROGRESS_STATES.has(state) || state === "batch-failed"));
  return unassignActions(f.assignment, f.ghState === "OPEN", !keep);
}

/** Who a PR in needs-fix-up waits on. Null while a fix-up, conflict, CI-fix or lint action of the PR is due (the action is the next step). */
function fixupWait(f: PrFacts, fx: { bucket: FixupBucket; done: boolean } | null, actions: Action[]): Wait | null {
  if (actions.some((a) => ["fixup", "conflict", "cifix", "lint"].includes(a.kind))) return null;
  // A person's or the pre-merge review's fix-up that failed for a reason of AutoCraft's own or the infrastructure's waits out its retry.
  const own = f.operator?.fix?.retry ?? f.premergeRetry;
  if (own && f.mergeable !== "CONFLICTING") {
    const what = f.operator?.fix?.retry ? "AutoCraft's next try at the requested fix-up" : "AutoCraft's next try at the pre-merge review's fixes";
    return own.kind === "stop" ? infraStop(what, own.why) : own.kind === "hold" ? infraHold(what, own.why, own.at) : system("fix-retry", `${what}${hhmm(own.at)}; the last try did not go through: ${own.why}`);
  }
  if (!fixAllowed(f)) return ANSWER;
  if (f.mergeable === "CONFLICTING") return f.conflict?.bucket === "unapproved" ? pushOff(f)
    : f.conflict?.bucket === "ask-retry" ? unsentWait("the comment asking the contributor to resolve the conflict", f.conflict.until)
    : f.conflict?.bucket === "retry" ? conflictRetry(f.conflict)
    : f.conflict?.bucket === "permission" ? PUSH_PERMISSION
    : f.conflict?.bucket === "infra-stop" ? infraStop(`AutoCraft's next merge of ${f.conflict.base} into its branch`, f.conflict.stop)
    : f.conflict?.bucket === "infra" ? infraHold(`AutoCraft's next merge of ${f.conflict.base} into its branch`, f.conflict.stop, f.conflict.until)
    : contributor("conflict-contributor", "the contributor's merge of the base branch");
  switch (fx?.bucket) {
    case "asked": return AUTHOR_FIXES;
    case "ask-retry": return unsentWait("the comment asking the contributor for the fixes", unsentUntil(f.fixup?.unsent));
    case "retry": return fixRetry(f.fixup?.retry);
    case "permission": return PUSH_PERMISSION;
    case "infra": return infraHold("AutoCraft's next try at the review's fixes", f.fixup?.infra?.why, f.fixup?.infra?.at);
    case "infra-stop": return infraStop("AutoCraft's next try at the review's fixes", f.fixup?.infraStop);
    case "cannot-push": return f.fixup?.recorded.includes("comment-failed") || f.fixup?.unsent === "final" ? person("ask-failed", "a person: the ask comment failed") : f.quiet ? ANSWER : writesOn(f) ? AUTHOR_FIXES : REPO_OFF;
    // On a PR approved for merge, fixes our fix-up cannot make go back to its approver (fixupOf).
    case "hold": return fx.done ? system("fix-running", "the new review of our pushed fix-up") : mergeOwned(f) ? ANSWER : REPO_OFF;
    case "unapproved": return pushOff(f);
    case "ask": case "fix": return null;
    // A review that asks for fixes and lists none the fix-up can make.
    // A person's fix-up request that can no longer run holds the review's fixes back until the leg pass ends it (src/preapproval endStaleRequests).
    default: return f.operator?.fix ? REQUEST_ENDS : f.fixup?.fixes === 0 ? ANSWER : system("fix-running", "the review's fixes to be applied");
  }
}

/** What an unstarted PR waits on. */
export const NOT_STARTED_WAIT = "a maintainer to start it";
/** What an unstarted PR waits on, with the reason that alone keeps it off the auto path. */
function notStartedWait(f: PrFacts): Wait {
  if (ruledOut(f)) return person("not-started", `${f.ruledOut!.join(", ")}; waits for a maintainer`);
  if (!f.duplicates || !onAutoPath({ ...f, duplicates: undefined })) return person("not-started", NOT_STARTED_WAIT);
  return person("duplicate", `duplicates ${f.duplicates.of.map((n) => `${f.repo}#${n}`).join(", ")}; waits for ${f.duplicates.compared ? "a maintainer" : "their comparison or a maintainer"}`);
}

/** PassFacts of a decision that has none to give: no re-read pace holds the next diff re-read. */
export const NO_PASS: PassFacts = { rereadPaceAt: 0 };

/**
 * The wait of a plan that plans no step and names nothing it waits for. No decision path may end there: the status says so in plain
 * words instead of showing nothing, the planner's stall guard (src/workflow/stall-guard.ts) counts it as no wait, and the random
 * decision tests (test/invariants.test.ts) fail on it.
 */
export const NO_STEP: Wait = system("no-step", "a step: none is planned and nothing it waits for is known");
/** Plan states that end the work on an open PR, or that a person or its author put it in: they need no step and no wait. */
const SETTLED_STATES: ReadonlySet<PlanState> = new Set(["out-of-scope", "integration", "backlog", "held-backlog", "closed", "merged"]);

/** An item's wait, never none while it is open, in scope, not settled and has no step that moves it: NO_STEP then. */
export function waitOrNoStep(wait: Wait | null, actions: readonly Action[], open: boolean): Wait | null {
  if (wait !== null || !open || actions.some((a) => isWork(a) && !TELLS.has(a.kind))) return wait;
  return NO_STEP;
}

/**
 * What the merge order of its repo holds back of a PR's plan (decidePrs). `update`: the update of its branch from the default branch waits
 * for `after`, the PR ahead of it in that order. `batch`: its direct merge and the update of its branch wait for the repo's batch in flight.
 */
export type LineHold = { kind: "update"; after: string } | { kind: "batch"; batch: string | null };

/**
 * PRs whose branch updates run at once in a repo that requires up-to-date branches. Each merge leaves every other PR behind again, so
 * only one PR can merge between two moves of the default branch: a second update would be overtaken by the first merge, and its CI wasted.
 */
export const LINE_UPDATES = 1;

/**
 * Whether a repo's batch in flight holds its direct merges and branch updates, from the facts of the repo's PRs (the planner's: every
 * open PR; the merge step's: the batch members). A batch that holds a PR GitHub reported behind is in a repo that requires up-to-date
 * branches, where a merge beside it leaves it behind; one the default branch outran (batchOutrun) holds nothing, as it waits to be rebuilt.
 */
export const batchHoldsLine = (facts: readonly PrFacts[]): boolean => facts.some((f) => f.inActiveBatch && f.behind && !f.batchOutrun);

/**
 * The holds of a set of PRs' plans: per repo, the merge order of the PRs whose merge moves the default branch next. While the repo's
 * batch holds the line (batchHoldsLine), its direct merges and branch updates wait for the batch. Otherwise the PRs already updated whose
 * CI on the updated branch is still to report, then the PRs with a direct merge due, then those due for an update (by work score, then
 * number) form the line, and only the first LINE_UPDATES of it are updated; each other waits for the one ahead of it. An updated PR that
 * waits for anything else (a Task Runner, a person, its contributor, a re-check) holds nobody, and a PR whose own update job waits out a
 * failure backoff (PassFacts.laneBackoff) keeps its update but no place in the line.
 */
export function lineHolds(prs: readonly { facts: PrFacts; plan: Plan }[], pass: PassFacts = NO_PASS): Map<PrFacts, LineHold> {
  const out = new Map<PrFacts, LineHold>();
  const byRepo = new Map<string, { facts: PrFacts; plan: Plan }[]>();
  for (const p of prs) if (p.facts.ghState === "OPEN") byRepo.set(p.facts.repo, [...(byRepo.get(p.facts.repo) ?? []), p]);
  const ref = (f: PrFacts) => `${f.repo}#${f.number}`;
  const updating = (p: Plan) => p.actions.some((a) => a.kind === "conflict" && a.params?.update === true);
  // An update for stale CI is overtaken only by a merge that changes what the PR touches, which the freshness rule finds again: it does not line up.
  const lined = (p: { facts: PrFacts; plan: Plan }) => updating(p.plan) && p.facts.behind;
  const direct = (p: Plan) => p.actions.some((a) => a.kind === "merge" && a.params?.path === "direct");
  for (const list of byRepo.values()) {
    if (batchHoldsLine(list.map((p) => p.facts))) {
      const batch = list.find((p) => p.facts.integration)?.facts;
      for (const p of list) if (updating(p.plan) || direct(p.plan)) out.set(p.facts, { kind: "batch", batch: batch ? ref(batch) : null });
      continue;
    }
    const backoff = (p: { facts: PrFacts }) => !!pass.laneBackoff?.has(ref(p.facts));
    const due = list.filter((p) => lined(p) && !backoff(p));
    if (!due.length) continue;
    // CI on the updated branch: running, or not yet reported at the new head. One that has not finished past the repo's bound waits
    // under its own code (ci-unreported) and holds the line no longer.
    const ciOnUpdate = (p: { facts: PrFacts; plan: Plan }) => p.plan.state === "waiting-ci" && p.plan.waitCode === "ci" && (p.facts.ci === "pending" || p.facts.ci === "unknown");
    const inFlight = list.filter((p) => !updating(p.plan) && !direct(p.plan) && p.facts.baseUpdates > 0 && !p.facts.behind && !p.facts.inActiveBatch
      && p.facts.mergeable === "MERGEABLE" && ciOnUpdate(p));
    const order = (a: { facts: PrFacts }, b: { facts: PrFacts }) => byScore(a.facts.score, b.facts.score) || a.facts.number - b.facts.number;
    const line = [...inFlight.sort(order), ...list.filter((p) => direct(p.plan)).sort(order), ...due.sort(order)];
    line.forEach((p, i) => { if (i >= LINE_UPDATES && lined(p)) out.set(p.facts, { kind: "update", after: ref(line[i - 1]!.facts) }); });
  }
  return out;
}

/** Failed tries at combining a PR with the PRs it overlaps after which it lands on its own (src/merge/overlap.ts). */
export const OVERLAP_TRIES = 2;

/**
 * How a PR that changes files another approved PR with a merge due changes lands: `together` with them in one integration batch (the
 * group is named by its first ref), or on its own `after` the PR ahead of it, once combining it failed OVERLAP_TRIES times.
 */
export type OverlapHold = { kind: "together"; group: string } | { kind: "after"; after: string; reason: string | null };

/**
 * The overlap holds of a set of PRs' plans. Two PRs overlap when their merges are due (and may go to a batch), both have a live workflow
 * whose files are read, and they change a file in common: merged one by one, each merge would leave the other conflicting, to be merged
 * with the default branch, reviewed and run through CI again. Per repo, the connected sets of overlapping PRs land together; the batch
 * combines a member that conflicts with the members before it in a fix session (src/merge/overlap.ts). A PR whose combining failed
 * OVERLAP_TRIES times at its head stays out of the sets and merges on its own after the first PR it overlaps in merge order; once that
 * one merged, its conflict goes through the conflict step as any other.
 */
export function overlapHolds(prs: readonly { facts: PrFacts; plan: Plan }[]): Map<PrFacts, OverlapHold> {
  const out = new Map<PrFacts, OverlapHold>();
  const due = (p: { facts: PrFacts; plan: Plan }) => !!p.facts.files?.length && !p.facts.quiet && !p.facts.inActiveBatch
    && p.plan.actions.some((a) => a.kind === "merge" && a.params?.batchable === true);
  const byRepo = new Map<string, PrFacts[]>();
  for (const p of prs) if (due(p)) byRepo.set(p.facts.repo, [...(byRepo.get(p.facts.repo) ?? []), p.facts]);
  const ref = (f: PrFacts) => `${f.repo}#${f.number}`;
  const order = (a: PrFacts, b: PrFacts) => byScore(a.score, b.score) || a.number - b.number;
  const shares = (a: PrFacts, b: PrFacts) => { const s = new Set(a.files); return b.files!.some((p) => s.has(p)); };
  const gaveUp = (f: PrFacts) => (f.overlapFailed?.failures ?? 0) >= OVERLAP_TRIES;
  for (const list of byRepo.values()) {
    if (list.length < 2) continue;
    list.sort(order);
    const tried = list.filter((f) => !gaveUp(f));
    // Connected sets by a shared file: each PR joins the set of the first earlier PR it overlaps, merging the sets it bridges.
    const root = new Map<PrFacts, PrFacts>(tried.map((f) => [f, f]));
    const find = (f: PrFacts): PrFacts => { let r = f; while (root.get(r) !== r) r = root.get(r)!; return r; };
    for (let i = 0; i < tried.length; i++) for (let j = 0; j < i; j++) {
      if (!shares(tried[i]!, tried[j]!)) continue;
      const a = find(tried[i]!), b = find(tried[j]!);
      if (a !== b) root.set(order(a, b) <= 0 ? b : a, order(a, b) <= 0 ? a : b);
    }
    const size = new Map<PrFacts, number>();
    for (const f of tried) size.set(find(f), (size.get(find(f)) ?? 0) + 1);
    for (const f of tried) if (size.get(find(f))! > 1) out.set(f, { kind: "together", group: ref(find(f)) });
    for (const f of list) {
      if (!gaveUp(f)) continue;
      const ahead = list.find((o) => o !== f && order(o, f) < 0 && shares(f, o));
      if (ahead) out.set(f, { kind: "after", after: ref(ahead), reason: f.overlapFailed!.reason });
    }
  }
  return out;
}

/** The plans of a set of PRs decided together: each as decidePr decides it, with what its repo's merge order holds back (lineHolds) and which PRs land together (overlapHolds). */
export function decidePrs(facts: readonly PrFacts[], pass: PassFacts = NO_PASS): Plan[] {
  const first = facts.map((f) => ({ facts: f, plan: decidePr(f, pass) }));
  const holds = lineHolds(first, pass);
  const overlaps = overlapHolds(first);
  return first.map(({ facts: f, plan }) => { const h = holds.get(f), o = overlaps.get(f); return h || o ? decidePr(f, pass, h, o) : plan; });
}

export function decidePr(f: PrFacts, pass: PassFacts = NO_PASS, hold?: LineHold, overlap?: OverlapHold): Plan {
  const plan = (state: PlanState, p: Partial<Omit<Plan, "wait" | "waitKind" | "waitCode">> & { wait?: Wait | null } = {}): Plan => {
    const actions = permitted(f, p.actions ?? []);
    const wait = waitOrNoStep(p.wait ?? refusedWait(actions), actions, f.ghState === "OPEN" && f.inScope && !f.integration && !SETTLED_STATES.has(state));
    return {
      repo: f.repo, number: f.number, head: f.head, state, path: null, reasons: [], note: null, eligible: false, conflictNote: null, ...p,
      ...waitFields(wait), actions,
    };
  };
  const act = (kind: Action["kind"], head: string | null, params?: Record<string, unknown>): Action => ({ kind, head, ...(params ? { params } : {}) });
  const r = f.review;
  const open = f.ghState === "OPEN";

  const pm = f.postmerge;
  const postmerge = pm && landedOpen(pm) && !(pm.review && pm.review.at > new Date(f.now - RETRY_AFTER_MS).toISOString()) ? [act("postmerge", pm.head)] : [];
  // What a merge landed is reviewed outside the scope too (gates.ts). An open item nobody started in a repo that is off waits for a person or its switch.
  if (!f.inScope) return open ? plan("out-of-scope", { actions: unassignActions(f.assignment, open, true), ...(f.repoOn ? {} : { wait: REPO_OFF }) }) : plan("closed", { actions: postmerge });
  // Our own integration PRs only carry reviewed PRs: their runs wait for approval like a member's.
  if (f.integration) {
    const approve = f.runs && (f.runs.reread || (f.runs.crossRepo && f.runs.approvable > 0));
    return plan("integration", { actions: approve ? [act("approve-ci", f.head)] : [] });
  }
  // The mirror shows a head we already pushed off: anything planned or asked here would be about a commit that is gone, and the PR is still ours, so the assignment stays.
  if (open && f.pushedOff) return plan("pushed", { wait: system("mirror", "the mirror to show our push") });
  const held = f.heldBacklog;

  // Actions that do not depend on the PR's place in the queue.
  const extra: Action[] = [];
  const im = ownImplementation(f);
  const attempt = liveAttempt(f);
  // The session's next step on the PR: the revision due at the head, a revision that has started (also when its issue was
  // closed or held, where the issue plans nothing), or, once the PR merged or closed, the end of the attempt (the revise
  // work records it and ends the workspace). While the repo's Implement feature is off, or nobody it runs for settles on the
  // repo, an open PR plans no revision and waits.
  const implDue = open && !!im && (im.state === "revising" || !!reviseOf(f));
  const retry = im?.state === "revising" && im.ownRetry && f.now < im.ownRetry.dueAt ? ownRetryWait(im.ownRetry) : null;
  const implHeld = implDue ? (f.repoFacts.implementOn ? retry ?? standingWait(im!, f.repo) : system("implement-off", implementOffWait(f.repo))) : null;
  // Ending the attempt is bookkeeping (no GitHub write, no session): it runs whatever the switch says.
  const implementAct = implDue && !implHeld ? act("implement", f.head, { bucket: "revise", issue: im!.issue })
    : attempt && !open ? act("implement", null, { bucket: "revise", issue: attempt.issue }) : null;
  if (implementAct && !open) extra.push(implementAct);
  extra.push(...postmerge);
  // An operator's fix-up of this head (a resolution card's step, or the first part of a pre-approved merge); it needs no review verdict.
  const opFix = f.operator?.fix;
  if (opFix && !opFix.retry && f.ghState === "OPEN" && !f.heldBacklog && f.head && !f.draft && f.mergeable !== "CONFLICTING" && !f.lint.some((l) => l.source === "operator")
    && f.pushable && pushAllowed(f, "fixup", true) && opFix.attempts + 1 <= FIXUP_MAX_ATTEMPTS) extra.push(act("fixup", f.head, { bucket: "fix", source: "operator" }));

  // A PR nobody started and that is off the auto path gets no model work and no question.
  if (open && notStarted(f)) {
    return plan(held ? "backlog" : "not-started", { actions: unassignActions(f.assignment, open, true), wait: notStartedWait(f) });
  }
  const mx = mergeEntry(f);

  const mergedByUs = f.lastMerge?.outcome === "merged";
  const takeReview = !!r && (r.verdict === "take" || r.verdict === "take-fix");
  const merged = f.ghState === "MERGED" || mergedByUs;
  // A review older than a comment or review by someone else, or at another head, leaves the PR out of the queue until it is reviewed again.
  // A merge-entry PR is in the queue at its head without one. A draft is not in the queue.
  const ready = open && !isDraft(f);
  const inQueue = (takeReview && (merged || (ready && !r.stale && r.head === f.head))) || (mx && ready);
  // The head the queue's steps work on: the reviewed head, or a merge-entry PR's own head.
  const qHead = mx ? f.head : r?.head ?? null;

  const actions: Action[] = [...extra];
  let e: Entry | null = null;
  let state: PlanState;
  if (inQueue) {
    e = queueEntry(f, merged, !merged);
    state = e.state;
  } else if (held) state = "backlog";
  else if (f.draft) state = "draft";
  else if (r && r.head === f.head && !r.stale && r.verdict === "hold") state = "opus-hold";
  else if (r && r.head === f.head && !r.stale && r.verdict === "close") state = "opus-close";
  else state = r ? "review-stale" : "not-reviewed";

  if (!open && !inQueue) return plan("closed", { actions: extra });
  // A merged PR has only its post-merge review to do.
  if (merged) return plan(state, { ...(e ? { path: e.path, reasons: e.reasons, note: e.note, eligible: eligible(f, e) } : {}), actions: extra });

  // Review: no review at the head, or one made stale (a PR at its re-review cap waits).
  // A head whose earlier review carries over our checked fix-up is carried, not reviewed.
  // A due review waits while another item blocks the PR, CI at the head has not passed, or the day's review cap is used (src/review/gate.ts); a carry
  // only waits for red CI: it calls no model, and the steps after it (pre-merge review, Verify) run while CI runs.
  let reviewWait: Wait | null = null;
  if (!held && !f.draft && !!f.head && !mx && f.carriable) {
    if (f.reviewHold?.kind === "ci" && f.reviewHold.red) reviewWait = reviewHoldWait(f.reviewHold);
    else actions.push(act("carry", f.head));
  } else if (!held && reviewDue(f)) {
    if (f.reviewHold) reviewWait = reviewHoldWait(f.reviewHold);
    else actions.push(act("review", f.head));
  } else if (!held && !f.draft && !mx && r && r.head === f.head && r.stale && !r.staleActionable) {
    reviewWait = system("review-cap", "review cap for today reached; next on a maintainer's request or tomorrow");
  }

  // Post the review.
  if (!held && !f.authorIsPipeline && !f.batchPr && r && f.post.postable && r.head === f.head) {
    const p = f.post.posted;
    if (!(p && p.head === f.head && r.at <= (p.opusAt ?? p.at ?? ""))) actions.push(act("post-review", f.head));
  }

  // File the follow-ups of a PR approved for merge: the defects of its pre-merge review at the head that do not stop the merge, once per head.
  const fileFollowUps = () => {
    if (followUpsDue(f)) actions.push(act("followups", f.head, { source: "premerge" }));
    // And the review's fixes and hold that do not block it: of the reviewed head, planned at the PR's head.
    if (reviewFollowUpsDue(f)) actions.push(act("followups", f.head, { source: "review", reviewHead: f.review!.filingHead }));
  };
  if (!held && filesAtOnce(f)) fileFollowUps();

  // Verify: a take at the head (or a merge entry, which has no review), CI not failing, not verified yet (a stale verification does not count).
  // A PR approved for merge is verified once, at the head it merges (verifyDue).
  // A head that is updated from the base first is not verified: the updated head is (verified once, on the head that merges).
  const verifiable = !baseUpdateDue(f) && (mx ? !!f.head : !!r && r.head === f.head && r.verdict === "take" && !r.stale && verifyDue(f));
  const again = f.verification?.retryAt !== undefined && f.verification.retryAt <= f.now;
  if (!held && !f.draft && verifiable && f.ci !== "failure" && (!f.verification || f.verification.state === "stale" || again)) {
    actions.push(act("verify", f.head, { bucket: f.verifyCarry ? "carry" : f.verifyUnavailable ? "unavailable" : "plan" }));
  }

  // Approve the CI runs GitHub holds for a fork PR's reviewed head; on a PR a person started, approved or commanded (a merge entry among
  // them), reviewed or not, at the head they did so at or our own pushes on top of it. A fork's runs use its own workflow files, so an
  // author's commits after that head (which may change .github/) are approved only once a take review reads them; our own pushes write
  // no CI files (trustPath), and a merge of the default branch brings only its own.
  const seen = personWork(f) && (!!f.personSawHead || !!ownImplementation(f));
  const approveHead = (r && takeReview && r.head === f.head) || seen ? f.head : null;
  if (!held && approveHead && f.checksHere && f.checksOpen && f.runs
    && (f.runs.reread || (f.runs.crossRepo && f.runs.approvable > 0))) actions.push(act("approve-ci", approveHead));

  // Fix-up of a take-fix review's fixes, or of the pre-merge review's defect fixes.
  const fx = fixupOf(f);
  // The review's own fix-up waits while an operator's fix-up of the head is queued: two pushes would move the head under each other.
  if (f.operator?.fix) { /* the operator's fix-up above */ }
  else if (fx) {
    if (fx.bucket === "ask" || (!fx.done && (fx.bucket === "cannot-push" || fx.bucket === "fix"))) actions.push(act("fixup", f.head, { bucket: fx.bucket, source: "review" }));
  } else if (e && e.state === "needs-fix-up" && e.premerge === "fix" && f.mergeable !== "CONFLICTING" && !f.draft && premergeFix(f) === "fix") {
    actions.push(act("fixup", f.head, { bucket: "fix", source: "premerge" }));
  }

  // Merge the base branch into a conflicting PR that is wanted, or ask the contributor. A person's fix-up queued at the head lets the base
  // in first, also on a PR whose review holds it: the fix-up follows the merge (src/workflow/advance.ts carryFixups).
  if (f.conflict && f.conflict.baseOk && f.mergeable === "CONFLICTING" && (fixAllowed(f) || !!f.operator?.fix) && conflictWanted(f) && !f.draft && !held && !f.inActiveBatch) {
    // No push to a PR whose maintainer asked for changes: those come first. Where only the person's fix-up wants the PR, the base merge is
    // theirs too (core/may.ts mayPush).
    const byFix = !fixAllowed(f) && !!f.operator?.fix;
    if ((f.conflict.bucket === "merge" && !f.changesRequested) || f.conflict.bucket === "ask") actions.push(act("conflict", f.head, { bucket: f.conflict.bucket, ...(byFix ? { source: "operator" } : {}) }));
  } else if (baseUpdateDue(f) && !held && !hold) {
    // The same merge of the base brings a PR that is behind up to date; it never asks the contributor (a branch we cannot push goes to a batch).
    // Only the PR next in its repo's merge order is updated (LineHold).
    actions.push(act("conflict", f.head, { bucket: "merge", update: true }));
  }

  // An implementation PR goes back to its session for the review's fixes and red CI, after a conflict is merged away.
  if (implementAct && open) actions.push(implementAct);

  const cf = cifixOf(f);
  if (cf && cf !== "other") {
    // Repairing our own breakage comes before every other action of the PR.
    if ((f.brokeByUs || f.gateRed) && (cf === "work" || cf === "collect")) actions.unshift(act("cifix", f.head, { bucket: cf }));
    else actions.push(act("cifix", f.head, { bucket: cf }));
  }

  // The CI fix has nothing to fix while the queue reads CI as failing: Merge could not take effect, so a person answers the workflow's recommendation.
  const idleCi = e && e.state === "ci-failed" && !held ? ciFixIdle(f) : null;
  const holdState = (state === "opus-hold" && !!r && !held) || !!idleCi;

  // Stored model patches whose lint task ended: the collect step folds the format changes and pushes, or sends the findings back to the model.
  for (const l of f.lint) {
    // A conflict resolution is collected while the PR still conflicts; every other patch needs it not to. Under a maintainer's
    // changes-requested review only a patch somebody asked for is pushed.
    const conflicted = l.step === "conflict";
    const basic = l.ended && open && !f.draft && (conflicted ? f.mergeable === "CONFLICTING" && !!f.conflict?.baseOk && !f.inActiveBatch : f.mergeable !== "CONFLICTING") && !f.heldBacklog && !!f.head
      && (!f.changesRequested || l.source === "operator");
    // An operator's patch needs no review at the head; every other patch needs a take review there that is not stale.
    // A CI fix of our own breakage is reviewed against the head before the push.
    const reviewed = l.source === "operator" || (mx && notHeld(f)) || (l.step === "cifix" && (!!f.brokeByUs || !!f.gateRed) && !!r && takeReview && notHeld(f)) || (!!r && takeReview && r.head === f.head && !r.stale && notHeld(f));
    // A patch of the review's or the pre-merge review's own fixes, stored before a maintainer took the PR up for review only, is not pushed.
    const approved = f.pushable ? pushAllowed(f, l.step, l.source === "operator") && (l.source === "operator" || fixAllowed(f)) : l.step === "cifix" && writesOn(f) && !f.quiet;
    // A CI fix patch whose comment did not reach GitHub is posted again once the backoff ends, and not after the last one.
    const unsentHeld = l.step === "cifix" && !!f.cifix?.unsent;
    // A stored patch whose push or check is tried again later waits out the backoff (fixRetry, conflictRetry), or for a workspace (workspaceInfra).
    const backoff = l.step === "conflict" ? f.conflict?.bucket === "retry" || f.conflict?.bucket === "infra" || f.conflict?.bucket === "infra-stop"
      : l.step === "cifix" ? !!f.cifix?.retry || !!f.cifix?.infraHold || !!f.cifix?.infraStop
        : l.step === "fixup" && (l.source === "review" ? !!f.fixup?.retry || !!f.fixup?.infra || !!f.fixup?.infraStop : l.source === "operator" ? !!f.operator?.fix?.retry : l.source === "premerge" && !!f.premergeRetry);
    if (basic && reviewed && approved && !unsentHeld && !backoff) actions.push(act("lint", f.head, { bucket: l.step, source: l.source }));
  }

  let filingHeld: boolean | "retry" = false;
  let batchHeld = false, overlapHeld = false;
  if (e) {
    if ((e.state === "waiting-premerge" || premergeEarly(f, e)) && mergeAllowed(f) && premergeRetryDue(f)) actions.push(act("premerge", qHead));
    // The follow-ups of an approved PR are filed before it merges; a filing the pipeline's own job may not run (refused, or the pipeline off) holds nothing back.
    const retrying = followUpsRetrying(f);
    const filingFirst = (followUpsDue(f) || reviewFollowUpsDue(f) || retrying) && mayRun({ facts: f, action: act("followups", f.head) }, "pipeline").ok;
    const singleOnly = aloneWhy(f) !== null;
    // A PR merges directly; one found behind that no update of ours brings up to date goes to a batch, unless it may only merge alone: that
    // one waits (behindAloneWait), as GitHub refuses its merge. A direct merge waits while its repo's batch is in flight (LineHold). PRs that
    // change the same files go to a batch together, or one by one where combining them failed (OverlapHold).
    const together = overlap?.kind === "together" && !singleOnly;
    const toBatch = (batchFallback(f) || together) && !singleOnly;
    const staleOk = staleAccepted(f);
    const mergeDue = eligible(f, e) && (!refusedAsBefore(f, e) || toBatch || staleOk) && !f.mergeWaiting && !baseUpdateDue(f) && behindAloneWait(f) === null;
    batchHeld = mergeDue && hold?.kind === "batch" && !toBatch;
    overlapHeld = mergeDue && !toBatch && overlap?.kind === "after";
    if (batchHeld || overlapHeld) { /* waits for the batch in flight, or for the PR it overlaps (queueWait) */ }
    else if (mergeDue && filingFirst) {
      filingHeld = retrying && !followUpsDue(f) && !reviewFollowUpsDue(f) ? "retry" : true;
      if (!held && !filesAtOnce(f)) fileFollowUps();
    }
    else if (mergeDue) actions.push(act("merge", qHead, { singleOnly, batchable: !singleOnly, path: toBatch ? "batch" : "direct", ...(staleOk ? { staleOk } : {}), ...(together ? { overlap: overlap.group } : {}) }));
  }

  // A pre-approved merge before its hand-over: the PR is not merged or batched meanwhile (src/preapproval).
  // A merge entry's pre-merge review is part of its own path, before the hand-over.
  if (f.operator?.hold) for (let i = actions.length - 1; i >= 0; i--) if (["merge", ...(mx ? [] : ["premerge"])].includes(actions[i]!.kind)) actions.splice(i, 1);
  // Its pre-merge review is the one thing it still needs from the queue: the merge is handed over only after a clean one at the head.
  const premergePlanned = (): boolean => actions.some((a) => a.kind === "premerge");
  if (f.operator?.premerge && e && inQueue && !premergePlanned() && mergeAllowed(f) && !f.draft && !f.baseOffDefault && ciOpen(f) && f.mergeable === "MERGEABLE" && premergeRetryDue(f)) actions.push(act("premerge", qHead));

  // A diff that waits for what the merge rule reads beside it is read again by the pre-merge step, with no model call; after a read that left it waiting, an hour later.
  if (f.diffPending && r && f.ghState === "OPEN" && rereadDue(f, pass) && !premergePlanned()) actions.push(act("premerge", r.head));

  actions.push(...unassignOf(f, state, actions));

  const main = actions.some((a) => ["review", "carry", "premerge", "merge", "verify", "implement"].includes(a.kind));
  const stuckState = (): Wait | null => {
    const stuck = unknownStuck(f);
    return stuck ? person("mergeable-stuck", `${stuck}; closing and reopening the PR on GitHub makes it compute the state`) : null;
  };
  const queueWait = (st: QueueState): Wait | null => {
    if (st === "waiting-ci" && f.mergeable !== "MERGEABLE" && f.mergeable !== "CONFLICTING" && f.unknown) {
      return stuckState() ?? system("mergeable-unknown", `GitHub's merge state, unknown since ${f.unknown.since.slice(11, 16)} (unknown for ${f.unknown.reads} checks reads in a row)`);
    }
    if (st === "ci-approval") return runsWait(f);
    // A batch holds its members' merges while merges are paused on the repo: the pause is what it waits on.
    if ((st === "in-batch" || st === "batch-checking") && f.tripped?.merge) return breakerWait("merge", f.tripped.merge);
    if (overlapHeld && overlap?.kind === "after") {
      return system("overlap", `the merge of ${overlap.after} first: both change the same files, and combining them in one batch failed ${OVERLAP_TRIES} times${overlap.reason ? ` (${excerpt(overlap.reason)})` : ""}`);
    }
    if (baseUpdateDue(f)) return system("base-update", `the update of its branch from the default branch, ${updateWhy(f)}`);
    const alone = behindAloneWait(f);
    if (alone) return alone;
    // Past the repo's bound with CI not reported or not finished, the PR leaves the update line (lineHolds reads only code "ci") and waits on GitHub alone.
    if (st === "waiting-ci" && f.ciUnreported?.head === f.head) {
      return system("ci-unreported", `CI has not ${f.ci === "pending" ? "finished" : "reported"} on ${f.ciUnreported.head.slice(0, 7)}, its branch updated from the default branch at ${f.ciUnreported.since.slice(11, 16)} UTC`);
    }
    if (st === "waiting-ci" && f.baseUpdates > 0 && f.mergeable === "MERGEABLE") return system("ci", "CI on its branch, updated from the default branch");
    if ((st === "in-batch" || st === "batch-checking") && (f.behind || f.staleCi)) {
      return system("batch", f.baseUpdates >= BASE_UPDATES_BEFORE_BATCH ? `its batch: the default branch moved before CI finished on the last ${f.baseUpdates} updates of its branch` : `its batch: ${f.behind ? "its branch is behind the default branch" : "its CI ran on an older default branch"} and AutoCraft cannot update it`);
    }
    if (st === "waiting-ci" && f.vsMain && "comparing" in f.vsMain) {
      return system("ci", `a comparison of its CI failures with the red default branch's${f.vsMain.at === null ? "" : `, read again after ${new Date(f.vsMain.at).toISOString().slice(11, 16)}`}`);
    }
    if (st === "waiting-verify" && f.verification?.retryAt !== undefined) {
      return system("verification", `verification, run again at ${new Date(f.verification.retryAt).toISOString().slice(11, 16)} UTC after it errored`);
    }
    // What no approval gets past; a started PR nobody approved is asked about as a whole.
    const w = workflowOf(f);
    if (st === "needs-decision" && (!w || w.approved || w.entry === "merge")) {
      if (f.baseOffDefault) return person("base-off-default", "a person: its base is not the default branch, and AutoCraft merges only into that");
      if (e?.noCi) return person("no-ci", "a person: the repo has no CI, and AutoCraft merges only on green CI");
      if (f.screenshots) return person("screenshots", `a person: the screenshots show a regression${f.screenshots.summary ? ` (${excerpt(f.screenshots.summary)})` : ""}`);
    }
    // The leg of an approved merge carries these past a person's answer, which its hand-over makes good: until then they are no question.
    if ((st === "batch-failed" || (st === "refused" && refusalStuck(f))) && legWorks(f)) return LEG;
    if (st === "batch-failed" && f.failedAlone) return aloneWait(f);
    // The leg carries a merge its person approved past what keeps the PR off the rule; a merge state that stays unknown stops the leg too.
    if (st === "needs-decision" && legWorks(f)) return stuckState() ?? LEG;
    // In a repo that is on, only a person's end of its work or a duplicate keeps a PR nobody started from merging (src/core/may.ts handsOff).
    if (st === "waiting-premerge" && !workflowOf(f) && !mergeAllowed(f)) return f.repoOn ? person("ended", "a maintainer to start it") : REPO_OFF;
    if (f.mergeWaiting && f.mergeLacksAccess && e && eligible(f, e)) return person("actor-gone", `a maintainer of ${f.repo} to approve the merge again: ${f.may.workflow?.approvedBy ?? f.may.workflow?.startedBy ?? "its approver"} has no write access there`);
    if (f.mergeWaiting && e && eligible(f, e)) return person("sign-in", "the sign-in or access of the person who approved the merge");
    if (st === "refused" && refusalStuck(f)) return person("merge-refused", `a person: the merge was refused (${excerpt(f.lastMerge!.reason!)})`);
    // Nothing moves the merge of a PR that asks: its question is what it waits on.
    const asking = f.may.workflow?.state === "blocked" ? ASKS_AGAIN : f.may.workflow?.state === "recommending" ? ANSWER : null;
    if (asking && (st === "waiting-premerge" || (st === "ready" && e?.path === "maintainer"))) return asking;
    if (st === "ready" && e?.path === "maintainer") return system("hand-over", "the approved merge to be handed over to its approver");
    return WAITS[st] ?? null;
  };
  // A PR the checks read as no longer open (gone) is a draft until the mirror shows it closed, with or without a queue entry.
  const draftWait: Wait | null = state !== "draft" || !f.draft ? null : f.gone ? system("mirror", "the mirror to show that it is closed") : contributor("draft", "the pull request to be marked ready for review");
  // A hold review waits for a maintainer's answer to the workflow's recommendation.
  const holdWait: Wait | null = !holdState ? null : idleCi ? person("ci-nothing-to-fix", `a person: ${idleCi}`) : ANSWER;
  // A review that says close: a started PR's workflow asks its maintainer (src/workflow/ask.ts); one nobody started waits for someone to take it up.
  const closeWait: Wait | null = state !== "opus-close" || !r || held ? null : workflowOf(f) ? ANSWER : person("not-started", "a maintainer: the review says close");
  // An implementation PR whose session revises it, or whose revision is stuck: that is what it waits on, whatever the queue state.
  const implWait: Wait | null = implHeld ?? (im?.state === "revising" ? system("revision", `the implementation session's revision for #${im.issue}`)
    : im?.state === "stuck" ? person("implement-stuck", `a maintainer's answer on the stuck implementation of #${im.issue}`)
    : im && open && !!f.head && im.revisedHeads.includes(f.head) && redAtHead(f) ? person("revision-failed", "a person: CI is red at the head and has nothing for the implementation session to fix")
    : im && im.state === "pr-opened" && open && !!f.head && im.revisedHeads.includes(f.head) && r?.head === f.head && !r.stale && r.verdict === "take-fix" ? person("revision-failed", "a person: the implementation session ended without the review's fixes") : null);
  // A revision in progress is what the PR waits on, also while its continuation is planned.
  const wait: Wait | null = im?.state === "revising" && open ? implWait : main ? null : implWait ?? (e ? (f.draft ? system("mirror", "the mirror to show that it is closed") : stuckWait(f) ?? (e.state === "needs-fix-up" ? fixupWait(f, fx, actions) : queueWait(e.state))) : null);
  // A review hold names what the pre-approved merge itself waits for, so it comes before the generic pre-approval wait.
  const filingWait = filingHeld === "retry" ? system("followups", `its follow-ups to be filed before the merge, again after ${new Date(f.followUps!.retry!.at).toISOString().slice(11, 16)}: the last try did not reach GitHub`)
    : filingHeld ? system("followups", "its follow-ups to be filed before the merge") : null;
  // What the repo's merge line held back of the plan is what that work waits on, whatever else the PR's state names.
  const lineWait: Wait | null = hold?.kind === "batch" && (batchHeld || baseUpdateDue(f)) ? system("batch-wait", `the batch in flight in ${f.repo}${hold.batch ? ` (${hold.batch})` : ""}: the default branch requires up-to-date branches, so a merge beside it would leave it behind`)
    : hold?.kind === "update" && baseUpdateDue(f) ? system("update-line", `the update of its branch from the default branch, ${updateWhy(f)}: next after ${hold.after} merges`) : null;
  const finalWait: Wait | null = filingWait ?? lineWait ?? wait ?? (main ? null : draftWait ?? holdWait ?? closeWait ?? unreviewedWait(f))
    ?? (main ? null : reviewWait ?? (f.operator?.hold ? LEG : f.operator?.fix ? REQUEST_ENDS : null));
  return plan(state, { ...(e ? { path: e.path, reasons: e.reasons, note: e.note, conflictNote: e.conflictNote, eligible: eligible(f, e) } : {}), actions, wait: finalWait });
}
