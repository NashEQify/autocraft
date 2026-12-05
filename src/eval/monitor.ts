// The monitor (`autocraft monitor`, MCP `monitor`, the Overview's Monitor block): what is wrong right now and where, ranked by impact,
// with no model call. It runs every detector (detectAll: the hourly eval's and its own) over the records as they are now, so the
// eval and the report read one set of findings; it reads the stored eval causes only for when a cause was first seen.
import type { Db } from "../db/index.ts";
import { loadEvalCauses, loadEvalFacts, loadMonitorFacts, type EvalEvidence, type EvalFacts, type MonitorFacts } from "../data/eval/index.ts";
import type { MonitorEvidence, MonitorFinding, MonitorTrain } from "../dash/api/v2/shapes.ts";
import { itemPath } from "../../web/src/lib/links.ts";
import { DETECTOR_RULES, dur, HOUR, type Detector, type Group, type HealthCheck, type RunnerWaitFact } from "./detect.ts";
import { detectAll } from "./detect-monitor.ts";

/** Where the detectors' inputs beside the stored rows come from: the health checks and the tasks that wait for a Task Runner. */
export type MonitorSources = {
  checks: (db: Db, nowMs: number) => Promise<HealthCheck[]>;
  /** The queued item tasks that wait for a Task Runner, with each login's answer (src/runner/why-queued.ts runnerWaitsNow); absent: none read. */
  runnerWaits?: (db: Db, nowMs: number) => Promise<RunnerWaitFact[]>;
  runnerFreshMs: number;
};

/** The service's own sources: the computed health checks and the runner waits, as the hourly eval reads them. */
export async function defaultSources(): Promise<MonitorSources> {
  const { STATUS_FRESH_MS } = await import("../remote/helpers.ts");
  return {
    runnerFreshMs: STATUS_FRESH_MS,
    checks: async (db, nowMs) => {
      const { computeChecks } = await import("../health-checks.ts");
      return (await computeChecks(db, nowMs, true)).map((c) => ({ id: c.group ?? c.id, state: c.state, brief: c.text, since: c.since }));
    },
    runnerWaits: async (db, nowMs) => {
      const [{ runnerWaitsNow }, { reasonText }] = await Promise.all([import("../runner/why-queued.ts"), import("../runner/core-route.ts")]);
      // The note may go into a filed issue: the answer without the runners' own labels.
      return (await runnerWaitsNow(db, nowMs)).map((w) => ({ ...w, reasons: w.reasons.map((r) => ({ ...r, text: reasonText(r, { runners: false }) })) }));
    },
  };
}

/** Every detector's groups at `nowMs`, with the facts they read. A health check or runner wait read that fails is logged and left out. */
export async function detectNow(db: Db, s: MonitorSources, nowMs: number, log: (l: string) => void = () => {}): Promise<{ groups: Group[]; facts: EvalFacts; monitor: MonitorFacts }> {
  const [facts, monitor, checks, runnerWaits] = await Promise.all([
    loadEvalFacts(db, { sinceMs: nowMs - 24 * HOUR, mergedSinceMs: nowMs - 7 * 24 * HOUR, buildsSinceMs: nowMs - 7 * 24 * HOUR }),
    loadMonitorFacts(db, { nowMs }),
    s.checks(db, nowMs).catch((e: unknown) => { log(`eval: health checks not read: ${String((e as Error).message ?? e).slice(0, 200)}`); return [] as HealthCheck[]; }),
    (s.runnerWaits?.(db, nowMs) ?? Promise.resolve([])).catch((e: unknown) => { log(`eval: runner waits not read: ${String((e as Error).message ?? e).slice(0, 200)}`); return [] as RunnerWaitFact[]; }),
  ]);
  return { groups: detectAll({ facts, checks, nowMs, runnerFreshMs: s.runnerFreshMs, runnerWaits, monitor }), facts, monitor };
}

type Ref = { repo: string; number: number };
const refKey = (r: Ref): string => `${r.repo}#${r.number}`;
const trainPath = (repo: string): string => `/merge-train?repo=${encodeURIComponent(repo)}`;
const EVIDENCE_SHOWN = 10;
const BLOCKED_SHOWN = 50;

/** The dashboard page of one piece of evidence, by its id's kind. */
function linkOf(e: EvalEvidence): string | null {
  const kind = e.id.slice(0, e.id.indexOf(":"));
  if (e.ref && ["item", "run", "question", "task"].includes(kind)) return itemPath(e.ref.repo, e.ref.number);
  if (kind === "car") return e.repo ? trainPath(e.repo) : "/merge-train";
  if (kind === "job") return "/pipeline";
  if (kind === "call" || kind === "agent-run") return "/agents";
  if (kind === "build") return "/tasks";
  return e.ref ? itemPath(e.ref.repo, e.ref.number) : null;
}

/** A finding before folding, with what folding reads. */
type Ranked = MonitorFinding & { all: Set<string>; marks: Set<string>; causes: string[] };

export type MonitorOptions = {
  nowMs: number;
  /** The repos the reader sees. */
  repos: readonly string[];
  /** Only this repo (it must be one of `repos`); findings tied to no repo are left out then. */
  repo?: string | null;
  /** Only findings last seen at or after this time. */
  sinceMs?: number | null;
  /** Operators and maintainers: findings tied to no repo (rates, health) are shown to them only. */
  staff: boolean;
  sources?: MonitorSources;
};

/**
 * The current problems the reader may see, ranked by impact (items blocked × hours, a finding's folded ones counted), each finding
 * another causes folded under it: its `causes` name the other's key or marks (asks after a failing step, a drought behind a stalled
 * car), or, with no named cause, every item it blocks is among the items a higher-ranked one blocks. With each repo's train line.
 */
export async function findProblems(db: Db, o: MonitorOptions, log: (l: string) => void = () => {}): Promise<{ findings: MonitorFinding[]; trains: MonitorTrain[] }> {
  const { groups, monitor } = await detectNow(db, o.sources ?? await defaultSources(), o.nowMs, log);
  const visible = new Set(o.repo ? o.repos.filter((r) => r === o.repo) : o.repos);
  const repoless = o.staff && !o.repo;
  const shown = (e: EvalEvidence): boolean => (e.ref ? visible.has(e.ref.repo) : e.repo ? visible.has(e.repo) : repoless);
  const stored = await loadEvalCauses(db, groups.map((g) => g.key));
  const ranked: Ranked[] = [];
  for (const g of groups) {
    const evidence = g.evidence.filter(shown).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    if (!evidence.length) continue;
    const blocked = new Map<string, Ref>();
    for (const r of [...(g.blocked ?? []), ...evidence.flatMap((e) => (e.ref ? [e.ref] : []))]) if (visible.has(r.repo)) blocked.set(refKey(r), r);
    const oldest = evidence[evidence.length - 1]!.at, lastSeen = evidence[0]!.at;
    if (o.sinceMs != null && Date.parse(lastSeen) < o.sinceMs) continue;
    const since = g.since && g.since < oldest ? g.since : oldest;
    const ageMs = Math.max(0, o.nowMs - Date.parse(since));
    ranked.push({
      key: g.key, detector: g.detector, rule: DETECTOR_RULES[g.detector as Detector] ?? "", summary: g.summary,
      impact: Math.round(Math.max(1, blocked.size) * (ageMs / HOUR) * 10) / 10, blocked: [...blocked.values()].slice(0, BLOCKED_SHOWN), blockedCount: blocked.size, ageMs,
      firstSeen: stored.get(g.key)?.firstSeen ?? since, lastSeen, count: evidence.length,
      evidence: evidence.slice(0, EVIDENCE_SHOWN).map((e): MonitorEvidence => ({ id: e.id, at: e.at, note: e.note, ref: e.ref ?? null, link: linkOf(e) })),
      link: linkOf(evidence[0]!), folded: [],
      all: new Set(blocked.keys()), marks: new Set([g.key, ...(g.marks ?? [])]), causes: g.causes ?? [],
    });
  }
  ranked.sort((a, b) => b.impact - a.impact || a.key.localeCompare(b.key));
  // A finding whose causes name another's key or marks goes under that one (its root, when that one is under another in turn);
  // a finding with no named cause goes under a higher-ranked one that blocks every item it blocks.
  const byMark = new Map<string, Ranked>();
  for (const f of ranked) for (const m of f.marks) if (!byMark.has(m)) byMark.set(m, f);
  const causedBy = new Map<Ranked, Ranked>();
  for (const f of ranked) {
    const p = f.causes.map((c) => byMark.get(c)).find((x) => x !== undefined && x !== f);
    if (p) causedBy.set(f, p);
  }
  const rootOf = (f: Ranked): Ranked => {
    let x = f;
    for (let n = 0; causedBy.has(x) && n <= ranked.length; n++) x = causedBy.get(x)!;
    return causedBy.has(x) ? f : x;
  };
  const top: Ranked[] = [];
  for (const f of ranked) {
    const root = rootOf(f);
    if (root !== f) { root.folded.push(f); continue; }
    const parent = top.find((p) => f.all.size > 0 && p.all.size >= f.all.size && [...f.all].every((k) => p.all.has(k)));
    if (parent) parent.folded.push(f); else top.push(f);
  }
  const reach = (f: MonitorFinding): number => Math.max(f.impact, ...f.folded.map(reach));
  top.sort((a, b) => reach(b) - reach(a) || a.key.localeCompare(b.key));
  return { findings: top.map(strip), trains: trainLines(monitor, o.nowMs, visible) };
}

/** A finding as the reader gets it: without what folding read, its folded ones the same, ranked. */
const strip = (f: MonitorFinding): MonitorFinding => {
  const { all: _a, marks: _m, causes: _c, ...rest } = f as Ranked;
  return { ...rest, folded: rest.folded.map(strip).sort((a, b) => b.impact - a.impact || a.key.localeCompare(b.key)) };
};

/** Each visible repo's train line: the repos with open cars, PRs queued to merge, or a landing or ejection in the last day. */
function trainLines(m: MonitorFacts, nowMs: number, visible: ReadonlySet<string>): MonitorTrain[] {
  const day = new Date(nowMs - 24 * HOUR).toISOString();
  const cars = m.cars.filter((c) => !c.side);
  const repos = new Set([...cars.map((c) => c.repo), ...m.items.filter((i) => i.mergeQueuedAt !== null).map((i) => i.repo),
    ...m.landed.filter((c) => c.at >= day).map((c) => c.repo), ...m.ejections.map((e) => e.repo)]);
  return [...repos].filter((r) => visible.has(r)).sort().map((repo) => {
    const own = cars.filter((c) => c.repo === repo);
    const red = own.flatMap((c) => (c.firstFailedAt ? [c.firstFailedAt] : [])).sort()[0] ?? null;
    const last = m.landed.filter((c) => c.repo === repo).map((c) => c.at).sort().pop() ?? null;
    return { repo, link: trainPath(repo), lastLanding: last, cars: own.length, oldestRed: red, ejections: m.ejections.filter((e) => e.repo === repo).length };
  });
}

/** The report's lines for a person: each finding (folded ones indented) with its impact, age, first and last seen and newest evidence, then the train lines. */
export function monitorLines(r: { findings: MonitorFinding[]; trains: MonitorTrain[] }, nowMs: number): string[] {
  const ago = (t: string | null): string => (t === null ? "never" : `${dur(nowMs - Date.parse(t))} ago`);
  const lines: string[] = [];
  const one = (f: MonitorFinding, pad: string): void => {
    lines.push(`${pad}${f.key}  impact ${f.impact}  ${f.blockedCount} blocked  for ${dur(f.ageMs)}  first seen ${ago(f.firstSeen)}, last ${ago(f.lastSeen)}, ${f.count} seen`);
    for (const e of f.evidence.slice(0, 3)) lines.push(`${pad}  - ${e.id} ${e.note}${e.link ? `  ${e.link}` : ""}`);
    for (const x of f.folded) one(x, `${pad}    `);
  };
  for (const f of r.findings) one(f, "");
  for (const t of r.trains) lines.push(`train ${t.repo}: last landing ${ago(t.lastLanding)}, ${t.cars} car${t.cars === 1 ? "" : "s"}, oldest red car ${t.oldestRed ? `red for ${dur(nowMs - Date.parse(t.oldestRed))}` : "none"}, ${t.ejections} ejected in 24 h`);
  return lines;
}
