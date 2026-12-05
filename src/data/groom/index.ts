// The grooming of AutoCraft's own open issues (src/groom): the mirror rows it reads (open issues, merged pull requests) and its
// own tables, groom_refs (one row per issue and reference that landed on the default branch) and
// groom_sweeps (when a repo's timelines were last read).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";

export type GroomVerdictName = "done" | "partly" | "not-done";
export type GroomActed = "none" | "commented" | "closed";
export type GroomEvidence = { path: string; line: number; change: string };

/** One reference of an issue as stored. */
export type GroomRef = {
  repo: string; number: number; key: string; refAt: string | null; foundAt: string;
  checkedAt: string | null; verdict: GroomVerdictName | null; evidence: GroomEvidence[]; missing: string[]; model: string | null;
  failures: number; acted: GroomActed; commentUrl: string | null;
};

/** An open issue of the repo, as the grooming reads it. */
export type GroomIssue = { number: number; author: string | null; createdAt: string | null; title: string; body: string };
/** A pull request merged into the repo's default branch, with what it names. */
export type MergedPr = { number: number; mergedAt: string; title: string | null; closingIssues: string | null; textRefs: string | null; body: string | null };

const parse = <T,>(s: string | null, dflt: T): T => { try { return s === null ? dflt : JSON.parse(s) as T; } catch { return dflt; } };

/**
 * The repo's open issues, and the numbers among them the item core is working on or a person parked (an item_state row that is
 * not idle and not ended): the grooming leaves those to the core.
 */
export async function loadGroomIssues(db: Db, repo: string): Promise<{ issues: GroomIssue[]; held: Set<number> }> {
  const q = queryDb(db);
  const [rows, held] = await db.together(() => Promise.all([
    q.all(q.k.selectFrom("items").select(["number", "author", "created_at", "title", "body"]).where("repo", "=", repo).where("kind", "=", "issue").where("state", "=", "OPEN")),
    q.all(q.k.selectFrom("item_state").select("number").where("repo", "=", repo).where("kind", "=", "issue").where(kx.inList(db, "state", ["working", "waiting", "asking", "parked"]))),
  ]));
  return {
    issues: rows.map((r) => ({ number: Number(r.number), author: r.author, createdAt: r.created_at, title: r.title ?? "", body: r.body ?? "" })),
    held: new Set(held.map((r) => Number(r.number))),
  };
}

/** The repo's pull requests merged into `branch` at or after `since`; title and body only where `text_refs` is not stored. */
export async function loadMergedPrs(db: Db, repo: string, branch: string, since: string): Promise<MergedPr[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("items")
    .select((eb) => ["number", "merged_at", "title", "closing_issues", "text_refs", eb.case().when("text_refs", "is", null).then(eb.ref("body")).end().as("body")])
    .where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("base_ref", "=", branch).where("merged_at", ">=", since));
  return rows.flatMap((r) => (r.merged_at ? [{ number: Number(r.number), mergedAt: r.merged_at, title: r.title, closingIssues: r.closing_issues, textRefs: r.text_refs, body: r.body ?? null }] : []));
}

/** The latest merge time of a pull request into `branch`, or null. */
export async function loadLatestMerge(db: Db, repo: string, branch: string): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("items").select((eb) => eb.fn.max("merged_at").as("at"))
    .where("repo", "=", repo).where("kind", "=", "pr").where("state", "=", "MERGED").where("base_ref", "=", branch));
  return (r?.at as string | null | undefined) ?? null;
}

/**
 * Settles the due references of issues that are no longer open (closed by someone, or no longer in the mirror as open): they are
 * marked checked with no verdict, so a reopened issue is not judged again on the same references.
 */
export async function settleGoneRefs(db: Db, repo: string, numbers: readonly number[], at: string): Promise<void> {
  if (!numbers.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.chunks(numbers)) {
      await q.run(q.k.updateTable("main.groom_refs").set({ checked_at: at }).where("repo", "=", repo).where("checked_at", "is", null).where(kx.inList(db, "number", part, "bigint")));
    }
  });
}

/** The default branch the mirror knows for the repo, or null. */
export async function loadDefaultBranch(db: Db, repo: string): Promise<string | null> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("repos").select("default_branch").where("name", "=", repo)))?.default_branch ?? null;
}

type Raw = {
  repo: string; number: number | string; ref_key: string; ref_at: string | null; found_at: string; checked_at: string | null; verdict: string | null;
  evidence: string | null; missing: string | null; model: string | null; failures: number | string; acted: string; comment_url: string | null;
};
const refOf = (r: Raw): GroomRef => ({
  repo: r.repo, number: Number(r.number), key: r.ref_key, refAt: r.ref_at, foundAt: r.found_at, checkedAt: r.checked_at,
  verdict: r.verdict as GroomVerdictName | null, evidence: parse<GroomEvidence[]>(r.evidence, []), missing: parse<string[]>(r.missing, []), model: r.model,
  failures: Number(r.failures ?? 0), acted: (r.acted || "none") as GroomActed, commentUrl: r.comment_url,
});

/** The stored references of the repo's issues (of `numbers` when given), in key order per issue. */
export async function loadGroomRefs(db: Db, repo: string, numbers?: readonly number[]): Promise<GroomRef[]> {
  if (numbers && !numbers.length) return [];
  const q = queryDb(db);
  const base = q.k.selectFrom("groom_refs").selectAll().where("repo", "=", repo);
  const out: GroomRef[] = [];
  for (const part of numbers ? kx.chunks(numbers) : [null]) {
    const rows = await q.all(part ? base.where(kx.inList(db, "number", part, "bigint")) : base);
    out.push(...rows.map((r) => refOf(r as Raw)));
  }
  return out.sort((a, b) => a.number - b.number || a.key.localeCompare(b.key));
}

/** Stores new references (due for a check); a reference already stored for the issue is left as it is. */
export async function addGroomRefs(db: Db, rows: readonly { repo: string; number: number; key: string; refAt: string | null; foundAt: string }[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(rows)) {
      await q.run(q.k.insertInto("main.groom_refs").values(part.map((r) => ({ repo: r.repo, number: r.number, ref_key: r.key, ref_at: r.refAt, found_at: r.foundAt })))
        .onConflict((oc) => oc.columns(["repo", "number", "ref_key"]).doNothing()));
    }
  });
}

/** Records a check's verdict on the issue's references `keys`. */
export async function saveGroomCheck(db: Db, repo: string, number: number, keys: readonly string[], c: { verdict: GroomVerdictName; evidence: GroomEvidence[]; missing: string[]; model: string | null; at: string }): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs")
    .set({ checked_at: c.at, verdict: c.verdict, evidence: JSON.stringify(c.evidence), missing: JSON.stringify(c.missing), model: c.model, failures: 0 })
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Counts a check of the issue's references `keys` that got no valid answer. */
export async function addGroomFailure(db: Db, repo: string, number: number, keys: readonly string[]): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs").set((eb) => ({ failures: eb("failures", "+", 1) }))
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Records what was written on GitHub for the issue's references `keys`. */
export async function saveGroomActed(db: Db, repo: string, number: number, keys: readonly string[], acted: GroomActed, commentUrl?: string | null): Promise<void> {
  if (!keys.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("main.groom_refs").set({ acted, ...(commentUrl !== undefined && { comment_url: commentUrl }) })
    .where("repo", "=", repo).where("number", "=", number).where(kx.inList(db, "ref_key", keys))));
}

/** Per repo: when its timelines were last read (null: never) and the latest merge into its default branch its last run saw. */
export type GroomMark = { sweptAt: string | null; mergedSeen: string | null };

/** The marks of every repo that has them, by repo. */
export async function loadGroomMarks(db: Db): Promise<Map<string, GroomMark>> {
  const q = queryDb(db);
  return new Map((await q.all(q.k.selectFrom("groom_marks").select(["repo", "swept_at", "merged_seen"]))).map((r) => [r.repo, { sweptAt: r.swept_at, mergedSeen: r.merged_seen }]));
}

/** Moves the repo's marks: a field left out keeps its value. */
export async function saveGroomMark(db: Db, repo: string, m: Partial<GroomMark>): Promise<void> {
  const q = queryDb(db);
  const set = { ...(m.sweptAt !== undefined && { swept_at: m.sweptAt }), ...(m.mergedSeen !== undefined && { merged_seen: m.mergedSeen }) };
  if (!Object.keys(set).length) return;
  await db.write(() => q.run(q.k.insertInto("main.groom_marks").values({ repo, ...set }).onConflict((oc) => oc.column("repo").doUpdateSet(set))));
}

/**
 * Repos among `repos` with a pull request merged into their default branch after their mark's `merged_seen` (any, without a
 * mark): the merges a grooming run has not seen yet.
 */
export async function loadReposWithNewMerges(db: Db, repos: readonly string[], marks: ReadonlyMap<string, GroomMark>): Promise<Set<string>> {
  const q = queryDb(db);
  const out = new Set<string>();
  for (const repo of repos) {
    const seen = marks.get(repo)?.mergedSeen ?? "";
    const r = await q.get(q.k.selectFrom("items as i").innerJoin("repos as r", "r.name", "i.repo").select("i.number")
      .where("i.repo", "=", repo).where("i.kind", "=", "pr").where("i.state", "=", "MERGED").whereRef("i.base_ref", "=", "r.default_branch").where("i.merged_at", ">", seen).limit(1));
    if (r) out.add(repo);
  }
  return out;
}

/** Repos with a stored reference not checked yet whose failures are below `maxFailures`. */
export async function loadReposWithDueRefs(db: Db, maxFailures: number): Promise<Set<string>> {
  const q = queryDb(db);
  return new Set((await q.all(q.k.selectFrom("groom_refs").select("repo").distinct().where("checked_at", "is", null).where("failures", "<", maxFailures))).map((r) => r.repo));
}
