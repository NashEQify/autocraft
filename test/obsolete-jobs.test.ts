// A queued planner job whose PR its lane no longer names (closed, moved lanes) is ended with its reason before the pass queues
// anything, so the PR's next job of the step goes in at once; a job still due stays queued.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";
import { connectDb } from "./helpers/raw-db.ts";
import { reportingTaskRunner } from "./fake-runner.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./runner-steps.ts", import.meta.url));

const { getJob } = await import("../src/runner/jobs.ts");
const { applyProposals, detectAutopilot, laneCandidates } = await import("../src/runner/autopilot.ts");

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "obsolete-jobs-"));
const db = await connectDb(join(dir, "t.db"));
await db.run(db.k.insertInto("tracked_repos").values({ name: "a", pipeline: 1 }).onConflict((oc) => oc.doNothing()));
after(async () => { await db.close(); rmSync(dir, { recursive: true, force: true }); });

test("queued jobs whose PR left the lane end with a reason, and the PR's job in its new lane is queued in the same pass", async () => {
  let due = [{ repo: "a", number: 1, approved: false }, { repo: "a", number: 2, approved: false }, { repo: "a", number: 3, approved: false }];
  const lanes = [{ name: "lane", steps: ["test-lane"], perRepo: true, everyDue: true as const, detect: async () => laneCandidates("test-lane", ["a"], due) }];
  const pass = async () => { const found = await detectAutopilot(db, { lanes }); return await applyProposals(db, found.proposals, { lanes, ...(found.obsolete ? { obsolete: found.obsolete } : {}) }); };
  const first = await Promise.all((await pass()).map((id) => getJob(db, id)));
  const idOf = (n: number) => first.find((j) => j.params.number === n)!.id;
  assert.equal(first.length, 3, "one queued job per due PR");

  // PR 1 is approved for merge, PR 2 closed, PR 3 still waits as before.
  due = [{ repo: "a", number: 1, approved: true }, { repo: "a", number: 3, approved: false }];
  const next = await Promise.all((await pass()).map((id) => getJob(db, id)));
  const [one, two, three] = await Promise.all([1, 2, 3].map((n) => getJob(db, idOf(n))));
  assert.equal(two!.state, "cancelled", "the closed PR's job ends before it starts");
  assert.ok(two!.summary && two!.summary.length > 0, "with its reason recorded");
  assert.equal(one!.state, "cancelled", "the approved PR's job of the other lane ends");
  assert.deepEqual(next.map((j) => [j.params.number, j.params.lane]), [[1, "approved"]], "and its approved-lane job is queued in the same pass");
  assert.equal(three!.state, "queued", "a job still due stays queued");
});

test("a queued job its item has not due is ended once per step, item and head: the lane's next job of the same head stays queued", async () => {
  const head = "c".repeat(40);
  await reportingTaskRunner(db);
  const lanes = [{ name: "premerge", steps: ["premerge"], perRepo: true, everyDue: true as const, detect: async () => laneCandidates("premerge", ["a"], [{ repo: "a", number: 9, approved: false, head }]) }];
  const pass = async () => { const found = await detectAutopilot(db, { lanes }); return await applyProposals(db, found.proposals, { lanes, ...(found.obsolete ? { obsolete: found.obsolete } : {}) }); };
  const jobs = () => db.all(db.k.selectFrom("jobs").select(["id", "state"]).where("step", "=", "premerge").where("repo", "=", "a").orderBy("id"));
  // Each job of the lane waits past the time after which the item status counts it as queued for work nothing has due.
  const age = () => db.run(db.k.updateTable("jobs").set({ requested_at: new Date(Date.now() - 3600_000).toISOString() }).where("step", "=", "premerge").where("state", "=", "queued"));
  for (let k = 0; k < 4; k++) { await pass(); await age(); }
  await pass();
  const all = await jobs();
  assert.ok(all.length >= 2, "the lane queued the work again after the first end");
  assert.equal(all.filter((j) => j.state === "cancelled").length, 1, "only the first job was ended");
  assert.equal(all.at(-1)!.state, "queued", "the later job of the same head stays queued");
});
