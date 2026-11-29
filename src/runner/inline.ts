// Steps that call no model and write nothing to GitHub store their rows as the planner applies its pass, not in a job of their own: the
// review carried to our checked push, the pre-merge row carried to a head that owes no reading of its own (or clean where nothing since
// the full review owes one), and the verification carried to our merge of the base branch or covered by CI. Each would otherwise wait a
// planner hop for its job to be queued, started and ended. The lanes (src/runner/autopilot.ts) make the rows from the database in the
// pass and leave those PRs out of their jobs; the rows are plain data, so the pass can run on the planner's thread.
import { savePremerge, saveReviews, type PremergeSave, type SaveReviewInput } from "../data/review/index.ts";
import { saveVerifications, type SavedVerification } from "../data/merge/index.ts";
import { addStageEvents, type StageEventRow } from "../data/planner/index.ts";
import type { Db } from "../db/index.ts";

/** One lane's rows of a pass; `step`: the step whose job they stand in for, which a pause of the step holds back. */
export type InlineRows = {
  step: string; reviews: SaveReviewInput[]; premerge: PremergeSave[]; verifications: SavedVerification[]; stages: StageEventRow[];
};

export const inlineRows = (step: string): InlineRows => ({ step, reviews: [], premerge: [], verifications: [], stages: [] });

/** The PRs the rows are about, as `repo#number`. */
export const inlineRefs = (r: InlineRows): string[] =>
  [...new Set([...r.reviews, ...r.premerge, ...r.verifications.map((v) => ({ repo: v.repo, number: v.number }))].map((x) => `${x.repo}#${x.number}`))];

/** Leaves out the rows of the PRs `keep` refuses (a job of the step works them already). */
export function inlineOnly(r: InlineRows, keep: (repo: string, number: number) => boolean): InlineRows {
  const k = (x: { repo: string; number: number }) => keep(x.repo, x.number);
  return { step: r.step, reviews: r.reviews.filter(k), premerge: r.premerge.filter(k), verifications: r.verifications.filter(k), stages: r.stages.filter(k) };
}

/** Stores the rows: reviews before pre-merge rows before verifications, the order the steps run in. Returns how many PRs they were about. */
export async function writeInline(db: Db, all: readonly InlineRows[], log: (line: string) => void): Promise<number> {
  const reviews = all.flatMap((r) => r.reviews), premerge = all.flatMap((r) => r.premerge), verifications = all.flatMap((r) => r.verifications);
  if (!reviews.length && !premerge.length && !verifications.length) return 0;
  if (reviews.length) await saveReviews(db, reviews);
  if (premerge.length) await savePremerge(db, premerge);
  if (verifications.length) await saveVerifications(db, verifications);
  await addStageEvents(db, all.flatMap((r) => r.stages));
  const n = new Set(all.flatMap(inlineRefs)).size;
  for (const r of all) for (const ref of inlineRefs(r)) log(`autopilot: ${r.step}: stored for ${ref} with no job (no model call, no GitHub write)`);
  return n;
}
