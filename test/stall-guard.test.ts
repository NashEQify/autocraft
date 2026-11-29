// The stall guard: a running workflow that no job, call or named wait moves is re-planned, then reported stalled on its status line,
// in the health checks and once in the audit, and it clears when something moves it again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeChecks } from "../src/health-checks.ts";
import { loadLaneState, saveLaneState } from "../src/data/jobs/index.ts";
import { listAudit } from "../src/data/control/index.ts";
import { insertWorkflow } from "../src/workflow/store.ts";
import { guardPass, idleOf, REPLAN_EVERY_MS, STALL_GRACE_MS, type GuardState, type StallInput } from "../src/workflow/stall-guard.ts";
import { legWaits } from "../src/workflow/waits.ts";
import { testDatabase } from "./test-db.ts";

test("a running workflow that nothing moves is re-planned, then stalled until a job appears", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const id = await insertWorkflow(db, { repo: "o/app", number: 7, kind: "pr", entry: "merge", startedBy: "maint", startedVia: "cli", state: "running", startedAt: new Date().toISOString() });
    const fps = ["merge", "merge:pr:7", "review", "merge:pr:17"];
    await saveLaneState(db, fps.map((step) => ({ kind: "fp", step, repo: "o/app", value: "fp1" })));
    // The plan's due merge never becomes a job and names no wait: nothing moves it.
    const input = (at: number, jobs: StallInput["jobs"] = []): StallInput => ({
      at, workflows: [{ id, repo: "o/app", number: 7, kind: "pr", prNumber: null, step: "merge" }],
      plans: new Map([["o/app#7", { state: "ready", actions: ["merge"], wait: null, waitKind: null, waitCode: null, ci: "success" }]]),
      jobs, stepKinds: new Map([["merge", new Set(["merge"])], ["review", new Set(["review"])]]), calls: new Set(), tasks: [], batches: [], holds: new Map(), failing: new Set(),
    });
    const t0 = Date.now() - 3 * STALL_GRACE_MS;
    let state: GuardState | undefined;
    const pass = async (at: number, jobs?: StallInput["jobs"]) => {
      const r = await guardPass(db, state, { at, idle: idleOf(input(at, jobs)) }, () => {});
      state = r.state;
      return r.replan;
    };
    const line = async () => (await legWaits(db, [{ id, repo: "o/app", number: 7, kind: "pr", state: "running" }])).get(id) ?? "";
    const check = async () => (await computeChecks(db)).find((c) => c.id === "stalls")!;
    const stalls = async () => (await listAudit(db, { actions: ["stall"] })).length;

    // Inside the grace: watched, not re-planned.
    assert.equal(await pass(t0), false);
    assert.equal(await pass(t0 + 60_000), false);
    // Past it: re-planned from scratch, the fingerprints of the item and of the lane that works its due merge dropped; not stalled yet.
    assert.equal(await pass(t0 + STALL_GRACE_MS + 60_000), true);
    assert.deepEqual([...(await loadLaneState(db, ["fp"])).values()].filter((r) => r.repo === "o/app").map((r) => r.step).sort(), ["merge:pr:17", "review"]);
    assert.doesNotMatch(await line(), /^Stalled/);
    assert.equal((await check()).state, "ok");
    // Still idle in the pass after the re-plan: stalled, shown and recorded once.
    await pass(t0 + STALL_GRACE_MS + 120_000);
    await pass(t0 + STALL_GRACE_MS + 180_000);
    assert.match(await line(), /^Stalled: no step can run and nothing it waits for is known \(since \d\d:\d\d UTC\)$/);
    const c = await check();
    assert.equal(c.state, "fail");
    assert.equal(c.count, 1);
    assert.equal(await stalls(), 1, "one audit row per stall");
    // A job for the item moves it: the stall clears.
    await pass(t0 + STALL_GRACE_MS + 240_000, [{ step: "merge", repo: "o/app", refs: ["o/app#7"] }]);
    assert.doesNotMatch(await line(), /^Stalled/);
    assert.equal((await check()).state, "ok");

    // The re-plan's job came and went, and the item is idle again: within the hour it is stalled after the threshold, not re-planned
    // again; an hour after the re-plan a new idle spell gets a new re-plan.
    const t1 = t0 + 2 * STALL_GRACE_MS;
    assert.equal(await pass(t1), false);
    assert.equal(await pass(t1 + 60_000), false);
    assert.doesNotMatch(await line(), /^Stalled/, "not before the threshold");
    await pass(t1 + 120_000, [{ step: "merge", repo: "o/app", refs: ["o/app#7"] }]);
    assert.equal(await pass(t1 + 180_000), false);
    assert.equal(await pass(t1 + STALL_GRACE_MS + 180_000), false, "no second re-plan within the hour");
    assert.match(await line(), /^Stalled/);
    assert.equal(await stalls(), 2);
    const t2 = t0 + STALL_GRACE_MS + 60_000 + REPLAN_EVERY_MS;
    await pass(t2, [{ step: "merge", repo: "o/app", refs: ["o/app#7"] }]);
    assert.equal(await pass(t2 + 60_000), false);
    assert.equal(await pass(t2 + STALL_GRACE_MS + 60_000), true, "re-planned again an hour after the last re-plan");
  } finally {
    await t.close();
  }
});

test("a due direct merge moves while its repo's merge job is queued or running", () => {
  const input = (jobs: StallInput["jobs"]): StallInput => ({
    at: Date.now(), workflows: [{ id: 1, repo: "o/app", number: 7, kind: "pr", prNumber: null, step: "merge" }],
    plans: new Map([["o/app#7", { state: "ready", actions: ["merge"], wait: null, waitKind: null, waitCode: null, ci: "success" }]]),
    jobs, stepKinds: new Map([["merge", new Set(["merge"])], ["checks", new Set<string>()]]), calls: new Set(), tasks: [], batches: [], holds: new Map(), failing: new Set(),
  });
  assert.equal(idleOf(input([{ step: "merge", repo: "o/app", refs: [] }])).length, 0);
  assert.equal(idleOf(input([{ step: "checks", repo: "o/app", refs: [] }])).length, 1, "a checks job merges nothing");
});
