// Heads at which a take or take-fix review was unsure (M13 review).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { headRef, noKeys } from "./rows.ts";
import type { HeadRef } from "./types.ts";

/**
 * The statement of `loadUnsureHeads`: the current and overwritten reviews of `keys` that were a take or take-fix with sure = 0. A history
 * row whose unsure was lifted (`lifted_at`: an unsure review of the old rules that was reviewed again) does not count. Nor does a history
 * row of the old rules (doubts null: written before reviews gave decision and doubts, whenever that was) at a head that has a review of the
 * new rules: only a named decision makes that one unsure, and it decides.
 */
export function unsureHeadsQuery(db: Db, keys: KeySource) {
  const q = queryDb(db);
  const of = (table: "main.opus_review_history" | "main.opus_reviews") => q.k.selectFrom(`${table} as u` as "main.opus_review_history as u")
    .innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "u.repo").onRef("kk.number", "=", "u.number"))
    .select(["u.repo", "u.number", "u.head_oid"]).where("u.verdict", "in", ["take", "take-fix"]).where("u.sure", "=", 0);
  return of("main.opus_review_history").where("u.lifted_at", "is", null).where((eb) => {
    const newRules = (table: "main.opus_review_history" | "main.opus_reviews") => eb.exists(eb.selectFrom(`${table} as n` as "main.opus_review_history as n").select(eb.lit(1).as("one"))
      .whereRef("n.repo", "=", "u.repo").whereRef("n.number", "=", "u.number").whereRef("n.head_oid", "=", "u.head_oid").where("n.doubts", "is not", null));
    return eb.or([eb("u.doubts", "is not", null), eb.not(eb.or([newRules("main.opus_reviews"), newRules("main.opus_review_history")]))]);
  }).unionAll(of("main.opus_reviews"));
}

/** Every head of `keys` at which a stored Opus review (current or overwritten) was an unsure take or take-fix. 1 statement. */
export async function loadUnsureHeads(db: Db, keys: KeySource): Promise<Set<HeadRef>> {
  const out = new Set<HeadRef>();
  if (noKeys(keys)) return out;
  for (const r of await queryDb(db).all(unsureHeadsQuery(db, keys), { label: "review.loadUnsureHeads" })) out.add(headRef(r.repo, r.number, r.head_oid));
  return out;
}
