// PR stalls: every PR that needs a person is asked (a decision) or shows a typed wait with the reason; nothing waits silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePr } from "../src/core/decide.ts";
import { NOW, prFacts } from "./world.ts";

const kinds = (f: Parameters<typeof prFacts>[0]) => decidePr(prFacts(f)).actions.filter((a) => a.kind !== "unassign").map((a) => `${a.kind}${a.params?.hold ? ":hold" : ""}${a.params?.withdraw ? ":withdraw" : ""}${typeof a.params?.bucket === "string" ? `:${a.params.bucket}` : ""}`);
const cifix = (o: Record<string, unknown> = {}) => ({ states: [] as string[], tries: 0, rerunAt: null, infraRuns: null, formattingTask: null, formatterEnded: true, totalPushes: 0, totalTries: 0, checksAt: null, skipReason: null, ...o });
const HOLD = { review: { verdict: "hold" } } as const;

test("red CI that holds the review with no take review at the head asks the contributor", () => {
  const f = { review: { verdict: "hold", head: "h0" }, ci: "failure", cifix: cifix(), reviewHold: { kind: "ci", wait: "CI on the latest commit to pass", red: true } } as const;
  assert.deepEqual(kinds(f), ["cifix:ask"]);
  const asked = decidePr(prFacts({ ...f, cifix: cifix({ states: ["asked"] }) }));
  assert.deepEqual([asked.waitKind, asked.waitCode], ["contributor", "ci-contributor"]);
  const skipped = decidePr(prFacts({ ...f, cifix: cifix({ states: ["skipped"], skipReason: "nothing to fix" }) }));
  assert.deepEqual([skipped.waitKind, skipped.waitCode], ["person", "ci-nothing-to-fix"]);
});

test("a CI fix whose comment failed, or did not reach GitHub after the last retry, waits on a person", () => {
  for (const c of [cifix({ states: ["comment-failed"] }), cifix({ states: ["comment-unsent", "comment-unsent", "comment-unsent"], unsent: "final" })]) {
    const p = decidePr(prFacts({ ci: "failure", cifix: c }));
    assert.deepEqual([p.actions.filter((a) => a.kind !== "unassign"), p.wait, p.waitKind, p.waitCode], [[], "a person: the CI fix comment failed", "person", "ask-failed"]);
  }
});

test("a PR with a documentation label is planned for a review and does not wait on a person", () => {
  const p = decidePr(prFacts({ review: null, label: "documentation" }));
  assert.equal(p.state, "not-reviewed");
  assert.deepEqual(p.actions.map((a) => a.kind), ["review"]);
  assert.equal(p.waitKind, null);
});

test("a failed or errored verification blocks the merge with the failure as the reason", () => {
  for (const state of ["failed", "error"]) {
    const p = decidePr(prFacts({ verification: { state, kind: "tests", summary: "2 tests fail", note: null } }));
    assert.equal(p.state, "needs-decision");
    assert.ok(p.reasons.some((r) => r.startsWith("verification") && r.includes("2 tests fail")));
  }
});

test("a mergeable state still unknown after GitHub was asked to compute it blocks the merge; before that the wait says how often it was asked", () => {
  const since = new Date(NOW - 10 * 3600_000).toISOString();
  const reading = decidePr(prFacts({ mergeable: "UNKNOWN", unknown: { since, reads: 3, rereads: 0, stuck: false } }));
  assert.equal(reading.state, "waiting-ci");
  assert.match(reading.wait ?? "", /3 checks reads/);
  assert.equal(reading.waitCode, "mergeable-unknown");
  const stuck = decidePr(prFacts({ mergeable: "UNKNOWN", unknown: { since, reads: 6, rereads: 1, stuck: true } }));
  assert.equal(stuck.state, "needs-decision");
  assert.ok(stuck.reasons.some((r) => r.includes("unknown")));
  assert.equal(stuck.waitCode, "mergeable-stuck");
});

test("a merge refused for a reason other than CI or mergeable blocks the merge; a state refusal waits for the change", () => {
  const refused = (reason: string) => ({ lastMerge: { outcome: "refused", reason, ci: "success", mergeable: "MERGEABLE" } });
  const other = decidePr(prFacts(refused("REFUSED app#1: the PR touches a protected file")));
  assert.equal(other.state, "needs-decision");
  assert.ok(other.reasons.some((r) => r.includes("protected file")));
  const state = decidePr(prFacts(refused("not ready at merge time: CI pending, mergeable unknown")));
  assert.deepEqual([state.state, state.waitCode, state.waitKind], ["refused", "refusal-retry", "system"]);
});

test("an approved PR that failed alone in a batch gets its branch updated, and a second lone failure is a person's", async () => {
  const { world } = await import("./world-db.ts");
  const w = await (await (await (await (await (await world()).repo()).acting()).pr(1)).review(1)).verified(1);
  try {
    await w.workflow(1);
    await w.premerge(1, "clean");
    await w.handedOver(1);
    const at = (await w.rows("SELECT head, updated_at FROM preapprovals WHERE number = 1"))[0] as { head: string; updated_at: string };
    await w.db.run(w.db.k.updateTable("items").set({ base_ref: "main" }).where("number", "=", 1));
    const failed = async (t: string, branch: string) => {
      const b = (await w.db.get(w.db.k.insertInto("main.merge_batches").values({ repo: "app", branch, state: "failed", base_sha: "m", commit_sha: "c", summary: "upstream CI failed on the batch PR: tests", created_at: t, updated_at: t }).returning("id")))!;
      await w.db.run(w.db.k.insertInto("main.merge_batch_prs").values({ batch_id: b.id, number: 1, head_oid: at.head, position: 0 }));
      const p = await w.prPlan(1);
      return [p.state === "batch-failed", p.actions.filter((a) => a.kind === "merge" || a.kind === "conflict").map((a) => `${a.kind}${a.params?.update ? ":update" : ""}`), p.waitKind, p.waitCode];
    };
    const later = (minutes: number) => new Date(Date.parse(at.updated_at) + minutes * 60_000).toISOString();
    // A batch that failed before the workflow and its hand-over says nothing about this merge.
    assert.deepEqual(await failed("2025-12-30T00:00:00Z", "b0"), [false, ["merge"], null, null]);
    // Failing alone is the PR's own failure on the default branch: its branch is updated so its CI and the CI fix meet it, and nobody is asked.
    assert.deepEqual(await failed(later(5), "b1"), [true, ["conflict:update"], "system", "base-update"]);
    // Failing alone again is a person's.
    assert.deepEqual(await failed(later(10), "b2"), [true, [], "person", "batch-failed"]);
  } finally { w.close(); }
});

test("from database rows: red CI at a new head with an earlier non-take review asks the contributor once", async () => {
  const { world } = await import("./world-db.ts");
  const w = await (await (await (await world()).repo()).pr(1, { ci: "failure" })).review(1, { verdict: "close", head: "oldhead" });
  try {
    const p = await w.prPlan(1);
    assert.deepEqual(p.actions.filter((a) => a.kind === "cifix").map((a) => a.params?.bucket), ["ask"]);
  } finally { w.close(); }
});
