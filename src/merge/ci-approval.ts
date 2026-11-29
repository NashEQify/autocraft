// Approves the Actions runs that GitHub holds for approval (`action_required`) on pull requests from outside
// contributors, once the current head has a final take or take-fix review: the review read that code, and the
// runs use GitHub's runners. The checks sync records the waiting runs per PR head from the check suites in its
// query (recordRuns); a merge refused for `action_required` marks the head for a read of its runs (markReread).
// The ci-approve step approves them (approveRuns) in repos that are on, and on PRs a person started in any repo.
import { jobItem } from "../runner/job-items.ts";
import { leaseItem, pacedKey, skipItem } from "../runner/leases.ts";
import { MAX_FAILURES, RUNS_PERMISSION } from "../core/rules.ts";
import { ciAt } from "../core/evidence.ts";
import { optionalChecks } from "../optional-checks.ts";
import { planned, runnable, type Planned } from "../core/select.ts";
import type { PlanSet } from "../core/plan-set.ts";
import type { Exec } from "../fixup/git.ts";
import { guard } from "../core/guard.ts";
import { CLI_BY, type By } from "../core/gates.ts";
import { budgetLine, ghApproveRun, pacedAt, WritePacedError, type Writer } from "../github/write.ts";
import { SECONDARY_LIMIT, SECONDARY_PAUSE_MS } from "../data/control/index.ts";
import type { Gh } from "./safe-merge.ts";
import { slugOf } from "../owners.ts";
import { loadChecks } from "../data/mirror/index.ts";
import { loadRunApprovals, markRereads, recordRuns as saveRuns, RUNS_DENIED, runsSig, saveRunResults } from "../data/merge/index.ts";
import type { RunsInput, Suite, WaitingRun } from "../data/merge/types.ts";
import type { Db } from "../db/index.ts";

export type { Suite, WaitingRun };

/** The stage's audit login. */
export const ACTOR = "ci-approve";
/** Approval attempts per run before the PR is left to a person. */
export { MAX_FAILURES };
/** Refusals by GitHub that repeat when asked again; other errors (network, 5xx) are retried without counting. */
const REPEATABLE = /HTTP (403|422)/;
/** GitHub's answer for a run that waits for no approval (approved already, by us or a person, or ended): nothing is left to approve. */
const NOT_WAITING = /not waiting for approval/i;
/** GitHub's answer when the identity may not approve runs: asking again changes nothing until the permission is granted. */
const NO_PERMISSION = /Resource not accessible by integration|Must have admin rights/i;

const headOf = (repo: string, number: number, head: string): string => `${repo}#${number}@${head}`;

/**
 * Records the workflow runs waiting for approval at each open PR's head, from the check suites the sync read. `recheckDenied`: a mark of
 * refused permission (RUNS_DENIED) is cleared once the waiting runs differ from those it was set for, as under the box identity, where
 * no event says the permission changed.
 */
export async function recordRuns(db: Db, rows: readonly RunsInput[], at = new Date().toISOString(), o: { recheckDenied?: boolean } = {}): Promise<void> {
  await saveRuns(db, [...rows], at, o);
}

/** A merge was refused because of `action_required` runs the sync does not list: the step reads that head's runs. */
export async function markReread(db: Db, repo: string, number: number, head: string, at = new Date().toISOString()): Promise<void> {
  await markRereads(db, [{ repo, number, head }], at);
}

/** `overall` as CI reads for the PR's head (ciAt), and "pending" while runs wait for approval there, since the check rollup does not list them. */
export async function overallAt(db: Db, repo: string, number: number, head: string, overall: string): Promise<string> {
  return (await overallsAt(db, [{ repo, number, head, overall }])).get(`${repo}#${number}`)!;
}

/** overallAt for many PRs, by `repo#number`, in one wave whatever their number. */
export async function overallsAt(db: Db, prs: readonly { repo: string; number: number; head: string; overall: string }[]): Promise<Map<string, string>> {
  if (!prs.length) return new Map();
  const failed = prs.filter((p) => p.overall === "failure" || p.overall === "pending");
  const repos = [...new Set(failed.map((p) => p.repo))];
  const [checks, optional, runs] = await db.together(() => Promise.all([
    failed.length ? loadChecks(db, failed.map((p) => ({ repo: p.repo, number: p.number }))) : null,
    Promise.all(repos.map(async (repo) => [repo, await optionalChecks(db, repo)] as const)),
    loadRunApprovals(db, prs.map((p) => ({ repo: p.repo, number: p.number }))),
  ]));
  const optionalOf = new Map(optional);
  return new Map(prs.map((p) => {
    const key = `${p.repo}#${p.number}`;
    const r = runs.get(headOf(p.repo, p.number, p.head));
    if (r && (r.reread || r.runs.length)) return [key, "pending"];
    const row = checks?.get(key);
    return [key, ciAt({ head_oid: p.head, overall: p.overall, checks: row?.head_oid === p.head ? row.checks : null }, p.head, { optional: optionalOf.get(p.repo) ?? [], approvedRuns: r?.approved.length ?? 0 })];
  }));
}

export type Candidate = { number: number; head: string; runs: WaitingRun[]; reread: boolean; failed: Record<string, number>; crossRepo: boolean };

/**
 * The candidates the step has work on (approvable runs of a fork PR, or a head to read): the PRs whose Plan holds an `approve-ci` action: reviewed PRs of the repo with runs waiting at the reviewed head, and open integration
 * batch PRs with runs waiting at the batch tip (their code is the members' code, and every member is reviewed at the head it was batched at).
 * The runs are read from the recorded row at the action's head.
 */
export async function needsWork(db: Db, repo: string, by: By = CLI_BY, log: (line: string) => void = () => {}): Promise<Candidate[]> {
  const { may: due, held } = runnable(await planned(db, "approve-ci", { repo, refused: true }), by);
  if (held) log(`${repo}: ${held}`);
  const rows = await loadRunApprovals(db, due.map((p) => ({ repo, number: p.facts.number })));
  const out: Candidate[] = [];
  for (const { facts, action } of due) {
    const a = rows.get(headOf(repo, facts.number, action.head!));
    if (!a) continue;
    out.push({ number: facts.number, head: action.head!, runs: a.runs, reread: a.reread, failed: a.failed, crossRepo: a.crossRepo });
  }
  return out.sort((a, b) => a.number - b.number);
}

/** The PRs the step has work on, from a pass's Plans. */
export async function ciApproveDue(db: Db, plans: PlanSet, run: string | null): Promise<Planned[]> {
  const due = await planned(db, "approve-ci", { run, plans });
  const rows = await loadRunApprovals(db, due.map((p) => ({ repo: p.facts.repo, number: p.facts.number })));
  return due.filter((p) => rows.has(headOf(p.facts.repo, p.facts.number, p.action.head!)));
}

/** Runs of a candidate the step may still try: pull_request runs with fewer than MAX_FAILURES failed attempts. */
export const approvable = (c: Candidate): WaitingRun[] => c.runs.filter((r) => r.event === "pull_request" && (c.failed[r.id] ?? 0) < MAX_FAILURES);

type RunsReply = { workflow_runs?: { id: number; name?: string | null; event?: string; head_sha?: string; head_repository?: { full_name?: string } | null; repository?: { full_name?: string } | null }[] };

/** Reads the runs waiting for approval at a head (one request); only runs of a fork's PR count. */
async function readRuns(gh: Gh, repo: string, head: string): Promise<WaitingRun[]> {
  const r = JSON.parse(await gh(["api", `repos/${slugOf(repo)}/actions/runs?head_sha=${head}&status=action_required&per_page=100`])) as RunsReply;
  return (r.workflow_runs ?? []).filter((w) => w.head_sha === head && w.head_repository?.full_name !== w.repository?.full_name)
    .map((w) => ({ id: w.id, name: w.name ?? "", event: w.event ?? "" }));
}

export type ApproveDeps = {
  /** Reads from GitHub (`gh api` arguments). */
  gh: Gh;
  /** Runs the approving write. */
  exec: Exec;
  /** Most PRs to approve runs for. */
  limit: number;
  /** Only this PR (a per-item job). */
  number?: number;
  log?: (line: string) => void;
  /** Who asked; a command-line run is an operator's. */
  by?: By;
};
/**
 * `failed`: PRs with runs GitHub refused or did not answer for, which a later job tries again. `paced`: the GitHub write budget ran out
 * (or GitHub answered with its secondary rate limit), and when it frees ("GitHub write budget: retry at hh:mm UTC"); the PRs not reached
 * are left for a later job.
 */
export type ApproveResult = { approved: string[]; skipped: string[]; failed: string[]; paced: string | null };

/** Approves the waiting runs of every candidate whose PR is still open, not a draft, a fork's, and at the reviewed head. */
export async function approveRuns(db: Db, repo: string, d: ApproveDeps): Promise<ApproveResult> {
  const log = d.log ?? (() => {});
  const w: Writer = { db, login: ACTOR };
  const out: ApproveResult = { approved: [], skipped: [], failed: [], paced: null };
  let pacedUntil = 0;
  const pace = (at: number): void => { pacedUntil = at; out.paced = budgetLine(at); };
  const save = async (c: Candidate, runs: WaitingRun[], approved: number[], failed: Record<string, number>): Promise<void> =>
    await saveRunResults(db, [{ key: headOf(repo, c.number, c.head), runs, approved, failed, approvedNow: approved.length > 0 }]);
  for (const c of (await needsWork(db, repo, d.by, log)).filter((x) => d.number === undefined || x.number === d.number)) {
    if (out.approved.length + out.failed.length >= d.limit) break;
    const ref = `${repo}#${c.number}`;
    // The budget is the identity's on the repo's owner: once it ran out, the PRs after this one wait for it as well.
    if (out.paced !== null) { await jobItem(db, repo, c.number, out.paced, log); skipItem(pacedKey(ref, pacedUntil), log, out.paced, ref); continue; }
    const release = await leaseItem(db, `approve-ci:${ref}`, log);
    if (!release) continue;
    try {
      let runs = c.runs;
      let pr: { state?: string; draft?: boolean; head?: { sha?: string; repo?: { full_name?: string } | null }; base?: { repo?: { full_name?: string } | null } };
      try {
        if (c.reread) runs = await readRuns(d.gh, repo, c.head);
        pr = JSON.parse(await d.gh(["api", `repos/${slugOf(repo)}/pulls/${c.number}`]));
      } catch (e) {
        await jobItem(db, repo, c.number, `CI runs not read: ${(e as Error).message}`, log);
        out.failed.push(ref);
        continue;
      }
      const sameRepo = !pr.head?.repo || pr.head.repo.full_name === pr.base?.repo?.full_name;
      if (pr.state !== "open" || pr.draft !== false || pr.head?.sha !== c.head || sameRepo) {
        await jobItem(db, repo, c.number, "CI runs skipped: closed, a draft, at another head or not from a fork", log);
        if (c.reread) await save(c, c.runs, [], c.failed);
        out.skipped.push(ref);
        continue;
      }
      const todo = runs.filter((r) => r.event === "pull_request" && (c.failed[r.id] ?? 0) < MAX_FAILURES);
      const failed: Record<string, number> = { ...c.failed };
      // `done`: approved now; `gone`: waiting for no approval any more. Both leave the waiting list, and neither is a failure.
      const done: number[] = [], gone: number[] = [];
      let stopped: string | null = null, denied = false, refusal: string | null = null, bad = 0;
      for (const run of todo) {
        const g = await guard(db, { repo, number: c.number }, { kind: "approve-ci", head: c.head }, d.by ?? CLI_BY);
        if ("refused" in g) { stopped = g.refused; break; }
        let r;
        try {
          r = await ghApproveRun(w, d.exec, g, run.id, { head: c.head, workflow: run.name });
        } catch (e) {
          if (!(e instanceof WritePacedError)) throw e;
          pace(pacedAt(e));
          break;
        }
        const answer = `${r.stderr} ${r.stdout}`;
        if (r.code === 0) done.push(run.id);
        else if (NOT_WAITING.test(answer)) gone.push(run.id);
        // GitHub's secondary rate limit says nothing about the run: the write module pauses the key, and the run is tried after it, uncounted.
        else if (SECONDARY_LIMIT.test(answer)) { pace(Date.now() + SECONDARY_PAUSE_MS); break; }
        // One refusal is enough: every run of the PR gets the same answer until the permission is granted, which clears the mark (RUNS_DENIED).
        else if (NO_PERMISSION.test(answer)) { denied = true; failed[RUNS_DENIED] = runsSig(runs.filter((x) => !done.includes(x.id) && !gone.includes(x.id))); break; }
        else if (REPEATABLE.test(answer)) { bad++; failed[run.id] = (failed[run.id] ?? 0) + 1; refusal ??= (r.stderr || r.stdout).trim().replace(/^gh: /, "").slice(0, 120); }
        else { bad++; log(`${ref}: run ${run.id}: ${(r.stderr || r.stdout).trim().slice(0, 120)}; will retry`); }
      }
      const settled = [...done, ...gone];
      await save(c, runs.filter((r) => !settled.includes(r.id)), done, failed);
      if (stopped !== null) { await jobItem(db, repo, c.number, `CI runs not approved: ${stopped}`, log); out.skipped.push(ref); continue; }
      if (denied) { await jobItem(db, repo, c.number, `CI runs not approved: GitHub refuses the approval without ${RUNS_PERMISSION}; they are tried again once it is granted`, log); out.skipped.push(ref); continue; }
      if (out.paced !== null) {
        await jobItem(db, repo, c.number, settled.length ? `approved ${done.length} of ${todo.length} CI runs; ${out.paced}` : out.paced, log);
        // Refusals before the budget ran out are counted in `failed`; the job that takes the rest reads them.
        skipItem(pacedKey(ref, pacedUntil), log, out.paced, ref);
        continue;
      }
      (bad ? out.failed : out.approved).push(ref);
      const ok = gone.length ? `approved ${done.length} CI run${done.length === 1 ? "" : "s"}, ${gone.length} waited for no approval any more` : `approved ${done.length} CI run${done.length === 1 ? "" : "s"}`;
      await jobItem(db, repo, c.number, bad ? `${bad} of ${todo.length} CI runs not approved${refusal ? `: ${refusal}` : ""}` : ok, log);
    } finally { await release(); }
  }
  return out;
}
