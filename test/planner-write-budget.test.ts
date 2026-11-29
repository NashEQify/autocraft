// The labels stage is not queued for a repo whose GitHub write budget is used up: its writes would be refused as paced and the
// job would label nothing. The stage says until when, and the planner wakes then.
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectAutopilot, LANES } from "../src/runner/autopilot.ts";
import { world } from "./world-db.ts";
import { setRepoSwitches } from "../src/data/control/index.ts";

test("labels-apply waits while the repo's write budget is used up", async () => {
  const w = await (await (await world()).repo()).issue(1, { label: "bugfix" });
  await setRepoSwitches(w.db, [{ repo: "app", on: true }], "op");
  const lanes = LANES.filter((l) => l.name === "labels");
  assert.deepEqual((await detectAutopilot(w.db, { lanes })).proposals.map((p) => p.step), ["labels-apply"]);

  const now = Date.now();
  for (let i = 0; i < 60; i++) await w.db.run(w.db.k.insertInto("audit").values({
    at: new Date(now - 30_000 + i * 100).toISOString(), login: "pipeline", action: "comment", target: "app#2", details: JSON.stringify({ identity: "legacy", paceOwner: "", state: "done" }),
  }));
  const held = await detectAutopilot(w.db, { lanes });
  assert.deepEqual(held.proposals, []);
  assert.match(held.status?.["labels-apply"] ?? "", /write budget for app is used up until/);
  assert.ok((held.wakeAt ?? 0) > now, "the planner wakes when the window moves");
});
