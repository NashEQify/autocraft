import { test } from "node:test";
import assert from "node:assert/strict";
import { claimJob, claimReady, clearLeases, expiredHolds, loadHeldLeaseKeys, loadJobs, markResumed, releaseJobHold, markEnded, parkJob, releaseLeases, renewJobHolds, takeLeases, takenFrom, type ClaimRules, type ReadyJob } from "../../src/data/jobs/index.ts";
import { queryDb } from "../../src/db/query-db.ts";
import { expectFlat } from "../helpers/query-count.ts";
import { both, flat, seedJobs } from "./jobs-fixture.ts";

both("takeLeases takes free keys, keys of the same job and keys of jobs that are not running, and leaves a running job's keys", async (db) => {
  const [a, b, ended] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "done" }]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k2", "k2"], { id: ended!, step: "review" })].sort(), ["k1", "k2"]);
  assert.deepEqual([...await takeLeases(db, ["k1", "k3"], { id: a!, step: "review" })].sort(), ["k1", "k3"], "a key of an ended job is free");
  assert.deepEqual([...await takeLeases(db, ["k1", "k3", "k4"], { id: b!, step: "verify" })], ["k4"], "keys of a running job are not taken");
  assert.deepEqual([...await takeLeases(db, ["k1"], { id: a!, step: "review" })], ["k1"], "the holder takes its own key again");
  assert.deepEqual([...await loadHeldLeaseKeys(db)].sort(), ["k1", "k3", "k4"]);
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: b! }), 0, "only the holder releases a key");
  assert.equal(await releaseLeases(db, { keys: ["k1"], jobId: a! }), 1);
  assert.equal(await releaseLeases(db, { jobIds: [b!] }), 1);
  assert.equal(await clearLeases(db), 2);
  return null;
});

test("taking leases is one statement for 2 or 12 keys", async () => {
  await expectFlat(flat(async (db, size) => {
    const [id] = await seedJobs(db, [{ state: "running" }]);
    return async () => { assert.equal((await takeLeases(db, Array.from({ length: size }, (_, i) => `k${i}`), { id: id!, step: "review" })).size, size); };
  }), 2, 12);
});

both("a claim takes the job's lease under a new claim number; once another process claims the job, the old holder's renewal finds it lost", async (db) => {
  const [id] = await seedJobs(db, [{ step: "review", repo: "app" }]);
  const rules = { step: "review", repo: "app", number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" };
  const first = await claimJob(db, { ...rules, id: id!, holder: "pod-a:1" });
  assert.notEqual(first, null);
  const held = (await loadJobs(db, [id!])).get(id!)!;
  assert.equal(held.held_by, "pod-a:1");
  assert.deepEqual(await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }], Date.now() + 60_000), [], "the holder renews its own lease");
  assert.ok((await loadJobs(db, [id!])).get(id!)!.held_until! > held.held_until!, "the renewal moved the lease's end later");
  assert.deepEqual((await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: first! }])).map((r) => r.id), [id], "another process renews nothing");
  // The holder gives the job up at its stop; another process claims it.
  assert.equal((await markResumed(db, [{ id: id!, kind: "handover" }])).length, 1);
  const handed = (await loadJobs(db, [id!])).get(id!)!;
  assert.deepEqual([handed.state, handed.held_by, handed.held_until, Number(handed.crash_resumes)], ["queued", null, null, 0], "a handover gives the lease up and is no crash");
  const second = await claimJob(db, { ...rules, id: id!, holder: "pod-b:1" });
  assert.ok(second !== null && second > first!, "the next claim raises the claim number");
  const lost = await renewJobHolds(db, "pod-a:1", [{ id: id!, epoch: first! }]);
  assert.deepEqual(lost.map((r) => r.id), [id], "the first holder's lease is lost");
  assert.ok(takenFrom("pod-a:1", { id: id!, epoch: first! }, lost[0]!), "it is taken by the later claim");
  assert.equal(await releaseJobHold(db, "pod-a:1", { id: id!, epoch: first! }), false, "nor can it give the lease up");
  assert.deepEqual(await renewJobHolds(db, "pod-b:1", [{ id: id!, epoch: second! }]), []);
  assert.equal(await releaseJobHold(db, "pod-b:1", { id: id!, epoch: second! }), true);
  return null;
});

both("an unrenewed lease comes back with its row: a job that parked itself is not taken, one another process ended, resumed or claimed is", async (db) => {
  const q = queryDb(db);
  const repos = ["a", "b", "c", "d", "e"];
  const ids = await seedJobs(db, repos.map((repo) => ({ repo })));
  const rules = (i: number) => ({ step: "review", repo: repos[i]!, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log" });
  const holds: { id: number; epoch: number }[] = [];
  for (const [i, id] of ids.entries()) holds.push({ id: id!, epoch: (await claimJob(db, { ...rules(i), id: id!, holder: "pod-a:1" }))! });
  assert.ok(holds.every((h) => h.epoch !== null), "every job is claimed");
  const [waiting, queued, ended, resumed, claimed] = holds;
  const wait = { calls: [], workspaces: [], tasks: [], builds: [] };
  assert.equal(await parkJob(db, waiting!.id, { wakeAt: Date.now() + 60_000, keys: [], wait, look: async () => ({ ready: false, keys: [], calls: [] }) }), "waiting");
  // A park whose wait had already ended: queued at once, as parkJob writes it.
  await q.run(q.k.updateTable("jobs").set((eb) => ({ state: "queued", waits: eb("waits", "+", 1), resumes: eb("resumes", "+", 1), pid: null, held_by: null, held_until: null })).where("id", "=", queued!.id));
  assert.equal(await markEnded(db, [{ id: ended!.id, state: "failed", error: "taken back", clearProgress: false }]), 1);
  assert.equal((await markResumed(db, [{ id: resumed!.id, kind: "crash" }])).length, 1);
  assert.equal((await markResumed(db, [{ id: claimed!.id, kind: "handover" }])).length, 1);
  assert.notEqual(await claimJob(db, { ...rules(4), id: claimed!.id, holder: "pod-b:1" }), null);
  const rows = new Map((await renewJobHolds(db, "pod-a:1", holds)).map((r) => [r.id, r]));
  assert.deepEqual([...rows.keys()].sort((a, b) => a - b), [...ids].sort((a, b) => a! - b!), "no lease is renewed");
  assert.deepEqual([waiting, queued, ended, resumed, claimed].map((h) => rows.get(h!.id)!.state), ["waiting", "queued", "failed", "queued", "running"]);
  assert.equal(rows.get(claimed!.id)!.held_by, "pod-b:1");
  const taken = (h: { id: number; epoch: number }) => takenFrom("pod-a:1", h, rows.get(h.id)!);
  assert.equal(taken(waiting!), false, "a job that parked itself waits; its process exits");
  assert.equal(taken(queued!), false, "nor when its wait had ended as it parked");
  assert.equal(taken(ended!), true, "another process ended it");
  assert.equal(taken(resumed!), true, "another process resumed it");
  assert.equal(taken(claimed!), true, "another process claimed it");
  assert.equal(takenFrom("pod-a:1", { id: 0, epoch: 1 }, { id: 0, state: "running", held_by: "pod-b:1", hold_epoch: 1, started_at: "2026-01-01T00:00:00.000Z" }), true, "a running row of another holder is taken");
  assert.equal(takenFrom("pod-a:1", { id: 0, epoch: 1 }, { id: 0, state: null, held_by: null, hold_epoch: null, started_at: null }), false, "a row that is gone is not");
  return [...rows.values()].map((r) => [r.state, r.held_by]);
});

for (const renew of [true, false]) {
  test(`renewing job leases is flat for 2 or 12 holds, ${renew ? "all renewed" : "none renewed"}`, async () => {
    await expectFlat(flat(async (db, size) => {
      const ids = await seedJobs(db, Array.from({ length: size }, (_, i) => ({ repo: `r${i}` })));
      const holds: { id: number; epoch: number }[] = [];
      for (const [i, id] of ids.entries()) holds.push({ id: id!, epoch: (await claimJob(db, { step: "review", repo: `r${i}`, number: null, cap: null, mutexSteps: [], logPath: "/tmp/x.log", id: id!, holder: "pod-a:1" }))! });
      assert.ok(holds.every((h) => h.epoch !== null), "every job is claimed");
      return async () => { assert.equal((await renewJobHolds(db, renew ? "pod-a:1" : "pod-b:1", holds)).length, renew ? 0 : size); };
    }), 2, 12);
  });
}

both("expiredHolds finds running jobs whose lease ran out, not one still held or one with no lease", async (db) => {
  // The third, a command-line run, has no lease.
  const [expired, live, , parked] = await seedJobs(db, [{ state: "running" }, { state: "running" }, { state: "running", requested_by: "cli" }, { state: "waiting" }]);
  const q = queryDb(db);
  const past = new Date(Date.now() - 1000).toISOString(), later = new Date(Date.now() + 60_000).toISOString();
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: past }).where("id", "in", [expired!, parked!]));
  await q.run(q.k.updateTable("jobs").set({ held_by: "pod-a:1", held_until: later }).where("id", "=", live!));
  assert.deepEqual((await expiredHolds(db)).map((r) => r.id), [expired]);
  return null;
});

both("claimReady: two holders claim disjoint jobs, at once too, and a job whose work another claim took stays queued", async (db) => {
  const ids = await seedJobs(db, [
    { step: "review", repo: "app" }, { step: "review", repo: "app" }, { step: "review", repo: "lib" }, { step: "review", repo: "web" }, { step: "sync", repo: null }, { step: "review", repo: "doc" },
  ]);
  const rules = (j: ReadyJob): ClaimRules | null => ({ step: j.step, repo: j.repo, number: null, cap: null, mutexSteps: [], logPath: `/tmp/job-${j.id}.log` });
  const [a, b] = await Promise.all([claimReady(db, { holder: "pod-a:1", limit: 3, rules }), claimReady(db, { holder: "pod-b:1", limit: 3, rules })]);
  const claimed = [...a, ...b].map((j) => j.id);
  assert.equal(new Set(claimed).size, claimed.length, "no job is claimed twice");
  const rows = await loadJobs(db, ids);
  for (const j of a) assert.equal(rows.get(j.id)!.held_by, "pod-a:1");
  for (const j of b) assert.equal(rows.get(j.id)!.held_by, "pod-b:1");
  // The two reviews of `app` are the same work: one runs, the other stays queued.
  assert.equal([ids[0], ids[1]].filter((id) => rows.get(id!)!.state === "running").length, 1);
  assert.equal(claimed.length, ids.length - 1);
  assert.deepEqual(await claimReady(db, { holder: "pod-c:1", limit: 3, rules: () => null }), [], "a holder that runs none of the steps claims nothing");
  return claimed.length;
});
