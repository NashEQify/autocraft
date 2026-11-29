// Direct merges: the PRs that may merge are merged one at a time straight into the default branch, the merge step's default path. A PR goes
// to an integration batch only when its plan sends it there (src/core/decide.ts: it is behind a default branch that requires up-to-date
// branches, and the updates of its branch could not keep up), and a PR that is already in an active batch stays there. Only the way a PR
// that may merge already does changes here: the merge rule, its approval, Verify and the final review still decide whether.
import { CLI_BY, type By } from "../core/gates.ts";
import { runMerge, type MergeDeps, type MergeSummary } from "./index.ts";
import { planned } from "../core/select.ts";
import { batchHoldsLine } from "../core/decide.ts";
import { loadPrFacts } from "../core/facts.ts";
import { loadBatchRun } from "../data/merge/index.ts";
import type { Db } from "../db/index.ts";

/** The PRs of the repo that merge directly: their merge is planned on the direct path, and no active batch of the repo holds them. */
export async function directPicks(db: Db, repo: string, by: By = CLI_BY): Promise<Set<number>> {
  const ready = await planned(db, "merge", { repo, by });
  const batched = new Set((await loadBatchRun(db, repo)).active.flatMap((b) => b.members.map((m) => m.number)));
  return new Set(ready.filter((p) => p.action.params?.path !== "batch" && !batched.has(p.facts.number)).map((p) => p.facts.number));
}

/** Whether the repo's batch in flight holds its direct merges: the planner's rule (batchHoldsLine) over the facts of the batch members. */
async function batchHolds(db: Db, repo: string): Promise<boolean> {
  const members = [...new Set((await loadBatchRun(db, repo)).active.flatMap((b) => b.members.map((m) => `${repo}#${m.number}`)))];
  return members.length > 0 && batchHoldsLine(await loadPrFacts(db, { refs: members }));
}

/**
 * Merges the repo's direct PRs in work order, or returns null when it has none. Each merge is preceded by a fresh read of the PR: one that
 * is no longer mergeable at the same head with green checks is refused and the others go on; one found behind a default branch that
 * requires up-to-date branches is refused as behind, which plans the update of its branch.
 */
export async function runSingles(
  db: Db, params: { repo: string; limit?: number; onMerged?: (n: number) => void; by?: By },
  log: (line: string) => void = console.log, deps?: MergeDeps,
): Promise<MergeSummary | null> {
  const picks = await directPicks(db, params.repo, params.by);
  if (!picks.size) return null;
  if (await batchHolds(db, params.repo)) { log(`merge ${params.repo}: ${picks.size} PRs ready; they wait for the batch in flight, as the default branch requires up-to-date branches`); return null; }
  log(`merge ${params.repo}: ${picks.size} PRs ready; merging them directly, one at a time`);
  return runMerge(db, { repo: params.repo, limit: params.limit, dryRun: false, only: (e) => picks.has(e.number), onMerged: params.onMerged, by: params.by }, log, deps);
}
