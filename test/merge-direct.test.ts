// Direct merges are the merge step's default path: ready PRs merge one at a time into the default branch, beside an open batch too. Where
// the default branch requires up-to-date branches, a PR that is behind has its branch updated from it first; a PR whose updates the default
// branch keeps outrunning goes to an integration batch.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { decidePr, decidePrs } from "../src/core/decide.ts";
import { BASE_UPDATES_BEFORE_BATCH, BEHIND_REBUILDS, BEHIND_REBUILT, BEHIND_REFUSAL, STALE_CI_REFUSAL } from "../src/core/rules.ts";
import { openBatch, updateBatches } from "../src/data/merge/index.ts";
import { runFixup } from "../src/fixup/index.ts";
import { runCarry } from "../src/review/carry-step.ts";
import { runSingles } from "../src/merge/single.ts";
import type { MergeDeps } from "../src/merge/index.ts";
import type { LaneDeps } from "../src/github/user-lane.ts";
import type { Querier } from "../src/mirror.ts";
import { gitWorld, premergeDeps, sh } from "./journeys-world.ts";
import { runPremerge } from "../src/premerge/review.ts";
import { refreshChecks } from "../src/review/checks.ts";
import { HEAD, prFacts } from "./world.ts";
import { T1, untilQuiet, world, type World } from "./world-db.ts";
import { advancePreapprovals } from "../src/preapproval/index.ts";
import { advanceWorkflows } from "../src/workflow/advance.ts";

let current: World | undefined;
afterEach(() => current?.close());
const quiet = () => {};

/** Small bug fixes a maintainer approved for merge, each ready at its head and handed over to the merge queue. */
async function ready(...ns: { n: number; head?: string; unverified?: boolean }[]): Promise<World> {
  const w = current = await (await (await world()).repo()).acting("mira");
  for (const { n, head, unverified } of ns) {
    await (await (await w.pr(n, head ? { head } : {})).review(n)).premerge(n, "clean");
    if (!unverified) await w.verified(n);
    await w.db.run(w.db.k.updateTable("items").set({ base_ref: "main" }).where("number", "=", n));
    await w.workflow(n, { by: "mira" });
  }
  await untilQuiet(w.db, [() => advanceWorkflows(w.db), () => advancePreapprovals(w.db)], 6);
  return w;
}

/** The merge step's deps where GitHub reports the PRs in `behind` as BEHIND, on a default branch that requires up-to-date branches or not. */
function mergeDeps(w: World, behind: Set<number>, strict: boolean): MergeDeps {
  const base = w.gh.mergeDeps();
  const querier: Querier = {
    ...base.querier,
    query: async (q: string, v: object) => {
      const r = await base.querier.query(q, v) as { repository?: { pullRequest?: Record<string, unknown> } };
      const n = (v as { n?: number }).n;
      if (n !== undefined && behind.has(n) && r.repository?.pullRequest) r.repository.pullRequest.mergeStateStatus = "BEHIND";
      return r;
    },
  };
  const lane: LaneDeps = { vault: { userToken: async () => ({ ok: true, access: "token" }) }, permission: async () => "write" };
  return { ...base, querier, lane, now: () => new Date(), upToDate: async () => strict };
}

const actionsOf = async (w: World, n: number) => (await w.prPlan(n)).actions.map((a) => `${a.kind}${a.params?.bucket ? `:${a.params.bucket}` : ""}${a.params?.update ? ":update" : ""}${a.params?.path ? `:${a.params.path}` : ""}`);

test("ready PRs merge directly one after the other while a batch of the repo is open; its car stays in the batch", async () => {
  const w = await ready({ n: 1 }, { n: 2 }, { n: 3 });
  await openBatch(w.db, { repo: "app", baseSha: "a".repeat(40), commitSha: "b".repeat(40), parentId: null, taskId: null, members: [{ number: 3, head_oid: "sha3" }], at: T1, build: null, runId: "t", prs: [3] });
  const s = await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(w, new Set(), false));
  assert.deepEqual(s?.merged, ["app#1", "app#2"]);
  assert.deepEqual(w.gh.writesOf("merge").map((x) => x.number), [1, 2]);
});

test("while the repo's batch holds a PR GitHub reports behind, direct merges wait for it, until the default branch has outrun the batch", async () => {
  const w = await ready({ n: 1 }, { n: 3 });
  const head3 = (await w.prPlan(3)).head!;
  const { id } = await openBatch(w.db, { repo: "app", baseSha: "a".repeat(40), commitSha: "b".repeat(40), parentId: null, taskId: null, members: [{ number: 3, head_oid: head3 }], at: T1, build: null, runId: "t", prs: [3] });
  w.gh.live(3, { mergeState: "BEHIND" });
  await refreshChecks(w.db, w.gh.querier, "app", [3]);
  assert.match((await w.prPlan(1)).wait ?? "", /batch in flight/, "the planner holds it");
  assert.equal(await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(w, new Set(), true)), null, "so does the merge step");
  assert.deepEqual(w.gh.writesOf("merge"), []);
  await updateBatches(w.db, [{ id, at: T1, set: { summary: `${BEHIND_REBUILT} main, rebuilt ${BEHIND_REBUILDS} times in a row as main moved before its CI ended; rebuilt again after 12:30 UTC` } }]);
  const s = await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(w, new Set(), true));
  assert.deepEqual(s?.merged, ["app#1"]);
});

test("a PR behind a branch that must be up to date is updated from the base before Verify, carries its reviews, is verified once and merges", async () => {
  const git = gitWorld(1);
  // The default branch gained a commit the PR's branch lacks, in a file the PR does not touch.
  const work = join(git.fork, "..", "work");
  sh(work, "checkout", "-q", "-b", "main");
  writeFileSync(join(work, "README.md"), "app\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base change");
  sh(work, "push", "-q", git.fork, "main");
  sh(work, "checkout", "-q", "fix-1");

  // The checks read finds the approved PR behind: its branch is updated first, and nothing verifies or merges the old head.
  const w = await ready({ n: 1, head: git.head, unverified: true });
  w.gh.live(1, { mergeState: "BEHIND" });
  await refreshChecks(w.db, w.gh.querier, "app", [1]);
  assert.deepEqual(await actionsOf(w, 1), ["conflict:merge:update"]);
  assert.match((await w.prPlan(1)).wait ?? "", /update of its branch/);

  const f = await runFixup(w.db, { repo: "app", dryRun: false, by: "pipeline" }, quiet, git.deps(w));
  assert.deepEqual(f.pushed, ["app#1"]);
  const updated = git.branchHead();
  assert.equal(sh(git.fork, "rev-parse", `${updated}^1`), git.head, "a merge commit on the PR's head");
  // An update of a branch that was only behind posts nothing.
  assert.deepEqual(w.gh.writesOf("comment"), []);

  // CI is green on the updated head. The review and the pre-merge review carry over our merge of the base with no model call.
  await w.synced(1, updated);
  assert.ok(!(await actionsOf(w, 1)).includes("review"));
  await runCarry(w.db, "app", quiet, "pipeline");
  const pm = await runPremerge(w.db, { repo: "app", dryRun: false, by: "pipeline" }, quiet, premergeDeps);
  assert.deepEqual([pm.carried, pm.reviewed], [1, 0]);
  await untilQuiet(w.db, [() => advanceWorkflows(w.db), () => advancePreapprovals(w.db)], 6);
  assert.ok((await actionsOf(w, 1)).includes("verify:plan"));
  await w.verified(1);
  await untilQuiet(w.db, [() => advanceWorkflows(w.db), () => advancePreapprovals(w.db)], 6);
  const s = await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(w, new Set(), true));
  assert.deepEqual(s?.merged, ["app#1"]);
  assert.deepEqual((await w.rows("SELECT head_sha FROM verifications")).map((r) => r.head_sha), [updated], "verified once, on the head that merged");
});

test("the merge step refuses a PR it finds behind where branches must be up to date, which plans the update; elsewhere it merges as is", async () => {
  const w = await ready({ n: 1 }, { n: 2 });
  const strict = await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(w, new Set([1]), true));
  assert.deepEqual(strict?.refused.map((r) => [r.ref, r.reason]), [["app#1", BEHIND_REFUSAL]]);
  assert.deepEqual(await actionsOf(w, 1), ["conflict:merge:update"]);
  assert.deepEqual(w.gh.writesOf("merge").map((x) => x.number), [2]);
  w.close();
  const loose = await ready({ n: 3 });
  const direct = await runSingles(loose.db, { repo: "app", by: "pipeline" }, quiet, mergeDeps(loose, new Set([3]), false));
  assert.deepEqual(direct?.merged, ["app#3"]);
});

test("a PR whose CI ran on a default branch that changed what it touches is updated first; the others merge on their CI, and stale updates do not line up", async () => {
  const w = await ready({ n: 1 }, { n: 2 }, { n: 3 });
  const stale = new Set([1, 3]);
  const deps: MergeDeps = { ...mergeDeps(w, new Set(), false), freshness: async (_r, n) => (stale.has(n) ? { fresh: false, why: "the default branch changed crates/pdf" } : { fresh: true }) };
  const s = await runSingles(w.db, { repo: "app", by: "pipeline" }, quiet, deps);
  assert.deepEqual(s?.merged, ["app#2"]);
  assert.deepEqual(s?.refused.map((r) => r.ref), ["app#1", "app#3"]);
  assert.ok(s?.refused.every((r) => r.reason.startsWith(STALE_CI_REFUSAL)));
  for (const n of [1, 3]) {
    assert.deepEqual(await actionsOf(w, n), ["conflict:merge:update"]);
    assert.match((await w.prPlan(n)).wait ?? "", /changed what it touches since its CI ran/);
  }
});

test("a PR the default branch keeps outrunning goes to a batch; one that may only merge alone keeps being updated, or waits for a person", () => {
  const refused = { outcome: "refused", reason: BEHIND_REFUSAL, ci: "success", mergeable: "MERGEABLE" };
  const conflict = { bucket: "merge", base: "main", baseOk: true };
  const kinds = (f: Parameters<typeof decidePr>[0]) => decidePr(f).actions.map((a) => `${a.kind}${a.params?.update ? ":update" : ""}${a.params?.path ? `:${a.params.path}` : ""}`);
  const behind = (baseUpdates: number, more = {}) => prFacts({ handOver: true, behind: true, baseUpdates, lastMerge: refused, conflict, ...more });
  assert.ok(kinds(behind(BASE_UPDATES_BEFORE_BATCH - 1)).includes("conflict:update"));
  assert.ok(!kinds(behind(BASE_UPDATES_BEFORE_BATCH - 1)).some((k) => k.startsWith("merge")));
  assert.ok(kinds(behind(BASE_UPDATES_BEFORE_BATCH)).includes("merge:batch"));
  assert.ok(!kinds(behind(BASE_UPDATES_BEFORE_BATCH)).includes("conflict:update"));
  // A branch AutoCraft cannot push to goes to a batch at once.
  assert.ok(kinds(behind(0, { conflict: { ...conflict, bucket: "cannot-push" } })).includes("merge:batch"));
  assert.ok(kinds(prFacts({ handOver: true })).includes("merge:direct"));
  // One that may merge only on its own has no batch to go to: its branch keeps being updated, and one AutoCraft cannot push to waits for its
  // author instead of being refused as behind again and again.
  const alone = behind(BASE_UPDATES_BEFORE_BATCH, { mainFix: true });
  assert.ok(kinds(alone).includes("conflict:update"));
  // One only refused for stale CI (GitHub does not require up-to-date branches) stops being updated at the cap and merges on its green CI.
  const staleRefused = { ...refused, reason: STALE_CI_REFUSAL };
  const staleAlone = (baseUpdates: number) => prFacts({ handOver: true, staleCi: true, baseUpdates, lastMerge: staleRefused, conflict, mainFix: true });
  assert.ok(kinds(staleAlone(BASE_UPDATES_BEFORE_BATCH - 1)).includes("conflict:update"));
  assert.ok(!kinds(staleAlone(BASE_UPDATES_BEFORE_BATCH)).includes("conflict:update"));
  assert.ok(kinds(staleAlone(BASE_UPDATES_BEFORE_BATCH)).includes("merge:direct"));
  const fork = decidePr(behind(0, { mainFix: true, pushable: false, conflict: { ...conflict, bucket: "held" } }));
  assert.ok(!fork.actions.some((a) => a.kind === "merge" || a.kind === "conflict"));
  assert.equal(fork.waitKind, "contributor", "maintainers cannot push to it either");
  assert.match(fork.wait ?? "", /allow edits by maintainers/);
});

test("of the PRs behind the default branch only the first in merge order is updated; the next waits for it, and all wait for a batch in flight", () => {
  const conflict = { bucket: "merge", base: "main", baseOk: true };
  const behind = (number: number, score: number, more = {}) => prFacts({ number, score, handOver: true, behind: true, baseUpdates: 0, conflict, ...more });
  const updates = (p: ReturnType<typeof decidePr>) => p.actions.some((a) => a.kind === "conflict" && a.params?.update);
  const [low, high] = decidePrs([behind(1, 10), behind(2, 90)]);
  assert.ok(updates(high!) && !updates(low!), "the higher work score goes first");
  assert.match(low!.wait ?? "", /next after app#2/);
  // Only an updated PR whose CI on the new head is still to report holds the line: one waiting for anything else (here its verification)
  // holds nobody, and a PR whose own update job backs off after failures takes no place in it.
  const updated = (more = {}) => prFacts({ number: 5, score: 99, handOver: true, baseUpdates: 1, ...more });
  assert.match(decidePrs([updated({ ci: "pending" }), behind(6, 10)])[1]!.wait ?? "", /next after app#5/);
  assert.ok(updates(decidePrs([updated({ verification: { state: "running" } }), behind(6, 10)])[1]!));
  // CI that never reports at the updated head holds the line only up to the repo's bound: then the next PR is updated, and the first
  // waits on GitHub under its own name.
  assert.match(decidePrs([updated({ ci: "unknown" }), behind(6, 10)])[1]!.wait ?? "", /next after app#5/);
  const [silent, next] = decidePrs([updated({ ci: "unknown", ciUnreported: { head: HEAD, since: "2026-11-04T09:00:00.000Z" } }), behind(6, 10)]);
  assert.ok(updates(next!), "the line moves past the PR whose CI never reported");
  assert.match(silent!.wait ?? "", new RegExp(`CI has not reported on ${HEAD}`));
  const backoff = decidePrs([behind(1, 90), behind(2, 10)], { rereadPaceAt: 0, laneBackoff: new Set(["app#1"]) });
  assert.ok(backoff.every(updates), "the next PR is updated beside the one that backs off");
  // A fallback batch in flight (a member GitHub reported behind) holds the repo's updates and direct merges.
  const plans = decidePrs([behind(1, 10), prFacts({ number: 3, handOver: true }), behind(4, 10, { inActiveBatch: true })]);
  assert.ok(!updates(plans[0]!) && !plans[1]!.actions.some((a) => a.kind === "merge"));
  assert.match(plans[1]!.wait ?? "", /batch in flight/);
});

test("approved PRs that change the same files go to one batch together; one whose combining failed twice merges on its own after the PR it overlaps", () => {
  const ready = (number: number, files: string[], more = {}) => prFacts({ number, score: 50, handOver: true, files, ...more });
  const merge = (p: ReturnType<typeof decidePr>) => p.actions.find((a) => a.kind === "merge");
  // #1 and #3 share a generated file, #2 bridges #3 to #4; #5 changes nothing the others change.
  const plans = decidePrs([ready(1, ["docs/api.md", "src/a.rs"]), ready(2, ["src/b.rs", "src/c.rs"]), ready(3, ["docs/api.md", "src/b.rs"]), ready(4, ["src/c.rs"]), ready(5, ["src/e.rs"])]);
  const groups = plans.map((p) => merge(p)?.params?.overlap);
  assert.ok(plans.slice(0, 4).every((p) => merge(p)?.params?.path === "batch"));
  assert.equal(new Set(groups.slice(0, 4)).size, 1, "one connected set lands in one batch");
  assert.equal(merge(plans[4]!)?.params?.path, "direct");
  assert.equal(groups[4], undefined);

  // Combining #2 failed twice at its head: it leaves the set and waits for #1, the PR ahead of it that it overlaps.
  const failed = { overlapFailed: { failures: 2, reason: "the patch check rejected the combination" } };
  const [first, second] = decidePrs([ready(1, ["docs/api.md"]), ready(2, ["docs/api.md"], failed)]);
  assert.equal(merge(first!)?.params?.path, "direct", "a set of one is no set");
  assert.equal(merge(second!), undefined);
  assert.equal(second!.waitCode, "overlap");
  assert.match(second!.wait ?? "", /merge of app#1 first.*failed 2 times/);
  // A quiet fix or a PR whose files were not read is never grouped.
  const [quiet, unread] = decidePrs([ready(1, ["docs/api.md"], { quiet: true }), prFacts({ number: 2, score: 50, handOver: true })]);
  assert.equal(merge(quiet!)?.params?.path, "direct");
  assert.equal(merge(unread!)?.params?.path, "direct");
});
