// The item state machine (src/core/status), on the random pull requests and items of the invariants test and on the cases a review
// reproduced: every open item has exactly one label over a declared state, started work never reads as not started, a violation is a
// flag beside the state, deadlines only move an item to a state whose owner can end its condition, and a re-check that a
// suppression holds back runs again after its limit. Set INVARIANT_SEED to replay a failing run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideItem } from "../src/core/decide-item.ts";
import { decidePr, decidePrs } from "../src/core/decide.ts";
import { planRows } from "../src/core/plan-cache.ts";
import type { PlanSet } from "../src/core/plan-set.ts";
import { delayed, deriveAll, gateKey, isBackground, STEP_OF, TAKERS, type Executors, type JobRef, type PrevRow, type StateInput, type StatusRow, type WorkflowView } from "../src/core/status/derive.ts";
import { byItem } from "../src/core/status/pass.ts";
import { allowedMove, deadlineTarget, isParked, isTerminal, LABELS, labelOf, NO_HOLDER_MS, ONS, STATE_KINDS, STATES, EXTERNAL_KINDS, type DeadlineCtx } from "../src/core/status/states.ts";
import { diffItemStatus } from "../src/data/planner/status.ts";
import { STEP_KINDS } from "../src/runner/autopilot.ts";
import { closedUntil, CLOSED_WAIT_MS } from "../src/workflow/advance.ts";
import { closedChain, questionAt } from "../src/workflow/quiet.ts";
import { RULE_STARTER, type ItemWorkflow } from "../src/workflow/types.ts";
import { pingDue } from "../src/prstatus/ping.ts";
import { idleOf, planSummary, type StallInput } from "../src/workflow/stall-guard.ts";
import { factsOf, prng, randomPrRows, rnd } from "./random-pr.ts";
import { randomItem } from "./random-item.ts";
import { prFacts } from "./world.ts";

const CASES = Number(process.env.INVARIANT_CASES ?? 2000);
const ex = (jobs: JobRef[] = [], more: Partial<Executors> = {}): Executors => ({ jobs, ...STEP_KINDS, stepMaxMs: () => 60 * 60_000, ...more });
const prevOf = (r: StatusRow): Map<string, PrevRow> => new Map([[`${r.repo}#${r.number}`, r]]);

test("every random open item has one label over a declared state, started work never reads as not started, and a due action nothing holds is flagged past its limit", () => {
  const seed = process.env.INVARIANT_SEED ? Number(process.env.INVARIANT_SEED) : (Date.now() & 0x7fffffff);
  const x = rnd(prng(seed));
  let stalls = 0, carried = 0;
  for (let i = 0; i < CASES; i++) {
    const pr = factsOf(randomPrRows(x));
    const item = { ...randomItem(x), repo: "other", number: 100 + i };
    const set = { prs: [{ facts: pr, plan: decidePr(pr) }], items: [{ facts: item, plan: decideItem(item) }] } as unknown as PlanSet;
    const inputs: StateInput[] = [];
    planRows(set, new Date(pr.now).toISOString(), inputs);
    const { rows } = deriveAll(inputs, ex(), new Map(), pr.now);
    const where = `INVARIANT_SEED=${seed} case ${i}`;
    assert.equal(rows.length, inputs.length, `${where}: a row for every item`);
    for (const [n, r] of rows.entries()) {
      assert.ok(STATE_KINDS.includes(r.state), `${where}: ${r.state} is not a declared state`);
      assert.ok(LABELS.includes(r.label) && r.label === labelOf(r.state, r.on), `${where}: ${r.state} reads ${r.label}`);
      const started = inputs[n]!.workflow !== null;
      assert.ok(!(started && r.state === "unpicked"), `${where}: ${r.repo}#${r.number} is started work that reads Not started (${r.detail})`);
      assert.equal(r.deadlineAt === null, isTerminal(r.state) || isParked(r.state), `${where}: ${r.state} has ${r.deadlineAt ? "a" : "no"} deadline`);
      if (r.state === "fault") assert.ok(started, `${where}: ${r.repo}#${r.number} nobody started is Stalled: ${r.flagDetail}`);
    }
    // The same rows an hour into the condition: queued work nothing holds is flagged beside its state; a running job of the item carries it.
    for (const [n, r] of rows.entries()) {
      if (r.state !== "queued" || r.on !== "none" || r.holder !== null) continue;
      const later = pr.now + 2 * NO_HOLDER_MS;
      const { rows: [stall] } = deriveAll([inputs[n]!], ex(), prevOf(r), later);
      assert.equal(stall!.state, "queued", `${where}: the flag leaves the state`);
      assert.ok(stall!.flags?.split(",").includes("I3"), `${where}: ${r.repo}#${r.number} ${r.detail}`);
      stalls++;
      const free = inputs[n]!.actions.filter((a) => !a.refused && STEP_OF[a.kind] === r.step);
      const due = free.find((a) => !isBackground(a.kind)) ?? free[0];
      if (!due) continue;
      const job: JobRef = { id: 9, step: STEP_KINDS.stepsOfKind(due.kind)[0]!, state: "running", repo: r.repo, number: r.number, startedAt: new Date(later - 60_000).toISOString(), requestedAt: null };
      const { rows: [run] } = deriveAll([inputs[n]!], ex([job]), new Map(), later);
      assert.deepEqual([run!.state, run!.executorId], ["running", 9], `${where}: ${r.repo}#${r.number} with job ${job.step}`);
      carried++;
    }
  }
  assert.ok(stalls > 0 && carried > 0, `the cases reached stalls (${stalls}) and carried actions (${carried})`);
});

test("the merge line of random repos holds PRs only behind a named wait: decided together, no started PR reads stalled or carried by a batch it is not in", () => {
  const seed = process.env.INVARIANT_SEED ? Number(process.env.INVARIANT_SEED) : (Date.now() & 0x7fffffff);
  const x = rnd(prng(seed));
  const held = { batch: 0, update: 0 };
  for (let i = 0; i < CASES / 4; i++) {
    // A repo of a few random PRs, some behind a default branch that requires up-to-date branches, some in its batch in flight.
    const facts = [1, 2, 3, 4, 5, 6].map((number) => {
      const f = { ...factsOf(randomPrRows(x)), number, score: x.int(10) };
      if (f.ghState === "OPEN" && x.bool(0.4)) {
        Object.assign(f, { behind: true, baseUpdates: x.int(3), conflict: f.conflict ?? { bucket: "merge", base: "main", baseOk: true } });
        // Mostly green and mergeable, as a PR is that the default branch left behind.
        if (x.bool(0.6)) Object.assign(f, { ci: "success", mergeable: "MERGEABLE" });
      }
      if (f.ghState === "OPEN" && x.bool(0.15)) f.inActiveBatch = true;
      return f;
    });
    const now = facts[0]!.now;
    const together = decidePrs(facts), alone = facts.map((f) => decidePr(f));
    const where = `INVARIANT_SEED=${seed} case ${i}`;
    for (const p of together) if (p.waitCode === "batch-wait") held.batch++; else if (p.waitCode === "update-line") held.update++;
    const members = facts.filter((f) => f.inActiveBatch).map((f) => f.number);
    const reads = {
      workflows: facts.filter((f) => f.workflow !== null && f.ghState === "OPEN").map((f) => ({ id: f.number, repo: f.repo, number: f.number, kind: "pr" as const, prNumber: null, step: "merge" })),
      // The batch moves: its build runs.
      batches: members.length ? [{ id: 1, repo: "app", state: "open", prNumber: 99, taskId: 1, retries: 0, updatedAt: new Date(now).toISOString(), summary: null, members }] : [],
    };
    const idle = (plans: typeof together) => {
      const set = { prs: facts.map((f, n) => ({ facts: f, plan: plans[n]! })), items: [] } as unknown as PlanSet;
      const input: StallInput = { at: now, ...reads, plans: planSummary(set, reads), jobs: [], stepKinds: new Map(), calls: new Set(), tasks: [{ id: 1, repo: "app", number: null }], holds: new Map(), failing: new Set() };
      return idleOf(input).filter((d) => d.kind === "item");
    };
    // A hold takes a due action away only for a wait that names what ends it: what it holds is no more idle than it was alone.
    const before = new Set(idle(alone).map((d) => d.key));
    for (const d of idle(together)) assert.ok(before.has(d.key), `${where}: ${d.key} is idle only for its repo's merge line: ${d.detail}`);
    const inputs: StateInput[] = [];
    planRows({ prs: facts.map((f, n) => ({ facts: f, plan: together[n]! })), items: [] } as unknown as PlanSet, new Date(now).toISOString(), inputs);
    for (const r of deriveAll(inputs, ex(), new Map(), now).rows) {
      const f = facts.find((g) => g.number === r.number)!;
      assert.ok(!(r.executor === "car" && !f.inActiveBatch && !f.integration), `${where}: ${r.repo}#${r.number} reads carried by a batch it is not in (${r.detail})`);
      assert.ok(!(f.workflow !== null && r.state === "fault"), `${where}: ${r.repo}#${r.number} started reads stalled: ${r.flagDetail}`);
    }
  }
  assert.ok(held.batch > 0 && held.update > 0, `the cases reached both holds (${JSON.stringify(held)})`);
});

test("a deadline moves an item only to a state whose owner can end the condition, and to a move the table allows", () => {
  const ctxs: DeadlineCtx[] = [];
  for (const started of [true, false]) for (const on of [...ONS, null]) for (const external of [...EXTERNAL_KINDS, null]) for (const untilMs of [null, 0]) ctxs.push({ started, on, external, untilMs, stepMaxMs: null });
  for (const state of STATE_KINDS) for (const c of ctxs) {
    const to = deadlineTarget(state, c);
    if (to === null) continue;
    assert.ok(allowedMove(state, to), `${state} -> ${to} is not in the table`);
    // Capacity, timers, breakers and GitHub's data are AutoCraft's to end; a question needs a started item whose maintainers judge.
    if (to === "asking" && state !== "asking") assert.ok(c.started && state === "external" && c.external === "ci", `${state} (${JSON.stringify(c)}) becomes a question`);
  }
  assert.equal(STATES.author.deadline, null, "waiting for the author has no timer");
});

const NOW = Date.parse("2026-11-28T12:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();
const base: StateInput = {
  repo: "r", number: 1, kind: "pr", gh: "OPEN", planState: "waiting-ci", itemState: "classified", hasPr: true, head: "h1", actions: [],
  wait: null, waitKind: null, waitCode: null, waitUntil: null, workflow: null, ended: null, train: false, openPr: null,
};
const wf = (o: Partial<NonNullable<StateInput["workflow"]>> = {}) => ({ state: "running", startedBy: "mira", approvedBy: null, approved: false, waitsForAuthor: false, ...o });
const view = (o: Partial<WorkflowView> = {}): WorkflowView => ({ state: "running", startedBy: "mira", approvedBy: null, takenBy: null, recAt: null, ask: null, stoppedBy: null, stoppedAt: null, ...o });
const one = (i: StateInput, e: Executors = ex(), prev = new Map<string, PrevRow>(), ms = NOW): StatusRow => deriveAll([i], e, prev, ms).rows[0]!;
const job = (o: Partial<JobRef>): JobRef => ({ id: 5, step: "opus-review", state: "queued", repo: "r", number: 1, startedAt: null, requestedAt: at(NOW - 60_000), ...o });

test("the cases the review reproduced derive to the state that says what moves the item", () => {
  // A: a PR that waits for CI keeps that wait while triage runs beside it; L: an unstarted issue with triage due is not started.
  const a = one({ ...base, actions: [{ kind: "dupes" }], wait: "CI", waitKind: "system", waitCode: "ci" });
  assert.deepEqual([a.state, a.external, a.background], ["external", "ci", "triage"]);
  const l = one({ ...base, kind: "issue", hasPr: false, head: null, planState: "new", itemState: "new", actions: [{ kind: "classify" }] });
  assert.deepEqual([l.label, l.background], ["Not started", "triage"]);

  // B: a row the automatic merge rule stopped for a person needs an answer any maintainer gives; nobody is named, it is found with the filter.
  const b = one({ ...base, planState: "needs-decision", workflow: wf({ state: "recommending", startedBy: RULE_STARTER }) }, ex([], { workflows: new Map([["r#1", view({ state: "recommending", startedBy: RULE_STARTER, recAt: at(NOW - 3600_000) })]]) }));
  assert.deepEqual([b.label, b.owner, b.who, b.delivered, b.flags], ["Needs answer", "maintainers", null, "filter", null]);
  assert.equal(b.since, at(NOW - 3600_000), "since the question was asked");

  // C: started work the review stopped is a question to come (flagged once the workflow pass has not opened it); started work with
  // nothing due and nothing awaited is Stalled; neither reads Not started.
  const c = one({ ...base, planState: "opus-hold", workflow: wf() }, ex(), new Map(), NOW);
  assert.deepEqual([c.label, c.delivered], ["Needs answer", "line"]);
  assert.ok(one({ ...base, planState: "opus-hold", workflow: wf() }, ex(), prevOf(c), NOW + 3600_000).flags?.includes("I4"));
  assert.equal(one({ ...base, planState: "not-started", workflow: wf() }).label, "Stalled");

  // D: work that alternates between a queued job and a backoff keeps its step's clock, so its progress deadline passes.
  const review = { ...base, planState: "not-reviewed", actions: [{ kind: "review" as const }] };
  const d0 = one(review, ex([job({ requestedAt: at(NOW - 3600_000) })]));
  assert.deepEqual([d0.on, d0.holder, d0.since], ["capacity", "job:5", at(NOW - 3600_000)]);
  const d1 = one(review, ex([], { gates: { "opus-review": { why: "failed 2 times in a row", kind: "timer", until: NOW + 3 * 3600_000 } } }), prevOf(d0), NOW + 2 * 3600_000);
  assert.deepEqual([d1.on, d1.holder], ["timer", `until:${at(NOW + 3 * 3600_000)}`]);
  const d2 = one(review, ex([job({ id: 6, requestedAt: at(NOW + 4 * 3600_000) })]), prevOf(d1), NOW + 50 * 3600_000);
  assert.equal(d2.stepSince, d0.since, "the step's clock runs across the alternation");
  assert.ok(Date.parse(d2.progressAt!) < NOW + 50 * 3600_000, "past its progress deadline");

  // E: a question with a stale queued job stays a question, with the job flagged beside it; E2: a repo switched off holds, it does not fault.
  const e = one({ ...base, planState: "needs-decision", workflow: wf({ state: "recommending" }) }, ex([job({ requestedAt: at(NOW - 2 * 3600_000) })], { workflows: new Map([["r#1", view({ state: "recommending" })]]) }));
  assert.deepEqual([e.state, e.delivered, e.flags], ["asking", "inbox", "I6"]);
  const e2 = one({ ...review, actions: [{ kind: "review", refused: "pipeline-off" }] }, ex([job({ requestedAt: at(NOW - 2 * 3600_000) })]));
  assert.deepEqual([e2.state, e2.scope, e2.flags], ["held", "repo", null]);
  // E3: a repo's switch holds only automatic work: an unstarted item reads Not started, and work a person started that it holds is a fault.
  const off = { ...review, actions: [{ kind: "review" as const, refused: "repo-off" as const }] };
  assert.equal(one(off).label, "Not started");
  assert.equal(one({ ...off, workflow: wf() }).state, "fault");

  // F: a repo's running job that does not name the item holds the step; one that holds the item's work lease carries it.
  const repoJob = job({ id: 9, state: "running", number: null, startedAt: at(NOW - 9 * 3600_000), requestedAt: null });
  const f = one(review, ex([repoJob]));
  assert.deepEqual([f.state, f.on, f.holder], ["queued", "capacity", "job:9"]);
  assert.deepEqual([one(review, ex([repoJob], { leases: new Map([["r#1", 9]]) })).state], ["running"]);
  // G: a hold of another repo's step does not hold the item; the item's own timed hold does, also beside the repo's running job.
  const timer = { why: "x", kind: "timer" as const, until: NOW + 3600_000 };
  assert.equal(one(review, ex([], { gates: { [gateKey("opus-review", "other")]: timer } })).on, "none");
  assert.deepEqual([one(review, ex([repoJob], { gates: { [gateKey("opus-review", "r", 1)]: timer } })).on], ["timer"]);

  // H: an unstarted draft, and an unstarted PR whose CI its author must fix, are not started: nobody asked the author.
  assert.equal(one({ ...base, planState: "draft" }).label, "Not started");
  assert.equal(one({ ...base, planState: "ci-failed", wait: "x", waitKind: "contributor", waitCode: "ci-contributor" }).label, "Not started");

  // J: a timed retry names its end and is no stall; M: the gap between reviews is a timer, not another item.
  const jRow = one({ ...base, planState: "ready", wait: "x", waitKind: "system", waitCode: "followups", waitUntil: NOW + 3600_000, workflow: wf({ approved: true }) }, ex(), new Map([["r#1", { key: "queued|followups|timer||||", since: at(NOW - 40 * 60_000), label: "Working", step: "followups", head: "h1", stepSince: null }]]));
  assert.deepEqual([jRow.on, jRow.holder, jRow.flags], ["timer", `until:${at(NOW + 3600_000)}`, null]);
  const m = one({ ...base, planState: "review-stale", wait: "next review after 14:00", waitKind: "system", waitCode: "review-hold", waitUntil: NOW + 7200_000 });
  assert.deepEqual([m.state, m.on], ["queued", "timer"]);

  // N: started work whose queued job no Task Runner may take waits for the takers, with the reason, and reads Delayed past its limit.
  const noTaker = new Map([["r#1", [{ kind: "review", why: "capacity" as const, refusal: null, blocked: "no Task Runner takes r" }]]]);
  const n = one({ ...review, workflow: wf({ approvedBy: "mira", approved: true }) }, ex([job({ requestedAt: at(NOW - 3600_000) })], { lanes: noTaker }));
  assert.deepEqual([n.label, n.on, n.holder?.startsWith(TAKERS), n.detail?.includes("no Task Runner takes r")], ["Working", "capacity", true, true]);
  assert.ok(delayed(n, NOW), "started work no runner may take is late after its capacity limit");

  // K: a held PR still in a building batch is carried by the batch.
  assert.deepEqual([one({ ...base, ended: "stopped", train: true }).executor], ["car"]);

  // Waiting for the author: only with the ask posted, with no deadline; an unposted ask is ours to post.
  const asked = { ...base, workflow: wf({ waitsForAuthor: true }), wait: "the author's push", waitKind: "contributor" as const, waitCode: "author-ask" as const };
  const w = one(asked, ex([], { workflows: new Map([["r#1", view({ state: "waiting", ask: { at: at(NOW - 86_400_000), posted: true, unsent: null } })]]) }));
  assert.deepEqual([w.label, w.deadlineAt, w.since], ["Waiting for author", null, at(NOW - 86_400_000)]);
  assert.equal(one(asked, ex([], { workflows: new Map([["r#1", view({ state: "waiting", ask: { at: at(NOW), posted: false, unsent: "the pipeline is off" } })]]) })).label, "Working");
});

test("an issue's hold names the PR that implements it, and the state changes the table does not allow are counted", () => {
  const issue = { id: 3, repo: "r", number: 7, kind: "issue", prNumber: 1, state: "stopped", startedBy: "mira", approvedBy: null, takenBy: null, recAt: null, stoppedBy: "mira", stoppedAt: at(NOW), blockerParams: null } as unknown as ItemWorkflow;
  const ended = byItem([issue]);
  const held = one({ ...base, ended: "stopped" }, ex([], { ended }));
  assert.deepEqual([held.state, held.who, held.flags], ["held", "mira", null]);

  const stored = new Map([["r#1", { ...held, state: "merged", label: "Merged" }], ["r#2", { ...held, number: 2, state: "queued", label: "Working" }]]);
  const d = diffItemStatus([held, { ...held, number: 2 }], stored, at(NOW));
  assert.deepEqual(d.moves.map((x) => [x.from, x.to, x.allowed]).sort(), [["merged", "held", false], ["queued", "held", true]]);
});

test("a refused merge and a question that closed by itself are re-checked once their limit has passed, and the question that comes back pings nobody again", () => {
  const refused = (minAgo: number) => {
    const f = prFacts({ workflow: null, lastMerge: { outcome: "refused", reason: "not ready at merge time: CI pending", ci: "success", mergeable: "MERGEABLE" } });
    return decidePr({ ...f, lastMerge: { ...f.lastMerge!, at: new Date(f.now - minAgo * 60_000).toISOString() } }).actions.map((a) => a.kind);
  };
  assert.deepEqual(refused(5), [], "a refusal in the same state waits");
  assert.ok(refused(31).includes("merge"), "past the limit the merge is tried again");

  const closed = { head: "h1", waits: ["mergeable-stuck"], at: "2026-11-28T10:00:00.000Z" };
  const cause = { code: "wait", wait: "mergeable-stuck" } as const;
  assert.ok(closedUntil(closed, cause, "h1", "2026-11-28T10:10:00.000Z") !== null, "the cause that came back does not close the question again at once");
  assert.equal(closedUntil(closed, cause, "h1", new Date(Date.parse(closed.at) + CLOSED_WAIT_MS + 1).toISOString()), null, "past the limit it closes by itself again");

  // The question that comes back for that cause is the earlier one to the people asked while a notice of its chain was delivered within a day.
  const rec = { text: "GitHub does not say whether it can be merged.", parts: { fix: [], drop: [] }, merges: false, cause };
  const first = { rec, recAt: "2026-11-28T09:00:00.000Z", recHead: "h1", plan: [], closedWaits: null };
  const back = (recAt: string, text = rec.text, delivered = true) => {
    const last = closedChain(first, delivered);
    return { ...first, rec: { ...rec, text }, recAt, closedWaits: { ...closed, ...(last ? { last } : {}) } };
  };
  assert.equal(questionAt(back("2026-11-28T11:05:00.000Z")), first.recAt, "unchanged: the earlier question");
  assert.equal(questionAt(back("2026-11-28T11:05:00.000Z", "Something else.")), first.recAt, "changed within a day: still no new notice");
  assert.equal(questionAt(back("2026-11-29T09:05:00.000Z", "Something else.")), "2026-11-29T09:05:00.000Z", "changed a day later: a new notice");
  assert.equal(questionAt(back("2026-11-28T11:05:00.000Z", rec.text, false)), "2026-11-28T11:05:00.000Z", "the earlier question never reached anyone: a new notice");
  const quiet = back("2026-11-28T11:05:00.000Z");
  assert.deepEqual(closedChain(quiet, false), { at: first.recAt }, "a quiet question that closes again keeps the chain's delivered one");
  const wf = { id: 4, kind: "pr", entry: "review", state: "recommending", startedBy: "mira", approvedBy: null, takenBy: null } as const;
  assert.equal(pingDue({ ...wf, ...back("2026-11-28T11:05:00.000Z") } as unknown as ItemWorkflow, []), null, "no ping for the question that came back");
  assert.notEqual(pingDue({ ...wf, ...first } as unknown as ItemWorkflow, []), null, "the first question is pinged");
});

test("an issue nobody started that waits for its open PR is Not started while nobody started the PR, and waits for the PR once someone did", () => {
  const issue: StateInput = { ...base, number: 41, kind: "issue", hasPr: false, head: null, planState: "classified", itemState: "classified", wait: "open PR #92", waitKind: "system", waitCode: "open-pr", openPr: 92 };
  const pr: StateInput = { ...base, number: 92, planState: "not-started", wait: "a maintainer to start it", waitKind: "person", waitCode: "not-started" };
  const [i, p] = deriveAll([issue, pr], ex(), new Map(), NOW).rows;
  assert.deepEqual([p!.label, i!.label, i!.flags], ["Not started", "Not started", null]);
  assert.match(i!.detail ?? "", /r#92/, "it names the PR it waits for");
  const started = { ...pr, planState: "not-reviewed", actions: [{ kind: "review" as const }], workflow: wf(), wait: null, waitKind: null, waitCode: null };
  const [w] = deriveAll([issue, started], ex(), new Map(), NOW).rows;
  assert.deepEqual([w!.label, w!.externalRef, w!.flags], ["Working", "r#92", null]);
});
