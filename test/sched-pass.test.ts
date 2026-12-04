// The scheduler's leader pass stores the score of each waiting request where its dispatcher reads it: a red main's work above
// the merge path above the rest, gate builds banded above pr-build, warm and nightly (which it leaves alone), only changed
// values written, and a statement count that does not grow with the requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { PASS_ROUND_TRIPS, schedPass } from "../src/sched/pass.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const T = new Date(NOW - 10 * 60_000).toISOString();

/** An item with a running fix task, its job, a queued call, a requested workspace of its session and a queued gate build. */
async function seedItem(db: Db, number: number, item: Record<string, unknown>): Promise<{ job: number }> {
  const { k } = db;
  await db.run(k.insertInto("item_state").values({ repo: "app", number, kind: "pr", state: "working", weight: 5, updated_at: T, started_by: "mira", started_at: T, started_via: "github", ...item } as never));
  const s = await db.get(k.insertInto("item_sessions").values({ repo: "app", number, form: "push", state: "live", started_at: T }).returning("id"));
  const t = await db.get(k.insertInto("tasks").values({ repo: "app", number, kind: "fix", pushes: 1, state: "running", created_at: T, session_id: Number(s!.id) }).returning("id"));
  const j = await db.get(k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ number, task: Number(t!.id) }), requested_by: "pipeline", requested_at: T, state: "running" }).returning("id"));
  const job = Number(j!.id);
  await addCalls(db, job, 1);
  await db.run(k.insertInto("workspaces").values({ repo: "app", base_sha: "b", env_id: "k8s", state: "requested", state_at: T, owner: `item session ${s!.id}`, created_at: T, updated_at: T }));
  await db.run(k.insertInto("build_tasks").values({ job_id: job, step: "gate-lint", repo: "app", number, head_sha: "h", requires: "{}", priority: 0, plan: "[]", state: "queued", queued_at: T }));
  return { job };
}

async function addCalls(db: Db, job: number, n: number): Promise<void> {
  const rows = Array.from({ length: n }, () => ({
    job_id: job, step: "task", stage: 1, prompt_id: "task.fix", prompt_version: "1", tier: "top", effort: "high", asked_model: "opus", bundle: "{}", state: "queued",
    repo: "app", since: NOW, seen_at: NOW, queued_since: NOW, max_attempts: 2, timeout_ms: 60_000,
  }));
  for (let i = 0; i < rows.length; i += 200) await db.run(db.k.insertInto("remote_calls").values(rows.slice(i, i + 200)));
}

test("one pass bands a red main's work over the merge path over the rest, leaves negative priorities alone, and rewrites nothing unchanged", async () => {
  const db = await connectDb(":memory:");
  const red = await seedItem(db, 1, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github", red_main: "[]" });
  const merge = await seedItem(db, 2, { goal: "merge", approved_by: "mira", approved_at: T, approved_via: "github" });
  const rest = await seedItem(db, 3, { goal: "review" });
  for (const [step, priority] of [["pr-build", -5], ["warm", -10], ["nightly", -20]] as const) {
    await db.run(db.k.insertInto("build_tasks").values({ step, repo: "app", head_sha: "h", requires: "{}", priority, plan: "[]", state: "queued", queued_at: T }));
  }

  const first = await schedPass(db, NOW);
  assert.ok(first.written > 0);
  const calls = new Map((await db.all(db.k.selectFrom("remote_calls").select(["job_id", "sched_score"]))).map((r) => [Number(r.job_id), Number(r.sched_score)]));
  assert.ok(calls.get(red.job)! > calls.get(merge.job)! && calls.get(merge.job)! > calls.get(rest.job)!, JSON.stringify([...calls]));
  const ws = (await db.all(db.k.selectFrom("workspaces").select(["owner", "sched_score"]).orderBy("id"))).map((r) => Number(r.sched_score));
  assert.ok(ws[0]! > ws[1]! && ws[1]! > ws[2]!, JSON.stringify(ws));
  const builds = await db.all(db.k.selectFrom("build_tasks").select(["job_id", "step", "priority"]));
  const gate = new Map(builds.filter((b) => b.job_id !== null).map((b) => [Number(b.job_id), Number(b.priority)]));
  assert.ok(gate.get(red.job)! > gate.get(merge.job)! && gate.get(merge.job)! > gate.get(rest.job)!, JSON.stringify([...gate]));
  assert.ok(gate.get(rest.job)! >= 0, "every gate build stays above pr-build, warm and nightly");
  assert.deepEqual(builds.filter((b) => b.job_id === null).map((b) => [b.step, Number(b.priority)]), [["pr-build", -5], ["warm", -10], ["nightly", -20]]);

  const again = await schedPass(db, NOW);
  assert.equal(again.written, 0, "nothing changed, nothing written");
  assert.deepEqual([...again.scores.keys()].sort(), [...first.scores.keys()].sort());
});

test("a pass over a thousand waiting requests takes no more statements than over a few, within its round trips", async () => {
  const db = await connectDb(":memory:");
  const few = await seedItem(db, 1, { goal: "review" });
  await schedPass(db, NOW);
  const small = await schedPass(db, NOW + 60_000);
  await addCalls(db, few.job, 1000);
  const big = await schedPass(db, NOW + 120_000);
  assert.ok(big.written >= 1000);
  assert.ok(big.statements <= small.statements + 1, `${big.statements} statements against ${small.statements}`);
  assert.ok(big.roundTrips <= PASS_ROUND_TRIPS, `${big.roundTrips} round trips`);
});
