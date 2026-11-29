// Only a security or data-loss post-merge defect pauses a repo's merges, and the pause lifts once the defect's fix merges; a regression
// pauses nothing and AutoCraft implements its follow-up; a defect stored without a class is classed first; a person's hold stays.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTrips, tripStage } from "../src/data/control/index.ts";
import { listWorkflows } from "../src/data/workflow/index.ts";
import { liftPostmergeTrips } from "../src/postmerge/breaker.ts";
import { CLASS_TRIES, classTryWaitMs, type BlockingJudge } from "../src/postmerge/classify.ts";
import { FOLLOWUP_STARTS_PER_PASS, queueFollowupFixes, setFollowupImplement } from "../src/postmerge/fix-followups.ts";
import type { Finding } from "../src/postmerge/parse.ts";
import { saveReview } from "../src/postmerge/review.ts";
import type { BlockingClass } from "../src/premerge/types.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

const defect = (cls: BlockingClass | null | undefined): Finding => ({
  severity: "defect", title: "t", body: "b", file: "src/a.rs", line: 1, duplicate_of: null, ...(cls !== undefined ? { blocking: { class: cls, why: "w" } } : {}), missed_by: "review", missed_why: "w",
});
const paused = async (db: Db, repo: string): Promise<boolean> => (await loadTrips(db)).has(`merge:${repo}`);
/** A judge that classes every defect as `cls`, as Jev would when sure. */
const judging = (cls: BlockingClass | null): BlockingJudge => ({ jev: async () => cls, haiku: async () => undefined });
const lift = (db: Db, judge: BlockingJudge = judging(null), now = Date.now()) => liftPostmergeTrips(db, () => false, () => {}, { judge, now, settle: true });

/** PR #1 of `repo` merged on alice's approval, and its post-merge review with one defect of class `cls` (undefined: no class). */
async function reviewed(db: Db, repo: string, cls: BlockingClass | null | undefined, at: string): Promise<void> {
  const when = "2026-01-01T00:00:00Z";
  await db.run(db.k.insertInto("merges").values({ repo, number: 1, head_oid: "h", run_id: "m", at: when, path: "operator", method: "squash", outcome: "merged" }));
  await db.run(db.k.insertInto("item_workflows").values({ repo, number: 1, kind: "pr", entry: "review", state: "done", started_by: "alice", started_at: when, started_via: "github", approved_by: "alice", approved_at: when, updated_at: when }));
  await saveReview(db, { repo, number: 1 }, { sha: "s", runId: "r", model: "opus", findings: [defect(cls)], error: null, at });
}

/** The follow-up issue #50 filed for the review's defect, open or closed as completed. */
async function followUp(db: Db, repo: string, reviewAt: string, closed: boolean): Promise<void> {
  await db.run(db.k.insertInto("postmerge_followups").values({ repo, number: 1, review_at: reviewAt, finding: 0, title: "t", issue_number: 50, state: "filed", at: reviewAt }).onConflict((oc) => oc.doNothing()));
  await db.run(db.k.deleteFrom("items").where("repo", "=", repo).where("number", "=", 50));
  await db.run(db.k.insertInto("items").values({ repo, number: 50, kind: "issue", state: closed ? "CLOSED" : "OPEN", state_reason: closed ? "COMPLETED" : null, title: "t", body: "b", is_draft: 0, created_at: reviewAt, updated_at: reviewAt }));
}

test("a regression pauses nothing and its follow-up is implemented; security pauses until its fix merges; an unclassed defect is classed first; a held trip stays", async () => {
  const db = await connectDb(":memory:");
  await db.run(db.k.insertInto("settings").values({ key: "pipeline_enabled", value: "1" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })));
  const at = "2026-01-01T01:00:00Z";

  await reviewed(db, "reg", "regression", at);
  assert.equal(await paused(db, "reg"), false, "a regression does not pause the repo");
  await followUp(db, "reg", at, false);
  assert.deepEqual(await queueFollowupFixes(db), ["reg#50"]);
  const [wf] = await listWorkflows(db, { refs: [{ repo: "reg", number: 50 }] });
  assert.equal(wf?.entry, "implement");
  assert.equal(wf?.approvedBy, "alice", "the fix is approved work of who approved the merged PR");
  assert.deepEqual(await queueFollowupFixes(db), [], "a follow-up is started once");

  await reviewed(db, "sec", "security", at);
  assert.equal(await paused(db, "sec"), true);
  await followUp(db, "sec", at, false);
  await lift(db);
  assert.equal(await paused(db, "sec"), true, "the fix has not merged yet");
  assert.match((await loadTrips(db)).get("merge:sec")!.reason, /security defect in sec#1, until its fix merges/);
  await followUp(db, "sec", at, true);
  await lift(db);
  assert.equal(await paused(db, "sec"), false, "the follow-up closed as completed lifts the pause");

  // A review stored without a class pauses until it is classed; classed a regression, the pause lifts and its follow-up is implemented.
  await reviewed(db, "old", undefined, at);
  assert.equal(await paused(db, "old"), true);
  await followUp(db, "old", at, false);
  await lift(db, { jev: async () => undefined, haiku: async () => undefined });
  assert.equal(await paused(db, "old"), true, "no reading classed it");
  await lift(db, judging("regression"));
  assert.equal(await paused(db, "old"), true, "the next reading waits for its backoff");
  await lift(db, judging("regression"), Date.now() + classTryWaitMs(1));
  assert.equal(await paused(db, "old"), false);
  assert.deepEqual(await queueFollowupFixes(db), ["old#50"]);

  // A defect no reading classes is read CLASS_TRIES times with growing waits, then left to a person, and the trip says so.
  await reviewed(db, "lost", undefined, at);
  let reads = 0, now = Date.now();
  const none: BlockingJudge = { jev: async () => { reads++; return undefined; }, haiku: async () => undefined };
  for (let i = 0; i < CLASS_TRIES + 3; i++, now += 61 * 60_000) await lift(db, none, now);
  assert.equal(reads, CLASS_TRIES);
  assert.equal(await paused(db, "lost"), true);
  assert.match((await loadTrips(db)).get("merge:lost")!.reason, /could not be classed, until a person who has read it resumes the merges/);

  // A data-loss trip a person holds stays once the fix merged; a person's resume is what ends it.
  await reviewed(db, "loss", "data-loss", at);
  await tripStage(db, [{ key: "merge:loss", reason: "merges held by an operator until a person resumes them", evidence: ["held:an operator"], at }], { append: true });
  await followUp(db, "loss", at, true);
  await lift(db);
  assert.equal(await paused(db, "loss"), true, "a held trip lifts only by a person");
});

test("follow-up fixes start at most 3 a poll, and none while the setting is off", async () => {
  const db = await connectDb(":memory:");
  await db.run(db.k.insertInto("settings").values({ key: "pipeline_enabled", value: "1" }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })));
  const at = "2026-01-01T01:00:00Z";
  const repos = ["r1", "r2", "r3", "r4", "r5"];
  for (const repo of repos) { await reviewed(db, repo, "regression", at); await followUp(db, repo, at, false); }
  await setFollowupImplement(db, false, "op");
  assert.deepEqual(await queueFollowupFixes(db), [], "switched off");
  await setFollowupImplement(db, true, "op");
  assert.equal((await queueFollowupFixes(db)).length, FOLLOWUP_STARTS_PER_PASS);
  assert.equal((await queueFollowupFixes(db)).length, repos.length - FOLLOWUP_STARTS_PER_PASS, "the rest on the next poll");
});
