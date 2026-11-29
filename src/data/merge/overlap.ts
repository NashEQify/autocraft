// Tries at combining a PR with the overlapping PRs before it in an integration batch (`overlap_tries`, src/merge/overlap.ts).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { resolveKeys, type KeySource } from "../keys.ts";
import { headOf } from "./read.ts";

/**
 * Records one try at a PR head: a failure adds `count` (2 for a refusal that holds at every try), a success clears the failures and keeps
 * how many of the PR's own lines it `changed` and the resolved `tree` it made on `ontoTree`. One statement.
 */
export async function recordOverlapTry(db: Db, t: { repo: string; number: number; head: string; failed: boolean; count?: number; changed?: number; ontoTree?: string; tree?: string; reason: string | null; at: string }): Promise<void> {
  const q = queryDb(db);
  const add = t.failed ? (t.count ?? 1) : 0;
  await db.write(async () => {
    await q.run(q.k.insertInto("overlap_tries").values({ repo: t.repo, number: t.number, head: t.head, failures: add, reason: t.reason, changed: t.changed ?? 0, onto_tree: t.ontoTree ?? null, tree: t.tree ?? null, at: t.at })
      .onConflict((oc) => oc.columns(["repo", "number", "head"]).doUpdateSet((eb) => ({
        failures: t.failed ? eb("overlap_tries.failures", "+", add) : eb.val(0), reason: eb.ref("excluded.reason"), at: eb.ref("excluded.at"),
        ...(t.failed ? {} : { changed: eb.ref("excluded.changed"), onto_tree: eb.ref("excluded.onto_tree"), tree: eb.ref("excluded.tree") }),
      }))));
  });
}

/** The resolved tree of the last combination that worked at a PR head, with the tree it was made on and the own lines it changed; null without one. */
export async function loadResolution(db: Db, repo: string, number: number, head: string): Promise<{ ontoTree: string; tree: string; changed: number } | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("overlap_tries").select(["onto_tree", "tree", "changed"]).where("repo", "=", repo).where("number", "=", number).where("head", "=", head));
  return r?.onto_tree && r.tree ? { ontoTree: r.onto_tree, tree: r.tree, changed: Number(r.changed) } : null;
}

/**
 * Marks the heads of PRs taken before a combined one whose own lines the combination changed: their merge is reviewed after it lands too.
 * Their failures and resolutions stay as they are. One statement per head.
 */
export async function markCombinedBefore(db: Db, repo: string, heads: { number: number; head: string; changed: number }[], at: string): Promise<void> {
  if (!heads.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const h of heads) {
      await q.run(q.k.insertInto("overlap_tries").values({ repo, number: h.number, head: h.head, failures: 0, reason: null, changed: h.changed, at })
        .onConflict((oc) => oc.columns(["repo", "number", "head"]).doUpdateSet((eb) => ({ changed: kx.greatest(db, [eb.ref("overlap_tries.changed"), eb.ref("excluded.changed")]) as any }))));
    }
  });
}

/** The heads of `keys` whose combination in a batch changed lines of their own diff ("repo#number@head"). One statement. */
export async function loadCombinedHeads(db: Db, keys: KeySource): Promise<Set<string>> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("overlap_tries as o").innerJoin(resolveKeys(db, keys, "kk"), (j) => j.onRef("kk.repo", "=", "o.repo").onRef("kk.number", "=", "o.number"))
    .where("o.changed", ">", 0).select(["o.repo", "o.number", "o.head"]));
  return new Set(rows.map((r) => headOf(r.repo, r.number, r.head)));
}
