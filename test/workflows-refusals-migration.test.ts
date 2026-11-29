// Opening a database from before a push GitHub refused for changing workflow files was a hold of its own turns the conflict merges that
// older code stored for that refusal as tries into superseded rows, once, so the step runs again; a refusal stored as such a hold
// holds the head for the permission and asks nobody.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { sqliteOnly } from "./test-db.ts";
import { WORKFLOWS_REASON } from "../src/core/rules.ts";
import { conflictBucketOf, type ConflictRow } from "../src/data/changes/index.ts";
import { WORKFLOWS_REFUSALS_DONE } from "../src/db/workflows-refusals.ts";

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "workflows-refusals-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const REFUSAL = "To https://github.com/dev/app.git ! [remote rejected] c1 -> b (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission) error: failed to push some refs";

test("the conflict tries a workflow-file refusal ended run again once; another failure stays a try, and the refusal is a hold for the permission", { skip: sqliteOnly("SQLite data migration in src/db.ts backfill(); Postgres runs the same selection in migratePg") }, async () => {
  const path = join(dir, "m.db");
  const db = await connectDb(path);
  const t = (s: number) => new Date(Date.parse("2026-11-28T21:20:00Z") + s * 1000).toISOString();
  const row = (number: number, s: number, reason: string) => ({ repo: "app", number, from_head: "h1", state: "refused", reason, attempt: 1, created_at: t(s) });
  // PR 1: both tries were the refusal; PR 2: a push that failed for another reason at the same moment.
  await db.run(db.k.insertInto("conflict_merges").values([row(1, 0, "the branch moved since the review"), row(1, 60, "the branch moved since the review"), row(2, 0, "the branch moved since the review")] as never));
  const push = (number: number, s: number, error: string) => ({ at: t(s), login: "pipeline", action: "conflict-push", target: `app#${number}`, details: JSON.stringify({ from: "h1", state: "failed", error }) });
  await db.run(db.k.insertInto("audit").values([push(1, 0, REFUSAL), push(1, 60, REFUSAL), push(2, 0, "! [rejected] b -> b (fetch first)")] as never));
  await db.run(db.k.deleteFrom("settings").where("key", "in", [WORKFLOWS_REFUSALS_DONE, "schema_stamp"]));
  await db.close();

  const again = await connectDb(path);
  const states = async () => (await again.all(again.k.selectFrom("conflict_merges").select(["number", "state"]).orderBy("number").orderBy("created_at"))).map((r) => `${r.number}:${r.state}`);
  assert.deepEqual(await states(), ["1:superseded", "1:superseded", "2:refused"]);
  const audit = await again.all(again.k.selectFrom("audit").select("details").where("action", "=", "workflows-refusals-superseded"));
  assert.equal(JSON.parse(audit[0]!.details!).rows, 2);
  await again.run(again.k.deleteFrom("settings").where("key", "=", "schema_stamp"));
  await again.close();
  const third = await connectDb(path);
  assert.equal((await third.all(third.k.selectFrom("audit").select("at").where("action", "=", "workflows-refusals-superseded"))).length, 1, "it runs once");
  await third.close();

  // The rows as the conflict step reads them: superseded tries leave the merge due; the refusal held as push-denied waits for the grant.
  const r = (state: ConflictRow["state"], reason: string | null, id: number): ConflictRow => ({ id, repo: "app", number: 1, createdAt: t(id), fromHead: "h1", toHead: null, baseSha: null, state, reason, attempt: 1, lintTask: null, ownDiff: null });
  const at = { head: "h1", pushable: true, uncapped: true }, may = { push: true, comment: true }, now = Date.parse(t(3600));
  assert.equal(conflictBucketOf([r("superseded", "x", 1), r("superseded", "x", 2)], at, may, now), "merge");
  assert.equal(conflictBucketOf([r("refused", "the branch moved since the review", 1), r("push-denied", WORKFLOWS_REASON, 2)], at, may, now), "permission");
  assert.equal(conflictBucketOf([r("push-denied", "the branch cannot be pushed to", 1)], at, may, now), "ask", "a refusal no grant ends goes to a person");
});
