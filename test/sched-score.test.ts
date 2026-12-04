// The scheduler's score: a band always beats the ones below it; in a band, a lighter task that has waited passes a fresh heavier
// one once its aging makes up the weight, and at equal weight the cheaper task goes first; strict people-first keeps a person's
// work ahead of automatic work in its band.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SCORE_CTX, score, type ScoreCtx, type ScoreInput } from "../src/sched/score.ts";
import { ANY_REPO, AUTO_MIN_BUILDS, estimateKey, type EstimateRow } from "../src/data/sched/index.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const HOUR = 3600_000;
const ctx: ScoreCtx = { ...DEFAULT_SCORE_CTX, tauMs: HOUR };
const input = (o: Partial<ScoreInput> = {}): ScoreInput => ({
  repo: "app", kind: "fix", band: 0, stage: "started-pr", weight: 5, level: null, size: null, person: false, kept: false, since: NOW, ...o,
});
const at = (o: Partial<ScoreInput>, c: ScoreCtx = ctx): number => score(input(o), c, NOW);

test("a higher band beats any weight and any wait in the band below", () => {
  assert.ok(at({ band: 1, weight: 1 }) > at({ band: 0, weight: 10, since: NOW - 24 * HOUR, stage: "approved-push" }));
  assert.ok(at({ band: 2, weight: 1 }) > at({ band: 1, weight: 10, since: NOW - 24 * HOUR }));
});

test("a weight-2 task passes a fresh weight-10 task of the same stage and cost after (10/2 - 1) τ", () => {
  const fresh = at({ weight: 10 });
  const bound = (10 / 2 - 1) * ctx.tauMs;
  assert.ok(at({ weight: 2, since: NOW - bound + 60_000 }) < fresh, "just before the bound it is still behind");
  assert.ok(at({ weight: 2, since: NOW - bound - 60_000 }) > fresh, "just past the bound it is ahead");
  // τ is the setting's: with twice the τ it takes twice as long.
  const slow = { ...ctx, tauMs: 2 * HOUR };
  assert.ok(at({ weight: 2, since: NOW - bound - 60_000 }, slow) < at({ weight: 10 }, slow));
});

test("at equal weight the cheaper task wins: fewer remaining stages, a kept workspace, or a smaller size", () => {
  const row = (stage: string, resource: EstimateRow["resource"], p50: number): EstimateRow =>
    ({ resource, repo: ANY_REPO, kind: "fix", stage, n: AUTO_MIN_BUILDS, p50, p90: p50, cpuMillicores: null, memoryBytes: null });
  // Seeding is the scarce part here: a workspace pool of one slot.
  const rows = [row("seed", "workspace", 30 * 60_000), row("session", "workspace", 10 * 60_000)];
  const c: ScoreCtx = { ...ctx, estimates: new Map(rows.map((r) => [estimateKey(r), r])), units: { workspace: 1, inference: 100, build: 100 } };
  assert.ok(at({ kept: true }, c) > at({ kept: false }, c), "a kept volume drops the seeding cost");
  assert.ok(at({ from: "push-check" }, c) > at({}, c), "a task past its workspace stages needs less");
  assert.ok(at({ size: "S", kept: true }, c) > at({ size: "XL", kept: true }, c), "a smaller item's session costs less");
  // Merge odds and urgency count as weight does.
  assert.ok(at({ stage: "approved-push" }) > at({ stage: "unstarted-pr" }));
  assert.ok(at({ level: 4 }) > at({ level: null }) && at({ level: null }) > at({ level: 0 }));
});

test("strict people-first puts a person's lighter task ahead of heavier automatic work in its band, and only there", () => {
  const strict = { ...ctx, strict: true };
  const theirs = { person: true, weight: 2 }, automatic = { person: false, weight: 10, since: NOW - 48 * HOUR };
  assert.ok(at(theirs, strict) > at(automatic, strict));
  assert.ok(at(theirs, ctx) < at(automatic, ctx), "off, weight and waiting order them together");
  assert.ok(at({ ...automatic, band: 1 }, strict) > at({ ...theirs, band: 0 }, strict), "the band still comes first");
});
