// Model replies and GitHub payloads at the point where our code reads them: what is kept, what is dropped, and which
// replies count as no reply at all.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseAreaReply } from "../src/areas/parse.ts";
import { parsePairReply } from "../src/dupes/pair.ts";
import { parseIssueComparison, parsePrComparison } from "../src/dupes/group.ts";
import { parseVerdicts } from "../src/mainfix/index.ts";
import { parseCheck } from "../src/patchcheck/index.ts";
import { parseFindings } from "../src/postmerge/parse.ts";
import { parseHaikuImpacts } from "../src/priority/score.ts";
import { parseChecks } from "../src/review/checks.ts";
import { reviewFollowUps, verdictToAct } from "../src/core/review-blocking.ts";
import { lintOpusReply, MAX_DOUBTS, parseOpusReply } from "../src/review/opus-parse.ts";
import { lintPremerge, parsePremerge } from "../src/premerge/parse.ts";
import { parseGateCall } from "../src/worker/gate.ts";

const fence = (o: unknown) => "Here is my answer.\n```json\n" + JSON.stringify(o) + "\n```\n";

describe("model replies", () => {

  test("main-fix verdicts: a check the reply leaves out or mislabels is code; a reply without checks is no reply", () => {
    const v = parseVerdicts(fence({ checks: [{ check: "lint", verdict: "flaky", reason: "timeout" }, { check: "test", verdict: "banana" }] }), ["lint", "test", "build"])!;
    assert.deepEqual(v.map((x) => [x.check, x.verdict]), [["lint", "flaky"], ["test", "code"], ["build", "code"]]);
    assert.equal(parseVerdicts("nothing", ["lint"]), null);
    assert.equal(parseVerdicts(fence({ other: 1 }), ["lint"]), null);
  });

  test("duplicate pair answers: one per asked pair, unknown verdicts and refs dropped, the rest listed as missing", () => {
    const text = fence([
      { ref: "app#1~2", verdict: "duplicate", reason: "same fix" },
      { ref: "app#1~2", verdict: "distinct", reason: "again" },
      { ref: "app#3~4", verdict: "maybe", reason: "?" },
      { ref: "app#9~9", verdict: "distinct", reason: "not asked" },
    ]);
    const r = parsePairReply(text, ["app#1~2", "app#3~4"]);
    assert.deepEqual(r.answers.map((a) => [a.ref, a.verdict]), [["app#1~2", "duplicate"]]);
    assert.deepEqual(r.missing, ["app#3~4"]);
  });

  test("PR group comparison: keep must be asked, every other PR needs a duplicate flag", () => {
    const ok = { keep: 1, reason: "best tested", summary: "Both add the filter.", why: "It has tests.", others: [{ number: 2, duplicate: true, better: ["a docs line"], carry: [] }] };
    const r = parsePrComparison(fence(ok), [1, 2])!;
    assert.equal(r.keep, 1);
    assert.deepEqual(r.others.map((o) => [o.number, o.duplicate]), [[2, true]]);
    assert.equal(parsePrComparison(fence({ ...ok, keep: 7 }), [1, 2]), null);
    assert.equal(parsePrComparison(fence({ ...ok, others: [] }), [1, 2]), null);
    assert.equal(parsePrComparison(fence({ ...ok, others: [{ number: 2 }] }), [1, 2]), null);
  });

  test("issue group comparison keeps what each other issue adds", () => {
    const r = parseIssueComparison(fence({ keep: 4, reason: "first report", summary: "Same crash.", why: "It is oldest.", others: [{ number: 5, adds: ["a stack trace"] }] }), [4, 5])!;
    assert.deepEqual(r.others, [{ number: 5, adds: ["a stack trace"] }]);
  });

  test("area answers: names match case-insensitively, 'none of these' is null, unknown names are missing", () => {
    const areas = [{ name: "Filters", description: "" }, { name: "Export", description: "" }];
    const r = parseAreaReply(fence([{ ref: "a#1", area: "filters" }, { ref: "a#2", area: "none of these" }, { ref: "a#3", area: "Nope" }]), ["a#1", "a#2", "a#3"], areas);
    assert.equal(r.answers.get("a#1"), "Filters");
    assert.equal(r.answers.get("a#2"), null);
    assert.deepEqual(r.missing, ["a#3"]);
  });

  test("priority answers keep only known levels, once per ref", () => {
    const r = parseHaikuImpacts(fence([{ ref: "a#1", impact: "P1", reason: "crash" }, { ref: "a#1", impact: "P4" }, { ref: "a#2", impact: "urgent" }]), ["a#1", "a#2"]);
    assert.deepEqual(r.answers.map((a) => [a.ref, a.impact]), [["a#1", "P1"]]);
    assert.deepEqual(r.missing, ["a#2"]);
  });


  test("Opus review: only a code-wrong claim blocks a take; unknown impact or no claims list is a doubt, not a question", () => {
    const take = { ref: "app#1", verdict: "take", decision: null, doubts: [], reason: "fine", fixes: [], summary: "Adds a filter.", why: "It is correct." };
    const bad = { claim: "drop matches Place", status: "contradicted", evidence: "src/a.rs:10 lacks encloses_area", impact: "code-wrong" };
    const run = (o: object, body = "body") => parseOpusReply(fence({ ...take, ...o }), "app#1", true, new Set(), false, [], body)!;
    assert.equal(run({ claims: [{ claim: "x", status: "verified", evidence: "src/a.rs:10 same" }] }).sure, true);
    const held = run({ claims: [bad] });
    assert.equal(held.verdict, "hold");
    assert.match(held.reason, /^Claim shows wrong code/);
    const fixed = run({ claims: [{ ...bad, fix: { file: "src/a.rs", change: "add the encloses_area test" } }] });
    assert.equal(fixed.verdict, "take-fix");
    // The claim's fix blocks the merge even of an approved PR: the PR does not do what it says.
    assert.deepEqual(fixed.fixes.map((f) => [f.file, f.change, f.blocking?.class]), [["src/a.rs", "add the encloses_area test", "off-purpose"]]);
    const stale = run({ claims: [{ ...bad, impact: "description-only" }] });
    assert.deepEqual([stale.verdict, stale.sure], ["take", true], "a stale description does not block");
    const doubted = (r: ReturnType<typeof run>) => [r.verdict, r.sure, (r.doubts ?? []).length > 0];
    assert.deepEqual(doubted(run({ claims: [{ ...bad, impact: "unknown" }] })), ["take", true, true]);
    assert.deepEqual(doubted(run({ claims: [{ ...bad, impact: undefined }] })), ["take", true, true], "no impact counts as unknown");
    assert.deepEqual(doubted(run({ claims: [{ claim: "x", status: "verified", evidence: "it just works" }] })), ["take", true, true], "verified without file:line is unverified, impact unknown");
    assert.deepEqual(doubted(run({ claims: [{ ...bad, impact: "description-only", evidence: "nowhere in particular" }] })), ["take", true, true], "no path:line, so impact unknown");
    assert.deepEqual(doubted(run({})), ["take", true, true], "no claims list with a body");
    assert.deepEqual(doubted(parseOpusReply(fence(take), "app#1")!), ["take", true, false], "no body, nothing to claim");
  });

  test("Opus review: an unsettled doubt stays sure and is filed as a follow-up, a blocking doubt holds, only a decision is unsure", () => {
    const take = { ref: "app#1", verdict: "take", reason: "fine", fixes: [], summary: "Adds a filter.", why: "It is correct.", claims: [], decision: null, doubts: [] };
    const doubt = { doubt: "whether the Windows path still builds", tried: "cargo build on linux only", blocking: { class: null, why: "fails on main too" } };
    const run = (o: object) => parseOpusReply(fence({ ...take, ...o }), "app#1", true, new Set(), false, [], "body")!;
    const doubted = run({ doubts: [doubt] });
    assert.deepEqual([doubted.verdict, doubted.sure, doubted.decision], ["take", true, null], "a doubt asks nobody");
    assert.ok(doubted.risks.some((r) => r.includes("Windows path")), "the doubt is a risk");
    assert.deepEqual(reviewFollowUps({ ...doubted, hold: null }, undefined).doubts.map((d) => d.doubt), [doubt.doubt], "and a follow-up once the PR goes on");
    const regression = run({ doubts: [{ ...doubt, blocking: { class: "regression", why: "the build may break" } }] });
    assert.deepEqual([regression.verdict, regression.workflow?.hold?.class], ["hold", "regression"], "a blocking doubt takes the blocking path");
    const asks = run({ decision: { kind: "scope", question: "Do we want 16-bit export?", options: ["keep it", "close it"] } });
    assert.deepEqual([asks.verdict, asks.sure, asks.decision?.question], ["take", false, "Do we want 16-bit export?"]);
  });

  test("reviews: a reply that leaves out decision or doubts, or says sure false with no decision, is a lint problem and then no review, never a sure one", () => {
    const opus = { ref: "app#1", verdict: "take", reason: "fine", fixes: [], summary: "Adds a filter.", why: "It is correct.", claims: [] };
    const pm = { ref: "app#1", findings: [], searched: "callers", claims: [] };
    for (const gap of [{}, { decision: null }, { doubts: [] }, { decision: null, doubts: [], sure: false }]) {
      assert.equal(parseOpusReply(fence({ ...opus, ...gap }), "app#1"), null);
      assert.ok(lintOpusReply(fence({ ...opus, ...gap }), "app#1")!.some((p) => p.field === "decision" || p.field === "doubts"), "the fix turn is asked for it");
      assert.equal(parsePremerge(fence({ ...pm, ...gap }), "app#1"), null);
      assert.ok(lintPremerge(fence({ ...pm, ...gap }), "app#1")!.some((p) => p.field === "decision" || p.field === "doubts"));
    }
    assert.equal(parseOpusReply(fence({ ...opus, decision: null, doubts: [] }), "app#1")?.sure, true);
  });

  test("reviews: a doubt with a missing or misspelled class blocks, and the cut keeps blocking doubts", () => {
    const opus = { ref: "app#1", verdict: "take", reason: "fine", fixes: [], summary: "Adds a filter.", why: "It is correct.", claims: [], decision: null };
    const risk = (i: number) => ({ doubt: `minor question ${i}`, tried: "read it", blocking: { class: null, why: "harmless" } });
    const bad = { doubt: "whether saving still works", tried: "read it", blocking: { class: "regresion", why: "saving may break" } };
    const doubts = [...Array.from({ length: MAX_DOUBTS }, (_, i) => risk(i)), bad];
    const r = parseOpusReply(fence({ ...opus, doubts }), "app#1")!;
    assert.equal(r.verdict, "hold", "a take with an unclassed doubt past the cut holds");
    assert.ok(!(r.doubts ?? []).some((d) => d.doubt === bad.doubt), "and it is not filed as a follow-up");
    assert.ok(lintOpusReply(fence({ ...opus, doubts }), "app#1")!.some((p) => p.field === `doubts[${MAX_DOUBTS}].blocking`));
    const pm = parsePremerge(fence({ ref: "app#1", findings: [], searched: "callers", claims: [], decision: null, doubts: [{ ...bad, blocking: undefined }] }), "app#1")!;
    assert.deepEqual([pm.findings.length, pm.findings[0]?.severity, pm.findings[0]?.blocking, pm.doubts.length], [1, "defect", undefined, 0]);
  });

  test("Opus review: a code-incomplete claim's fix does not stop a PR approved for merge; without a fix it is a note", () => {
    const take = { ref: "app#1", verdict: "take", decision: null, doubts: [], reason: "fine", fixes: [], summary: "Adds a filter.", why: "It is correct." };
    const part = { claim: "documents open in request order", status: "contradicted", evidence: "src/open.rs:88 orders the queue; src/panel.rs:20 opens at once", impact: "code-incomplete" };
    const run = (o: object) => parseOpusReply(fence({ ...take, ...o }), "app#1", true, new Set(), false, [], "body")!;
    const r = run({ claims: [{ ...part, fix: { file: "src/panel.rs", change: "queue the open" } }] });
    assert.deepEqual([r.verdict, r.sure, r.fixes.map((f) => f.blocking?.class)], ["take-fix", true, [null]]);
    assert.equal(verdictToAct(r.verdict, r.fixes, [], true), "take", "approved: filed as a follow-up, not made");
    assert.equal(verdictToAct(r.verdict, r.fixes, [], false), "take-fix", "not approved: made like any fix");
    const rec = run({ claims: [{ ...part, fix: { file: "src/panel.rs", change: "queue the open" } }], recommendation: { text: "Merge it.", merge: true } });
    assert.equal(rec.workflow?.recommendation?.merge, true, "the model's recommendation stays");
    const bare = run({ claims: [part] });
    assert.deepEqual([bare.verdict, bare.sure], ["take", true]);
  });

  test("Opus review: the ref must match, take-fix needs a fix, a one-element array is read", () => {
    const rv = { ref: "app#1", verdict: "take-fix", decision: null, doubts: [], reason: "one small fix", fixes: [{ file: "src/a.rs", change: "rename a to b" }], summary: "Adds a filter.", why: "It is correct." };
    assert.equal(parseOpusReply(fence(rv), "app#1")?.fixes.length, 1);
    assert.equal(parseOpusReply(fence([rv]), "app#1")?.verdict, "take-fix");
    assert.equal(parseOpusReply(fence(rv), "app#2"), null);
    assert.equal(parseOpusReply(fence({ ...rv, fixes: [] }), "app#1"), null);
    assert.equal(parseOpusReply(fence({ ...rv, verdict: "maybe" }), "app#1"), null);
    assert.equal(parseOpusReply(fence({ ...rv, decision: { kind: "scope", options: ["a", "b"] } }), "app#1"), null, "a decision without a question is no review, not a sure one");
  });

  test("post-merge findings: entries without severity, title or body are dropped; no findings array is no reply", () => {
    const r = parseFindings(fence({ findings: [{ severity: "defect", title: "Off by one", body: "An empty list panics.", file: "src/a.rs", line: 3 }, { severity: "bad", title: "x", body: "y" }, { severity: "minor", title: "", body: "y" }] }))!;
    assert.equal(r.length, 1);
    assert.deepEqual([r[0]!.file, r[0]!.line], ["src/a.rs", 3]);
    assert.equal(parseFindings(fence({ nothing: true })), null);
  });

  test("patch check: approve and reject parse; a reject needs a reason; other text is an error", () => {
    assert.deepEqual(parseCheck(fence({ verdict: "approve", reasons: "fine", problems: [] })), { ok: true, check: { verdict: "approve", reasons: "fine", problems: [] } });
    assert.equal(parseCheck(fence({ verdict: "reject", reasons: "" })).ok, false);
    assert.equal(parseCheck(fence({ verdict: "shrug", reasons: "x" })).ok, false);
    assert.equal(parseCheck("looks fine to me").ok, false);
  });
});

describe("GitHub payloads", () => {
  const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({ __typename: "CheckRun", name, status, conclusion });
  const node = (number: number, contexts: object[], extra: object = {}): never => ({
    number, state: "OPEN", isDraft: false, headRefOid: `sha${number}`, mergeable: "MERGEABLE", maintainerCanModify: true, isCrossRepository: false,
    commits: { nodes: [{ commit: { oid: `sha${number}`, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: contexts } } } }] }, ...extra,
  }) as never;

  test("checks query result: states roll up, null PRs are skipped, a PR without a rollup has no checks", () => {
    const rows = parseChecks("app", {
      pr1: node(1, [run("gate / test", "SUCCESS"), run("lint", "SKIPPED"), { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" }]),
      pr2: node(2, [run("gate / test", "FAILURE")]),
      pr3: node(3, [run("gate / test", null, "IN_PROGRESS")]),
      pr4: null,
      pr5: node(5, [], { commits: { nodes: [{ commit: { oid: "sha5" } }] } }),
    });
    assert.deepEqual(rows.map((r) => [r.number, r.overall]), [[1, "success"], [2, "failure"], [3, "pending"], [5, "none"]]);
    assert.deepEqual(rows[0]!.checks.map((c) => [c.name, c.state]), [["gate / test", "success"], ["lint", "skipped"], ["ci/legacy", "success"]]);
    assert.equal(rows[0]!.head_oid, "sha1");
    assert.equal(rows[0]!.maintainer_can_modify, true);
  });

  test("a fork PR's workflow run suites are read with their run ids", () => {
    const suite = { status: "COMPLETED", conclusion: "ACTION_REQUIRED", workflowRun: { databaseId: 77, event: "PULL_REQUEST", workflow: { name: "CI" } } };
    const fork = node(1, [], { isCrossRepository: true, commits: { nodes: [{ commit: { oid: "sha1", checkSuites: { nodes: [suite] } } }] } });
    const [row] = parseChecks("app", { pr1: fork });
    assert.equal(row!.cross_repo, true);
    assert.deepEqual(row!.suites?.map((s) => [s.id, s.event, s.conclusion]), [[77, "pull_request", "ACTION_REQUIRED"]]);
  });

  test("the gate call of a CI workflow: its ref and inputs; a workflow without the gate has none", () => {
    const yml = ["name: CI", "on: [pull_request]", "jobs:", "  gate:", "    uses: storytold/craft-common-actions/.github/workflows/gate.yml@v3", "    with:", "      test-args: \"--workspace\"", "      os: ubuntu-latest", ""].join("\n");
    assert.deepEqual(parseGateCall(yml), { ref: "v3", with: { "test-args": "--workspace", os: "ubuntu-latest" } });
    assert.equal(parseGateCall("name: CI\njobs:\n  build:\n    runs-on: ubuntu-latest\n"), null);
  });
});
