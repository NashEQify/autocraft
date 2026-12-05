// The grooming of AutoCraft's own issues: an issue AutoCraft filed is closed once a pull request merged into the default branch
// (or a commit the default branch contains) did the work, as the confirm call judges with evidence in the checkout; a reference
// that did not land, and an issue a person opened, are never looked at; a partly verdict comments once per new reference.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { writeSetting } from "../src/data/control/index.ts";
import type { Exec } from "../src/github/git.ts";
import type { GhRead } from "../src/groom/candidates.ts";
import { runGroom, type GroomDeps } from "../src/groom/index.ts";
import type { GroomInput, GroomReply } from "../src/groom/prompt.ts";
import type { Querier } from "../src/mirror.ts";
import { OPERATOR, T0, T1, tmpdir, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const APP = "autocraft-app";
const NOW = new Date("2026-02-01T00:00:00.000Z");
const SHA_ON = "a".repeat(40), SHA_OFF = "b".repeat(40);

async function setup(): Promise<World> {
  const w = current = await (await world()).repo();
  await writeSetting(w.db, "app_slugs", JSON.stringify([APP]));
  return w;
}

async function issue(w: World, n: number, o: { author?: string } = {}): Promise<void> {
  await w.db.prepare("INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at) VALUES ('app', ?, 'issue', 'OPEN', ?, ?, ?, ?, ?)")
    .run(n, `Follow-up ${n}`, `Make row() return None for an empty table (${n}).`, o.author ?? APP, T0, T0);
}

async function pr(w: World, n: number, o: { state: "OPEN" | "MERGED"; closes?: number[]; body?: string; mergedAt?: string; base?: string }): Promise<void> {
  await w.db.prepare(`INSERT INTO items (repo, number, kind, state, title, body, author, created_at, updated_at, merged_at, base_ref, closing_issues, head_oid)
    VALUES ('app', ?, 'pr', ?, ?, ?, 'regular', ?, ?, ?, ?, ?, ?)`)
    .run(n, o.state, `PR ${n}`, o.body ?? "", T1, T1, o.state === "MERGED" ? (o.mergedAt ?? T1) : null, o.base ?? "main", JSON.stringify(o.closes ?? []), `sha${n}`);
}

function checkout(): string {
  const dir = tmpdir("groom-checkout");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/table.rs"), Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n");
  return dir;
}

type Fake = { deps: GroomDeps; asked: GroomInput[]; comments: { number: number; body: string }[] };

function fake(w: World, reply: (input: GroomInput) => GroomReply, o: { querier?: Querier; gh?: GhRead } = {}): Fake {
  const asked: GroomInput[] = [], comments: { number: number; body: string }[] = [];
  const exec: Exec = async (_cmd, args, opts) => {
    if (args[0] === "issue" && args[1] === "comment") {
      comments.push({ number: Number(args[2]), body: String((opts as { input?: string } | undefined)?.input ?? "") });
      return { code: 0, stdout: `https://github.com/storytold/app/issues/${args[2]}#issuecomment-1\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const dir = checkout();
  return {
    asked, comments,
    deps: {
      now: () => NOW, querier: o.querier ?? w.gh.querier, exec,
      gh: o.gh ?? (async () => ({ code: 1, out: "", err: "no reads" })),
      diffOf: async () => ({ ok: true, text: "diff --git a/src/table.rs b/src/table.rs\n" }),
      checkout: async () => dir,
      confirm: async (input) => { asked.push(input); return { value: reply(input), model: "claude-sonnet" }; },
    },
  };
}

const DONE: GroomReply = { verdict: "done", evidence: [{ path: "src/table.rs", line: 12, change: "row() returns None for an empty table" }], missing: [] };
const run = (w: World, f: Fake, sweep = false) => runGroom(w.db, { repo: "app", sweep, by: { operator: OPERATOR } }, () => {}, f.deps);
const closes = async (w: World) => (await w.rows("SELECT target, details FROM audit WHERE action = 'act-close' ORDER BY rowid"))
  .map((r) => ({ target: r.target, ...(JSON.parse(String(r.details)) as { reason?: string }) }));

test("a merged reference with a done verdict closes the issue; an issue only an open PR names is left alone", async () => {
  const w = await setup();
  await issue(w, 5);
  await issue(w, 6);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  await pr(w, 21, { state: "OPEN", closes: [6] });
  const f = fake(w, () => DONE);

  const s = await run(w, f);
  assert.deepEqual(f.asked.map((i) => i.ref), ["app#5"], "only the issue with a merged reference goes to the model");
  assert.deepEqual(f.asked[0]!.references.map((r) => r.ref), ["#20"]);
  assert.deepEqual(f.comments.map((c) => c.number), [5]);
  assert.match(f.comments[0]!.body, /#20/);
  assert.match(f.comments[0]!.body, /src\/table\.rs:12/);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5]);
  assert.deepEqual((await closes(w)).map((c) => [c.target, c.reason]), [["app#5", "COMPLETED"]]);
  assert.equal(s.closed, 1);

  // A second run neither asks nor writes again.
  await run(w, f);
  assert.equal(f.asked.length, 1);
  assert.equal(f.comments.length, 1);
  assert.equal(w.gh.writesOf("close").length, 1);
});

test("a done verdict whose evidence names a line the checkout lacks counts as no answer and writes nothing", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Fixes #5" });
  const f = fake(w, () => ({ ...DONE, evidence: [{ path: "src/table.rs", line: 500, change: "made up" }] }));

  const s = await run(w, f);
  assert.equal(s.noAnswer, 1);
  assert.deepEqual(f.comments, []);
  assert.deepEqual(w.gh.writesOf("close"), []);
});

test("partly comments what is missing once per new reference; a new merged reference asks again with every reference", async () => {
  const w = await setup();
  await issue(w, 5);
  await pr(w, 20, { state: "MERGED", body: "Part of #5" });
  const f = fake(w, () => ({ verdict: "partly", evidence: DONE.evidence, missing: ["A test of row() on an empty table"] }));

  await run(w, f);
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0]!.body, /A test of row\(\) on an empty table/);
  assert.deepEqual(w.gh.writesOf("close"), []);

  await run(w, f);
  assert.equal(f.asked.length, 1, "no new reference: not asked again");
  assert.equal(f.comments.length, 1, "no new reference: no second comment");

  await pr(w, 22, { state: "MERGED", closes: [5], mergedAt: "2026-01-03T00:00:00Z" });
  await run(w, f);
  assert.equal(f.asked.length, 2);
  assert.deepEqual(f.asked[1]!.references.map((r) => r.ref).sort(), ["#20", "#22"]);
  assert.equal(f.comments.length, 2);
});

test("an issue a person opened is never a candidate, nor is a merge into another branch", async () => {
  const w = await setup();
  await issue(w, 5, { author: "someone" });
  await issue(w, 6);
  await pr(w, 20, { state: "MERGED", closes: [5] });
  await pr(w, 21, { state: "MERGED", closes: [6], base: "release" });
  const f = fake(w, () => DONE);

  const s = await run(w, f);
  assert.equal(s.candidates, 0);
  assert.deepEqual(f.asked, []);
  assert.deepEqual(w.gh.writes, []);
});

test("on the sweep, a timeline commit the default branch contains is a reference; one off the default branch is not", async () => {
  const w = await setup();
  await issue(w, 5);
  await issue(w, 6);
  const node = (sha: string) => ({ createdAt: T1, isCrossRepository: false, commit: { oid: sha, messageHeadline: `commit ${sha.slice(0, 4)}`, associatedPullRequests: { nodes: [] } } });
  const querier: Querier = {
    spent: 0, remaining: 5000,
    query: async (q, v) => (q.includes("timelineItems")
      ? { repository: { i5: { timelineItems: { nodes: [node(SHA_ON)] } }, i6: { timelineItems: { nodes: [node(SHA_OFF)] } } } }
      : w.gh.querier.query(q, v)),
  };
  const compared: string[] = [];
  const gh: GhRead = async (args) => {
    const sha = /\.\.\.([0-9a-f]{40})$/.exec(args[1] ?? "")?.[1] ?? "";
    compared.push(sha);
    return { code: 0, out: sha === SHA_ON ? "behind\n" : "diverged\n", err: "" };
  };
  const f = fake(w, () => DONE, { querier, gh });

  const s = await run(w, f, true);
  assert.ok(s.swept);
  assert.deepEqual(compared.sort(), [SHA_ON, SHA_OFF].sort());
  assert.deepEqual(f.asked.map((i) => [i.ref, i.references.map((r) => r.ref)]), [["app#5", [SHA_ON]]]);
  assert.deepEqual(w.gh.writesOf("close").map((x) => x.number), [5]);
});
