// Opening a database from before only a named decision made a review unsure asks, once, a fresh review of the open PRs an old unsure
// review holds on an unanswered question, and lifts the old rows' unsure-sticks rule for them; a PR a person acted on keeps its review.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";
import { UNSURE_REREVIEW_DONE } from "../src/db/unsure-rereview.ts";
import { loadUnsureHeads } from "../src/data/review/unsure.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "unsure-rereview-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("an old unsure take held on an unanswered rule question is reviewed again once; one a person approved is not", { skip: sqliteOnly("SQLite data migration in src/db.ts backfill(); Postgres runs the same statements in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  const at = "2026-01-01T00:00:00Z";
  await db.run(db.k.deleteFrom("tracked_repos"));
  await db.run(db.k.insertInto("tracked_repos").values({ name: "app", added_by: "op", added_at: at, pipeline: 1 }));
  for (const n of [1, 2]) {
    await db.run(db.k.insertInto("items").values({ repo: "app", number: n, kind: "pr", state: "OPEN", title: `PR ${n}`, author: "dev", created_at: at, head_oid: `sha${n}` }));
    const review = { repo: "app", number: n, head_oid: `sha${n}`, at, model: "m", mode: "full", verdict: "take", sure: 0, reason: "r" };
    await db.run(db.k.insertInto("opus_reviews").values(review));
    await db.run(db.k.insertInto("opus_review_history").values(review));
    // PR 1 waits on the rule's question nobody answered; PR 2's question a person answered by approving the merge.
    await db.run(db.k.insertInto("item_workflows").values({ repo: "app", number: n, kind: "pr", entry: "review", weight: 5, state: "recommending", started_by: "automatic merge rule", started_at: at, started_via: "cli", plan: "[]", rec_head: `sha${n}`, updated_at: at, ...(n === 2 ? { approved_by: "mira" } : {}) } as never));
  }
  await db.run(db.k.insertInto("jobs").values({ step: "sync", params: "{}", requested_by: "pipeline", requested_at: at, state: "done" }));
  await db.run(db.k.deleteFrom("settings").where("key", "in", [UNSURE_REREVIEW_DONE, "schema_stamp"]));
  await db.close();

  const again = await connectDb(path);
  const marked = async () => (await again.all(again.k.selectFrom("review_state").select(["number", "stale_at"]).where("stale_at", "is not", null))).map((r) => r.number);
  assert.deepEqual(await marked(), [1], "only the PR nobody answered is reviewed again");
  const unsure = await loadUnsureHeads(again, [{ repo: "app", number: 1 }, { repo: "app", number: 2 }]);
  assert.deepEqual([...unsure].sort(), ["app#1@sha1", "app#2@sha2"], "until the fresh review, the current row still holds it");
  const history = await again.all(again.k.selectFrom("opus_review_history").select(["number", "sure", "lifted_at"]).orderBy("number"));
  assert.deepEqual(history.map((h) => [h.number, h.sure, h.lifted_at !== null]), [[1, 0, true], [2, 0, false]], "old rows keep sure = 0; PR 1's no longer stick");
  const audit = await again.all(again.k.selectFrom("audit").select("details").where("action", "=", "unsure-rereview"));
  assert.equal(JSON.parse(audit[0]!.details!).count, 1);
  // A fresh sure review at the same head lifts PR 1: its old history row does not stick.
  await again.run(again.k.updateTable("opus_reviews").set({ sure: 1, at: "2026-01-02T00:00:00Z" }).where("number", "=", 1));
  assert.deepEqual([...await loadUnsureHeads(again, [{ repo: "app", number: 1 }])], []);
  // PR 2's old row was not lifted; a review of the new rules at its head (doubts stored) still decides, as when a runner of the old release took the mark.
  await again.run(again.k.updateTable("opus_reviews").set({ sure: 1, doubts: "[]", at: "2026-01-02T00:00:00Z" }).where("number", "=", 2));
  assert.deepEqual([...await loadUnsureHeads(again, [{ repo: "app", number: 2 }])], []);
  await again.run(again.k.deleteFrom("settings").where("key", "=", "schema_stamp"));
  await again.close();
  const third = await connectDb(path);
  assert.equal((await third.all(third.k.selectFrom("audit").select("at").where("action", "=", "unsure-rereview"))).length, 1, "it runs once");
  await third.close();
});
