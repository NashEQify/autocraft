// A GitHub write the budget holds back fails no job: the job ends waiting with its item's wait line, no failure counts and the
// planner queues the work again once the budget frees. The planner queues no more per-item write jobs than the budget has room for, the items a person
// started or approved first, and wakes when the budget frees.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./runner-steps.ts", import.meta.url));

const { enqueue, getJob } = await import("../src/runner/jobs.ts");
const { Runner } = await import("../src/runner/runner.ts");
const { detectAutopilot, failureBackoff, laneCandidates } = await import("../src/runner/autopilot.ts");
const { loadJobItems } = await import("../src/data/jobs/index.ts");
const { PACE_PER_MINUTE, pipelineWriteRooms } = await import("../src/github/write.ts");

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "paced-writes-"));
const db = await connectDb(join(dir, "t.db"));
await db.run(db.k.insertInto("tracked_repos").values({ name: "a", pipeline: 1 }).onConflict((oc) => oc.doNothing()));
for (const [key, value] of [["pipeline_enabled", "1"], ["github_identity", "app"]]) await db.run(db.k.insertInto("settings").values({ key: key!, value: value! }).onConflict((oc) => oc.column("key").doUpdateSet({ value: value! })));
const runner = new Runner({ db, dbTarget: join(dir, "t.db"), logs: join(dir, "logs"), killAfterMs: 2000, log: () => {} });
after(async () => { await runner.stop(); await db.close(); rmSync(dir, { recursive: true, force: true }); });

async function pump(cond: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!await cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await runner.tick();
    await new Promise((x) => setTimeout(x, 50));
  }
}

test("a paced write ends the job waiting, with the item's wait line, and the work is queued again", async () => {
  const job = await enqueue(db, "test-paced", { repo: "a", lane: "item", number: 7 }, "pipeline");
  await pump(async () => !["queued", "running"].includes((await getJob(db, job.id)).state));
  const row = await getJob(db, job.id);
  assert.equal(row.state, "done");
  assert.match(row.summary ?? "", /^waiting: GitHub write budget: retry at \d\d:\d\d UTC$/);
  assert.match((await loadJobItems(db, [job.id])).get(job.id)?.[0]?.outcome ?? "", /^GitHub write budget: retry at/);
  assert.equal(await failureBackoff(db, "test-paced", Date.now(), { repo: "a", lane: 7 }), null, "no failure streak, no backoff");
  const lanes = [{ name: "lane", steps: ["test-paced"], perRepo: true, detect: async () => laneCandidates("test-paced", ["a"], [{ repo: "a", number: 7, approved: false }]) }];
  const held = await detectAutopilot(db, { lanes });
  assert.equal(held.proposals.length, 0, "not queued again before the budget frees");
  assert.ok(held.wakeAt !== null && held.wakeAt !== undefined && held.wakeAt > Date.now(), "the planner wakes when it frees");
  assert.equal((await detectAutopilot(db, { lanes, nowMs: Date.now() + 31_000 })).proposals.length, 1, "queued again once it frees, not taken for a job that had nothing to do");
});

test("per-item write jobs are capped to the write budget, those of started items first, and the planner wakes when it frees", async () => {
  const { key } = (await pipelineWriteRooms(db, ["a"])).get("a")!;
  const [identity, owner] = key.split("\t");
  const at = new Date(Date.now() - 10_000).toISOString();
  // Room for two writes in the minute.
  await db.run(db.k.insertInto("audit").values(Array.from({ length: PACE_PER_MINUTE - 2 }, () => ({ at, login: "t", action: "act-comment", target: "a#1", details: JSON.stringify({ identity, paceOwner: owner, state: "done" }) }))));
  const items = [{ repo: "a", number: 11, approved: false }, { repo: "a", number: 12, approved: false }, { repo: "a", number: 13, approved: false }];
  const lanes = [
    { name: "first", steps: ["ci-approve"], perRepo: true, detect: async () => laneCandidates("ci-approve", ["a"], items) },
    { name: "second", steps: ["unassign"], perRepo: true, detect: async () => laneCandidates("unassign", ["a"], [{ repo: "a", number: 20, approved: true }]) },
  ];
  const d = await detectAutopilot(db, { lanes });
  const proposed = d.proposals.map((p) => `${p.step} ${String(p.params.number)}`);
  assert.equal(proposed.length, 2, "no more jobs than the budget's two writes");
  assert.ok(proposed.includes("unassign 20"), "the started item of a later lane goes before the items nobody started");
  assert.ok(d.wakeAt !== null && d.wakeAt !== undefined && d.wakeAt > Date.now(), "the planner wakes when the budget frees");
});

test("under the box identity a refused approval is tried again only once a sync reads other waiting runs, so the same runs are not asked about on every sync", async () => {
  const { recordRuns, loadRunApprovals, runsSig, RUNS_DENIED } = await import("../src/data/merge/index.ts");
  const suite = (id: number) => ({ id, name: "ci", event: "pull_request", status: "COMPLETED", conclusion: "ACTION_REQUIRED" });
  const sync = (ids: number[]) => recordRuns(db, [{ repo: "a", number: 30, head_oid: "h30", state: "OPEN", cross_repo: true, suites: ids.map(suite) }], new Date().toISOString(), { recheckDenied: true });
  await sync([7]);
  await db.run(db.k.updateTable("ci_run_approvals").set({ failed: JSON.stringify({ [RUNS_DENIED]: runsSig([{ id: 7 }]) }) }).where("number", "=", 30));
  const denied = async () => RUNS_DENIED in (await loadRunApprovals(db, [{ repo: "a", number: 30 }])).get("a#30@h30")!.failed;
  await sync([7]);
  assert.equal(await denied(), true, "the same runs keep the mark");
  await sync([7, 8]);
  assert.equal(await denied(), false, "other runs clear it");
});
