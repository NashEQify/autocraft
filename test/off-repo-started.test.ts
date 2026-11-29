// The repo switch gates automatic work only: in a repo whose switch is Off, a PR a person started and approved for merge is planned
// to merge, and one nobody started is not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./world-db.ts";

test("in a repo whose automatic work is off, a started and approved PR is planned to merge and an unstarted one is not", async () => {
  const w = await (await (await world()).repo(false)).pr(1);
  try {
    await w.pr(2);
    await w.acting("mira");
    for (const n of [1, 2]) { await w.review(n); await w.verified(n); await w.premerge(n, "clean"); }
    await w.workflow(1, { by: "mira" });
    await w.handedOver(1);
    const [started, other] = [await w.prPlan(1), await w.prPlan(2)];
    assert.ok(started.actions.some((a) => a.kind === "merge"), `started item merges: ${started.state} ${JSON.stringify(started.actions)}`);
    assert.ok(!other.actions.some((a) => a.kind === "merge"), "an item nobody started does not");
  } finally { w.close(); }
});
