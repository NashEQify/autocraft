// Infra retries at one head end: the same infrastructure error again and again asks a person instead of retrying for days.
import { test } from "node:test";
import assert from "node:assert/strict";
import { endRun, insertRun, insertTask, triesAt } from "../src/data/task/index.ts";
import { applyIntent } from "../src/item/reduce.ts";
import { testDatabase } from "./test-db.ts";
import { INFRA_GIVE_UP_MAX } from "../src/task/contract.ts";
import type { ItemEvent, ItemRow, PrFacts, Tries } from "../src/item/contract.ts";
import type { Task } from "../src/task/contract.ts";

const NOW = "2026-12-05T10:00:00.000Z";
const REPO = "acme/widget";
const HEAD = "aaa1111aaa1111aaa1111aaa1111aaa1111aaa11";
const item = { repo: REPO, number: 7 };

function row(): ItemRow {
  return {
    item, kind: "pr", state: "working", goal: "merge", fullReview: false, started: null, approved: null,
    acceptedHead: HEAD, seenHead: null, weight: 5, parts: [], authorAsk: null, requests: [], mergeQueued: null, mergeStarted: null,
    mergeRefused: null, triesSince: null, wait: null, parked: null, prNumber: null, redMain: null, ignored: [], carry: null, afterReview: null, version: 1, updatedAt: NOW,
  };
}

const ready = { first: "mira", ready: true };
function pr(tries: Tries): PrFacts {
  return {
    kind: "pr", item, row: row(), now: NOW, question: null, live: { pushing: null, readOnly: [] },
    tries: { fix: tries }, runner: { review: ready, fix: ready, "ci-fix": ready, conflict: ready, implement: ready }, ownRunners: {}, repins: {},
    pods: { workspace: true, build: true }, paused: {}, infra: {},
    github: { state: "open", draft: false, head: HEAD, base: "main", defaultBranch: "main", defaultHead: null, author: "lee", authorActiveAt: null, fork: false, maintainerCanModify: true },
    landing: { to: "branch", why: null, resolution: null },
    redMain: null,
    ci: { head: HEAD, state: "green", total: 4, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
    review: { headAccepted: true, fullCovered: true, finalCovered: true, reviewDone: true, lastReviewTaskId: 12, recommendation: null },
    merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
  };
}

const lost = (task: Task, runId: number, error: string, tries: Tries) => applyIntent(row(), { item, at: NOW, kind: "run-lost", taskId: task.id, runId, layer: "lint", error } as ItemEvent,
  { facts: pr(tries), task: { ...task, state: "running" } });

test("a task whose runs keep ending on the same infrastructure error at one head stops retrying and asks, while one transient end retries", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const fix = await insertTask(db, { item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, NOW);
  // Each build task has its own id, so the errors differ only in their numbers. The path is a host's own, from the commit's tree.
  const path = "/srv/build-host/someone/checkout/node_modules";
  const error = (n: number) => `build task ${4300 + n} failed before any step ran: source failed: symlink to an absolute path: ${path}`;

  const first = lost(fix, 0, error(0), (await triesAt(db, item, HEAD, null)).fix!);
  const requeued = first.moves.find((m) => m.id === fix.id)?.patch;
  assert.ok(requeued?.state === "queued" && requeued.notBefore && requeued.notBefore > NOW && !first.asks.length, "a single infra end backs off and runs again");

  let asked: ReturnType<typeof lost> | null = null, runs = 0;
  while (!asked && runs < INFRA_GIVE_UP_MAX) {
    const run = await insertRun(db, { taskId: fix.id, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: NOW });
    const it = lost(fix, run.id, error(runs), (await triesAt(db, item, HEAD, null)).fix!);
    runs++;
    if (it.asks.length) asked = it;
    else await endRun(db, run.id, { end: "infra", layer: "lint", error: error(runs) }, { at: NOW });
  }
  await t.close();
  assert.ok(asked, `the task still retried after ${runs} identical infra ends`);
  const ask = asked.asks[0];
  assert.ok(ask?.kind === "cannot" && ask.cause.kind === "cannot" && ask.cause.rule === "infra-repeats" && ask.text.includes("symlink to an absolute path"), "a person is asked, with the error named");
  assert.ok(!ask.text.includes(path) && !ask.text.includes("build-host"), "the question does not quote the absolute path");
  assert.equal(asked.moves.find((m) => m.id === fix.id)?.patch.state, "done", "the task ends");
  assert.ok(runs < INFRA_GIVE_UP_MAX, "the same error ends it before the overall cap");
});
