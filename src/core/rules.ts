// Constants and pure helpers of the merge rule, shared by the old modules (which re-export them) and by decide.ts. No imports,
// so the web client can use them.

/** Type labels whose PRs may merge without asking. */
export const RULE_LABELS = ["bugfix", "infra"];
/** Sizes that may merge without asking. */
export const RULE_SIZES = ["S", "M"];
/** Tiers that count as on the whitelist. */
export type Tier = "whitelisted" | "not" | "allow" | "deny";
export const RULE_TIERS: Tier[] = ["whitelisted", "allow"];

/**
 * The PRs that go through review, fix-up and merge with nobody starting them: small and
 * medium bug fixes (and infra) from whitelisted authors, the merge rule's own criteria, with a label no unsure referee settled,
 * no needs-decision flag and no duplicate among the repo's open and merged PRs.
 */
export const autoEligible = (p: { label: string | null; size: string; tier: string; labelUnsure?: boolean; needsDecisionFlag: boolean; duplicates?: unknown }): boolean =>
  !p.duplicates && !!p.label && RULE_LABELS.includes(p.label) && RULE_SIZES.includes(p.size) && (RULE_TIERS as string[]).includes(p.tier) && !p.labelUnsure && !p.needsDecisionFlag;

/** Why an unsure Opus take waits for a person instead of merging by the rule. */
/** The review names a decision only a person can make (scope, policy, architecture, reference behaviour): the rule does not merge it. */
export const UNSURE_REASON = "the review leaves a decision to a person";
export const PREMERGE_UNSURE_REASON = "the pre-merge review leaves a decision to a person";
export const PREMERGE_DEFECT_REASON = "the pre-merge review found a defect";
export const PREMERGE_FAILED_REASON = "the pre-merge review failed";

/** Verification states that let a PR merge. */
export const VERIFY_OK = ["passed", "ci-enough"];
export const verifyOk = (state: string | null | undefined): boolean => !!state && VERIFY_OK.includes(state);
/** A PR in a repo Verify cannot build is merged only on a person's approval, which says "not verified". */
export const VERIFY_UNAVAILABLE = "unavailable";
/** A failed or errored verification stops the merge; an approval given after the result stands over it (`override`). */
export const verifyAllows = (path: "rule" | "operator" | "maintainer" | null, state: string | null | undefined, override = false): boolean =>
  verifyOk(state) || (path === "operator" && (state === VERIFY_UNAVAILABLE || (override && (state === "failed" || state === "error"))));

/** A PR whose mergeable state stayed unknown for several checks reads is requested once from GitHub's REST endpoint (src/merge/mergeable.ts); a null answer asks a person. */
export const UNKNOWN_REREADS = 1;

/** A refusal caused by GitHub or the network, not by the PR: tried once more before a person is asked. */
export const TRANSIENT_REFUSAL = /\b5\d\d\b|timed? ?out|ETIMEDOUT|ECONN|EAI_AGAIN|rate limit|temporar|unavailable|bad gateway|base branch was modified/i;

/** A merge refusal that only reports the state of CI, mergeable or the head: it clears when that state changes. Any other refusal is asked about. */
export const STATE_REFUSAL = /^(not ready at merge time|head moved|no longer open|GitHub returned no such PR|the operator's merge answer is gone|verification at|behind the default branch|CI ran on an older default branch)/;
/**
 * The merge step's refusal of a PR that GitHub reports behind its base on a default branch that requires up-to-date branches. The conflict
 * step then merges the base into the branch (an update of ours, which keeps the approval), and the PR merges once CI is green on the new head.
 */
export const BEHIND_REFUSAL = "behind the default branch, which requires branches to be up to date before merging";
/**
 * The merge step's refusal of a PR whose green CI ran on a default branch that has changed since in what the PR touches (src/merge/fresh.ts).
 * The conflict step then merges the base into the branch, as for BEHIND_REFUSAL, and the PR merges once CI is green on the new head.
 */
export const STALE_CI_REFUSAL = "CI ran on an older default branch";
/** GitHub's refusal of a merge because the head is not up to date with its base (gh's and the API's wording). */
export const UP_TO_DATE_REFUSAL = /not up to date with the base branch|head branch is out of date|branch is not up to date|base branch was modified/i;
/**
 * Updates of a PR's branch from its base in a row after which a PR found behind again goes to the integration batches instead: the default
 * branch moved before CI finished on each of them, so another update would most likely be overtaken too.
 */
export const BASE_UPDATES_BEFORE_BATCH = 2;
/** Why a batch whose PR is behind a default branch that requires up-to-date branches is closed and rebuilt on it (the start of its summary). */
export const BEHIND_REBUILT = "the batch PR is behind";
/** Rebuilds of a batch lineage in a row for being behind after which the default branch counts as outrunning its CI (src/merge/batch.ts). */
export const BEHIND_REBUILDS = 3;
/**
 * The summary of an active batch that the default branch outran BEHIND_REBUILDS times in a row: it waits to be rebuilt, and the repo's
 * direct merges and branch updates no longer wait for it. Only that note starts an active batch's summary with BEHIND_REBUILT.
 */
export const batchOutrun = (summary: string | null | undefined): boolean => !!summary?.startsWith(BEHIND_REBUILT);
/** Why nothing merges a PR aimed elsewhere, whoever approves it. */
export const OFF_DEFAULT_REASON = "its base is not the default branch";
/** CI lets a head merge only once it passed, also where a person approved the merge and in a repo that has no CI. */
export const ciAllows = (ci: string | null | undefined): boolean => ci === "success";

/**
 * How long a branch AutoCraft updated from the default branch may go with no CI reported at its new head before the repo's update line
 * moves past it: CI_REPORT_FACTOR times the median time the repo's recent default-branch heads took from first seen to settled, within
 * [CI_REPORT_MIN_MS, CI_REPORT_MAX_MS]; with fewer than CI_REPORT_HISTORY_MIN such heads, CI_REPORT_DEFAULT_MS.
 */
export const CI_REPORT_DEFAULT_MS = 30 * 60_000;
export const CI_REPORT_FACTOR = 2;
export const CI_REPORT_MIN_MS = 10 * 60_000;
export const CI_REPORT_MAX_MS = 2 * 60 * 60_000;
export const CI_REPORT_HISTORY_MIN = 5;
export function ciReportBound(durations: readonly number[]): number {
  if (durations.length < CI_REPORT_HISTORY_MIN) return CI_REPORT_DEFAULT_MS;
  const sorted = [...durations].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.min(CI_REPORT_MAX_MS, Math.max(CI_REPORT_MIN_MS, CI_REPORT_FACTOR * median));
}

export type Size = "S" | "M" | "L";

/**
 * The PR's head commit as best known: the checks table's when it was fetched after the mirror last saw the PR change, else the mirror's.
 */
export function headOf(r: { head_oid: string | null; updated_at: string | null; c_head: string | null; c_at: string | null }): string | null {
  if (r.c_head && r.c_at && (!r.updated_at || r.c_at > r.updated_at)) return r.c_head;
  return r.head_oid ?? r.c_head;
}
/** Same S and M bounds as the dashboard's size column; its L and XL are both L here. */
export function sizeOf(linesChanged: number): Size {
  return linesChanged <= 50 ? "S" : linesChanged <= 300 ? "M" : "L";
}

/** Approval attempts per CI run before the PR is left to a person. */
export const MAX_FAILURES = 2;
/** What a person grants so AutoCraft may approve CI runs. */
export const RUNS_PERMISSION = "the GitHub App's Actions permission (read and write)";
/** Pre-merge tries of a head an hour apart (RETRY_AFTER_MS); the tries after them are 6 hours apart, for about a day. */
export const PREMERGE_QUICK_TRIES = 3;
/** A failed head counts as failed after this many pre-merge tries: the quick ones, then 4 slow ones. */
export const PREMERGE_MAX_TRIES = 7;
/** Automatic fix-up rounds of a PR's pre-merge defects over its whole life; a round that brings a defect back stops them sooner. */
export const PREMERGE_FIX_ROUNDS = 3;
/** How long a failed try waits before the next one. */
export const RETRY_AFTER_MS = 3600_000;
const SLOW_RETRY_MS = 6 * RETRY_AFTER_MS;
/** Waits after pre-merge calls in a row that ended without a reply (a lost Task Runner, an outage), then every 6 hours: they use no try. */
const PREMERGE_LOST_MS = [10 * 60_000, 30 * 60_000, 2 * RETRY_AFTER_MS, SLOW_RETRY_MS];
/** Lost review calls at one head after which the next one counts as a model failure (src/review/gate.ts LOST_BACKOFF_MS has one wait each). */
export const REVIEW_LOST_LIMIT = 4;
/** Lost pre-merge calls in a row at one head after which the next one uses a try, so lost calls too end with a person. */
export const PREMERGE_LOST_LIMIT = PREMERGE_LOST_MS.length;

/**
 * Waits before AutoCraft runs an errored verification of a head again (an error is its own: the build, the plan, a lost task), after the
 * 1st, 2nd and later errors there: an hour, then 6 hours, for about a day. After the last one the error is a person's to settle.
 */
const VERIFY_ERROR_RETRY_MS = [RETRY_AFTER_MS, SLOW_RETRY_MS, SLOW_RETRY_MS, SLOW_RETRY_MS, SLOW_RETRY_MS];

/** When an errored verification runs again (ms); null for a verification in another state, and once its retries are used up. `errors`: the runs made over an error at its head so far. */
export function verifyRetryAt(v: { state: string; finishedAt: string | null; errors?: number | null }): number | null {
  if (v.state !== "error" || !v.finishedAt) return null;
  const d = VERIFY_ERROR_RETRY_MS[Number(v.errors ?? 0)];
  return d === undefined ? null : Date.parse(v.finishedAt) + d;
}

/** When the next pre-merge try of a head whose row holds no findings is due (ms); null once its tries are used up. */
export function premergeRetryAt(row: { at: string; tries: number; lost?: number | null }): number | null {
  if (row.tries >= PREMERGE_MAX_TRIES) return null;
  const lost = Number(row.lost ?? 0);
  if (lost > 0) return Date.parse(row.at) + (PREMERGE_LOST_MS[lost - 1] ?? SLOW_RETRY_MS);
  return Date.parse(row.at) + (row.tries < PREMERGE_QUICK_TRIES ? RETRY_AFTER_MS : SLOW_RETRY_MS);
}

/** The checks a repo starts with as optional: SonarCloud's scan and its analysis report fail no merge. */
export const DEFAULT_OPTIONAL_CHECKS: readonly string[] = ["sonarcloud / SonarCloud Scan", "SonarCloud Code Analysis"];

/** The plain line of a PR or batch whose CI passes because its failing checks fail only where the red default branch fails (src/mainci/no-new.ts). */
export const passesNote = (checks: readonly string[]): string => `CI fails only where main fails (${checks.join(", ")})`;

/** Queue states a PR leaves for its batch's state while it is in a batch. */
export const BATCHABLE = ["ready", "decision-answered-merge", "refused", "waiting-ci"];

/** The queue's note for a conflicted PR, or null when nothing acts on it. */
/** Pushes GitHub refuses because they touch `.github/workflows` without the workflows permission (GitHub App) or scope (OAuth token). */
export const WORKFLOWS_REFUSAL = /refusing to allow an? (GitHub App|OAuth App|Personal Access Token|integration)[^\n]*workflow/i;
/** The reason a fix-up or conflict merge records when GitHub refuses its push for changing CI workflow files (src/fixup/push-error.ts); webhooks match it to try again once the GitHub App's permissions change. */
export const WORKFLOWS_REASON = "GitHub refused the push: it changes CI workflow files (.github/workflows), and AutoCraft's GitHub identity has no permission to write workflows. Grant the GitHub App the Workflows permission (read and write), or merge the base branch into the pull request on GitHub";
/** A push refusal that a permission grant ends: the step holds until the GitHub App's permissions change, and asks nobody. */
export const grantFixes = (reason: string | null | undefined): boolean => !!reason?.startsWith(WORKFLOWS_REASON);

export function conflictNote(bucket: string, base: string): string | null {
  switch (bucket) {
    case "merge": case "linting": return `conflict: merging ${base}`;
    case "ask": case "asked": return "conflict: asked the contributor";
    case "ask-retry": return "conflict: the ask comment is tried again";
    case "held": return "conflict: held";
    case "capped": return "conflict: merge cap for today reached";
    case "retry": return `conflict: merging ${base} again`;
    case "permission": return "conflict: the push waits for the Workflows permission";
    case "infra": return "conflict: held on the infrastructure";
    case "infra-stop": return "conflict: stopped, the infrastructure kept failing";
    default: return null;
  }
}

/** Fix-up tries (pushed, failed, refused or rejected) before the step leaves the PR to a person: since a person last went on with a PR approved for merge, else over the PR's life. */
export const FIXUP_MAX_ATTEMPTS = 2;
/** Review rounds of the author's new commits on a PR approved for merge per UTC day (since a person last went on with it): the next one waits for their answer. A runaway backstop that normal work never reaches. */
export const AUTHOR_ROUNDS_PER_DAY = 10;
/** Lint rounds (a lint task on a stored model patch) per head before the patch is abandoned. */
export const LINT_MAX_ROUNDS = 2;
/** Base branch names a conflict merge accepts. */
export const BASE_NAME = /^[A-Za-z0-9._/-]+$/;

/** CI fix: tries per head, pushed fixes and tries per PR over all heads. */
export const CIFIX_MAX_TRIES = 2;
export const CIFIX_MAX_PUSHES_PER_PR = 2;
export const CIFIX_MAX_TRIES_PER_PR = 4;
/** Reruns of the failed jobs per head where the failure is transient by its evidence: a timed-out, cancelled or lost run, a network or runner error. */
export const CIFIX_INFRA_RERUNS = 2;
/** The reason of the failed try of a head whose failure still looks transient after its reruns. */
export const CIFIX_INFRA_AGAIN_REASON = "the failure still looks like an infrastructure error (a lost runner, a network or runner error) after the reruns of the failed jobs";
/**
 * Integration batches a PR failed alone in during its workflow at which the failure is a person's. Below it the failure is the PR's own on the
 * default branch as it is now: its branch is updated from the default branch, so its own CI shows the failure and the CI fix works on it.
 */
export const BATCH_ALONE_FAILS = 2;
/** Merges of the base branch into one PR per UTC day (pushed ones, over all heads); a busy base branch otherwise keeps a PR in a merge, check and review loop. */
export const CONFLICT_MAX_MERGES_PER_PR_PER_DAY = 2;
export const CIFIX_TRY_STATES = ["formatting", "linting", "superseded", "pushing", "pushed", "failed", "refused", "rejected"];
export const CIFIX_PUSH_STATES = ["pushing", "pushed"];
/** States that end the CI fix step's work at a head. */
export const CIFIX_FINAL_STATES = ["pushed", "pushing", "asked", "push-denied", "cannot-push", "skipped", "comment-failed"];
/** The reason of the `asked` row that hands red CI to the contributor (an `asked` row with a posted patch has another). */
export const CIFIX_ASK_REASON = "the CI fix is left to the contributor";
/** The reason of a `failed` row older code wrote when the failure log could not be read; such a row is no try (it is `unread` now). */
export const CIFIX_NO_LOG_REASON = "no failure log";
/** The reason of a `skipped` row older code wrote for a run that was only cancelled; such a row ends nothing (a cancelled run is rerun now). */
export const CIFIX_CANCELLED_SKIP_REASON = "the run was cancelled";
/**
 * A failure log that cannot be read yet (the run still goes on, GitHub has no log to download yet), or a rerun that left no check
 * result newer than itself, is recorded as `unread`, which is no try, and read again after these delays, then once per the last
 * delay for as long as the head stays the same.
 */
export const CIFIX_UNREAD_DELAYS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];

/**
 * A fix-up or conflict merge that failed for a reason of AutoCraft's own or GitHub's (a push GitHub rejected because the branch moved, a
 * transient GitHub or network error, no model answer, a lost workspace) is recorded as `retry`, which is no try, and runs again after a
 * fresh read of the PR after these delays. A stored patch stays stored across it, so the next run pushes it without a model call.
 */
export const PATCH_RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000];
/** Retries at one head before the next failure there counts as a failed try (with its own message), so the tries reach a person. */
export const PATCH_RETRY_MAX = PATCH_RETRY_DELAYS_MS.length;
/** How long after the first retry of a series at one head the next failure counts as a failed try, however few retries it had. */
export const PATCH_RETRY_SPAN_MS = 2 * 60 * 60_000;
/** The row state of such a failure. */
export const RETRY_STATE = "retry";
/** The infrastructure layer a failure is proven to come from (src/fixup/push-error.ts infraOf): a workspace's pod or exec, or GitHub, the network or a model call nobody took. */
export type InfraKind = "workspace" | "service";
/**
 * The reason prefix of the `retry` row a fix-up, conflict merge or CI fix records when its retries at a head are spent and the failure
 * is the infrastructure's: no try, and no person is asked. The step runs once more INFRA_HOLD_MS after the row, or, for a workspace
 * failure (`(workspace)`), when a workspace of the repo gets ready at least INFRA_RELEASE_MIN_MS after it (src/build/workspace-launch.ts
 * releases the row). The released row keeps its reason, in state RELEASED_STATE.
 */
export const INFRA_HOLD = "the infrastructure failed";
export const INFRA_HOLD_MS = 60 * 60_000;
export const INFRA_RELEASE_MIN_MS = 5 * 60_000;
/** The reason of such a row: the layer, how many times the step was tried, and the last failure. */
export const infraHoldReason = (kind: InfraKind, spent: string, last: string): string => `${INFRA_HOLD} (${kind}): ${spent}; last: ${last}`;
export const WORKSPACE_HOLD = `${INFRA_HOLD} (workspace)`;
export const infraHeld = (reason: string | null | undefined): boolean => !!reason?.startsWith(`${INFRA_HOLD} (`);
/**
 * Past INFRA_HOLD_CYCLES holds at a head, or INFRA_STOP_MS after its first retry, the next infrastructure failure there stops the step
 * with a `retry` row of reason INFRA_STOP: named in the item's status and the health checks, asking no maintainer. It is released once
 * on each runner start (a deploy) and by a person's go-on command; a new head starts anew.
 */
export const INFRA_HOLD_CYCLES = 6;
export const INFRA_STOP_MS = 24 * 3600_000;
export const INFRA_STOP = `${INFRA_HOLD} for`;
export const infraStopReason = (hours: number, last: string): string => `${INFRA_STOP} ${hours} h at this head (${last})`;
export const infraStopped = (reason: string | null | undefined): boolean => !!reason?.startsWith(`${INFRA_STOP} `);
/** The state a released hold or stop row takes: no try, and the retry series at its head goes on through it. */
export const RELEASED_STATE = "released";

/** When the next try after the `n`th (1-based) of a series is due: `delays` in turn, then the last one again for every further try. */
export const repeatAfter = (lastMs: number, n: number, delays: readonly number[]): number => lastMs + delays[Math.min(Math.max(n, 1), delays.length) - 1]!;

/** A follow-up row in state `filing` older than this was left by a job that ended (a restart) before it settled the row: it is tried again. The step's job ends within 10 minutes. */
export const FILING_LEASE_MS = 15 * 60_000;

/**
 * An ask comment that never reached GitHub (the app lane got no token, so no request went out) is recorded as
 * `comment-unsent` and asked again after these delays; one more unsent row past them is final, as `comment-failed` is.
 */
export const COMMENT_UNSENT_DELAYS_MS = [10 * 60_000, 60 * 60_000];
/** Where a head's unsent ask comments (`ats`: their rows' times, ISO) leave the next ask: due (null), due at `until` (ms), or final. */
export function unsentAsk(ats: readonly string[], nowMs: number, delays: readonly number[] = COMMENT_UNSENT_DELAYS_MS): { until: number } | "final" | null {
  if (ats.length === 0) return null;
  if (ats.length > delays.length) return "final";
  const until = Math.max(...ats.map((a) => Date.parse(a))) + delays[ats.length - 1]!;
  return until > nowMs ? { until } : null;
}

/** Setting that holds the pipeline account's login, recorded wherever the pipeline pushes as that account. */
export const PIPELINE_LOGIN_KEY = "pipeline_login";

/**
 * A review in a workspace of its own (src/fixsession/review.ts): the longest it waits for the workspace to get
 * ready, and for a workspace slot within that, before it runs read-only; and the time its call gets beyond the prompt's limit for
 * the builds and tests it runs.
 */
export const REVIEW_WORKSPACE_READY_MS = 10 * 60_000;
export const REVIEW_WORKSPACE_SLOT_MS = 60_000;
export const REVIEW_WORKSPACE_BUILD_MS = 40 * 60_000;
/** The longest such a review's call waits in the queue for a Task Runner that runs workspace calls before the review runs read-only. */
export const REVIEW_WORKSPACE_QUEUE_MS = 30 * 60_000;

/** Build-tool (check) calls one patch-writing model call may make, and the wall time they may take in all. */
export const CHECK_MAX_CALLS = 6;
export const CHECK_MAX_WALL_MS = 45 * 60_000;
/** One check is stopped after CHECK_LIMIT_FACTOR times the repo's median recent duration of that command, clamped to [CHECK_LIMIT_MIN_MS, CHECK_LIMIT_MAX_MS]; without CHECK_HISTORY_MIN finished runs it gets the maximum. */
export const CHECK_LIMIT_FACTOR = 5;
export const CHECK_LIMIT_MIN_MS = 5 * 60_000;
export const CHECK_LIMIT_MAX_MS = 15 * 60_000;
export const CHECK_HISTORY_MIN = 3;
export const CHECK_HISTORY_RUNS = 20;
/** Lines of command output the tool returns to the model. */
export const CHECK_OUTPUT_LINES = 150;

/**
 * Value of the `pipeline_enabled` setting: "1" is on, "drain" is draining (no new jobs; jobs already running keep their writes),
 * anything else is off (running jobs stop writing).
 */
export const PIPELINE_DRAIN = "drain";
/** Whether a job's GitHub writes pass the pipeline switch: on, or draining. */
export const pipelineWrites = (value: string | undefined): boolean => value === "1" || value === PIPELINE_DRAIN;
