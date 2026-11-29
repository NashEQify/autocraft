import assert from "node:assert/strict";
import { test } from "node:test";
import { cifixAt, conflictBucketOf, conflictStopOf, retriesSpent, retryOutcome } from "../src/data/changes/index.ts";
import type { CifixRow, ConflictRow } from "../src/data/changes/types.ts";
import { CallNotTaken, infraOf, pushFailure, transientError } from "../src/fixup/push-error.ts";
import { KubeError } from "../src/build/kube-api.ts";
import { WorkspaceInfraError } from "../src/build/workspaces.ts";
import { WORKSPACE_HOLD } from "../src/core/rules.ts";

const HEAD = "a".repeat(40);
const T0 = Date.parse("2026-11-28T21:20:00Z");
let id = 0;
const row = (state: string, reason: string, atMs: number): ConflictRow =>
  ({ id: ++id, repo: "app", number: 1, createdAt: new Date(atMs).toISOString(), fromHead: HEAD, toHead: null, baseSha: null, state, reason, attempt: 1, lintTask: null, ownDiff: null });
/** Buckets where the merge step does nothing more at the head: the contributor or a person settles it. */
const STUCK = ["ask", "ask-retry", "asked", "held"];
const bucket = (rows: ConflictRow[], now: number) => conflictBucketOf(rows, { head: HEAD, pushable: true, uncapped: true }, { push: true, comment: true }, now);

test("a conflict merge stops for a person only after two failures of the merge itself; failures of AutoCraft's own or GitHub's wait out a backoff", () => {
  // Two rejected pushes a minute apart (craft-libs#3410) are no tries: the merge waits, then runs again.
  const pushes = [row("retry", "GitHub rejected the push: the branch on GitHub moved since it was read", T0), row("retry", "GitHub rejected the push: the branch on GitHub moved since it was read", T0 + 60_000)];
  assert.equal(bucket(pushes, T0 + 90_000), "retry");
  assert.match(conflictStopOf(pushes, { head: HEAD, pushable: true }, T0 + 90_000) ?? "", /branch on GitHub moved/);
  assert.equal(bucket(pushes, T0 + 2 * 3600_000), "merge");
  const many = Array.from({ length: 8 }, (_, k) => row("retry", "the model gave no answer for docs/a.md", T0 + k * 3600_000));
  assert.ok(!STUCK.includes(bucket(many, T0 + 20 * 3600_000)));

  // One real failure among them is one try; a second one ends the step, and the stop names both causes.
  const real = [row("rejected", "Opus rejected the resolution of src/a.rs: drops a field", T0), row("retry", "the patch check of src/a.rs gave no answer", T0 + 60_000)];
  assert.equal(bucket(real, T0 + 4 * 3600_000), "merge");
  const twice = [...real, row("refused", "the resolution of src/a.rs adds lines that are neither side, or declares code, imports or dependencies", T0 + 5 * 3600_000)];
  assert.ok(STUCK.includes(bucket(twice, T0 + 6 * 3600_000)));
  const stop = conflictStopOf(twice, { head: HEAD, pushable: true }, T0 + 6 * 3600_000) ?? "";
  assert.match(stop, /Opus rejected/);
  assert.match(stop, /neither side/);
});

test("a push GitHub refuses for its workflow files is held with that cause, and a moved branch is tried again", () => {
  const workflows = pushFailure("To https://github.com/someone/repo.git\n ! [remote rejected] 027e8e0 -> fix/x (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs", "the branch cannot be pushed to");
  assert.equal(workflows.kind, "workflows");
  assert.match(workflows.reason, /workflow/i);
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (fetch first)\nerror: failed to push some refs", "x").kind, "retry");
  assert.equal(pushFailure(" ! [rejected] HEAD -> fix/x (stale info)", "x").kind, "superseded");
  assert.equal(pushFailure("remote: Permission to someone/repo.git denied to app.\nfatal: unable to access: The requested URL returned error: 403", "x").kind, "denied");
});

test("retries at one head end in a failed try, after three or two hours; a refusal that stays or a code error is a failed try at once", () => {
  const moved = "GitHub rejected the push: the branch on GitHub moved since it was read";
  const two = [row("retry", moved, T0), row("retry", moved, T0 + 2 * 60_000)];
  assert.equal(retriesSpent(two, HEAD, T0 + 15 * 60_000), null);
  // A stored resolution waiting between the retries keeps the series going; a third retry spends it.
  const three = [row("linting", "", T0 - 60_000), ...two, row("retry", moved, T0 + 15 * 60_000)];
  assert.ok(retriesSpent(three, HEAD, T0 + 50 * 60_000));
  // One retry long ago is spent too; a real failure after it starts the count again.
  assert.ok(retriesSpent([row("retry", moved, T0)], HEAD, T0 + 3 * 3600_000));
  assert.equal(retriesSpent([row("retry", moved, T0), row("failed", "the push failed", T0 + 3600_000)], HEAD, T0 + 3 * 3600_000), null);

  assert.equal(pushFailure("remote: Repository not found.\nfatal: repository 'https://github.com/gone/repo.git/' not found", "x").kind, "failed");
  assert.equal(pushFailure("error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413\nfatal: the remote end hung up unexpectedly", "x").kind, "failed");
  assert.equal(pushFailure("remote: Internal Server Error\nfatal: unable to access: The requested URL returned error: 502", "x").kind, "retry");
  assert.equal(transientError(new TypeError("Cannot read properties of undefined (reading 'head')")), false);
  assert.equal(transientError(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), true);
});

test("a step that fails on the infrastructure is tried again, then holds and at last stops, never asking a person; other failures stay tries", () => {
  // The layer that raised it decides, not its words: the exec connection closed, the kubelet proxy failed, a model call nobody took.
  const closed = new WorkspaceInfraError(502, "implement-checks: no helper header: the stream closed without an exit status (1006)");
  const dialing = new KubeError(500, "exec in ws-28: HTTP 500 error dialing backend: proxy error, code 502: 502 Bad Gateway");
  assert.equal(infraOf(closed), "workspace");
  assert.equal(infraOf(dialing), "workspace");
  assert.equal(infraOf(new CallNotTaken("no user-local helper took the call in time")), "service");
  // A cluster API refusal and the same words in a command's own output are no infrastructure failure.
  assert.equal(infraOf(new KubeError(404, "exec in ws-28: pods \"ws-28\" not found")), null);
  assert.equal(infraOf(new Error("the stream closed without an exit status (1006)")), null);

  const tries = [row("retry", closed.message, T0), row("retry", dialing.message, T0 + 2 * 60_000), row("retry", closed.message, T0 + 12 * 60_000)];
  const at = T0 + 45 * 60_000;
  assert.equal(retryOutcome(tries, HEAD, at, "the model gave no answer", null).state, "failed");
  const hold = retryOutcome(tries, HEAD, at, closed.message, "workspace");
  assert.ok(hold.held && hold.reason.startsWith(WORKSPACE_HOLD));
  const held = [...tries, row(hold.state, hold.reason, at)];
  assert.equal(bucket(held, at + 60_000), "infra");
  // A workspace that gets ready releases it (the row keeps its reason), or it ends by itself after its backoff.
  assert.equal(bucket([...tries, { ...held.at(-1)!, state: "released" }], at + 6 * 60_000), "merge");
  assert.equal(bucket(held, at + 2 * 3600_000), "merge");

  // Six holds at the head, and the next infrastructure failure is a stop that only a release or a new head ends.
  const six = [...tries, ...Array.from({ length: 6 }, (_, k) => row("released", hold.reason, at + k * 3600_000))];
  const stop = retryOutcome(six, HEAD, at + 7 * 3600_000, dialing.message, "workspace");
  assert.match(stop.reason, /^the infrastructure failed for \d+ h at this head/);
  const stopped = [...six, row(stop.state, stop.reason, at + 7 * 3600_000)];
  assert.equal(bucket(stopped, at + 30 * 3600_000), "infra-stop");
  assert.ok(!STUCK.includes(bucket(stopped, at + 30 * 3600_000)));

  // The CI fix keeps the same series in its own rows: a retry and a hold are no tries.
  const ci = (state: string, reason: string, atMs: number): CifixRow =>
    ({ id: ++id, repo: "app", number: 1, createdAt: new Date(atMs).toISOString(), head: HEAD, toHead: null, kind: "code", state, reason, files: [], attempt: 1, taskId: null, lintTask: null, runs: null });
  const ciRows = [ci("retry", closed.message, T0), ci("retry", closed.message, T0 + 2 * 60_000), ci("retry", closed.message, T0 + 12 * 60_000), ci("retry", hold.reason, at)];
  const facts = cifixAt(ciRows, HEAD, at + 60_000, new Map());
  assert.ok(facts.infraHold && facts.tries === 0);
});
