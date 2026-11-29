// The merge breaker a post-merge review trips. Pausing a whole repo's merges is for repo-wide danger only: a security defect or data
// loss (a merge that broke the default branch's build or tests trips the red-main breaker, src/mainci). A regression or an off-purpose
// change pauses nothing: its follow-up issue is filed and AutoCraft implements it (src/postmerge/fix-followups.ts). A defect stored
// without a class pauses until it is classed (src/postmerge/classify.ts), or, when its readings ran out, until a person resumes the
// merges. Every pause lifts by itself once what caused it is fixed on
// the default branch or reverted (src/mainci/index.ts calls liftPostmergeTrips on its poll), unless a person holds the trip.
import { loadTrips, resumeTripsIf, setTripReasons, TRIP_REASON_SEPARATOR } from "../data/control/index.ts";
import { loadItems, loadRevertPrs } from "../data/mirror/index.ts";
import { loadFollowups, loadPostmerge, type Followup, type PostmergeRow } from "../data/review/index.ts";
import type { Db } from "../db/index.ts";
import { parseTripKey } from "../core/push-outcome.ts";
import { blockingOf, type BlockingClass } from "../premerge/types.ts";
import { classGaveUp, classifyStored, modelBlockingJudge, type BlockingJudge } from "./classify.ts";

/** A finding as a fresh reply or a stored review row holds it. */
type Defect = { severity?: unknown; blocking?: unknown; duplicate_of?: unknown; class_tries?: unknown };

/** Marks the evidence a post-merge defect trips a merge breaker with: `postmerge:<repo>#<n>`. */
export const POSTMERGE_EVIDENCE = "postmerge:";
export const postmergeEvidence = (repo: string, number: number): string => `${POSTMERGE_EVIDENCE}${repo}#${number}`;

/** Marks a trip a person holds (`held:<who>`): nothing lifts it but a person's resume. */
export const HELD_EVIDENCE = "held:";
export const heldReason = (who: string): string => `merges held by ${who} until a person resumes them`;

/** The classes that pause a repo's merges. */
const PAUSES: ReadonlySet<BlockingClass> = new Set(["security", "data-loss"]);
/** The classes whose follow-up issue AutoCraft implements by itself, while merges go on. */
export const FIXED_BY_AUTOCRAFT: ReadonlySet<BlockingClass> = new Set(["regression", "off-purpose"]);

/** A defect's class: a class or null (none), or undefined when the review gave it no valid class. */
export const defectClass = (f: Defect): BlockingClass | null | undefined => blockingOf(f.blocking)?.class;

/** The defects of a review that pause its repo's merges: a security or data-loss defect, and a defect not classed yet. */
export const pausingDefects = <F extends Defect>(findings: readonly F[] | null): { index: number; f: F }[] =>
  (findings ?? []).flatMap((f, index) => {
    if (f.severity !== "defect") return [];
    const c = defectClass(f);
    return c === undefined || (c !== null && PAUSES.has(c)) ? [{ index, f }] : [];
  });

const trackerOf = (f: Defect): number | null => (typeof f.duplicate_of === "number" ? f.duplicate_of : null);
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** The trip reason of a review's pausing defects: what they are and what ends the pause. Holds no TRIP_REASON_SEPARATOR. */
export function tripReason(ref: string, defects: readonly { f: Defect }[]): string {
  const n = defects.length;
  const unclassed = defects.filter(({ f }) => defectClass(f) === undefined).length;
  const gaveUp = defects.filter(({ f }) => classGaveUp(f)).length;
  if (gaveUp) {
    return `merges paused: ${gaveUp} ${plural(gaveUp, "defect", "defects")} in ${ref} could not be classed, until a person who has read ${plural(gaveUp, "it", "them")} resumes the merges, `
      + `${plural(n, "its fix merges", "their fixes merge")}, or ${ref} is reverted`;
  }
  if (unclassed) {
    return `merges paused: ${n} ${plural(n, "defect", "defects")} in ${ref} not classed yet, until AutoCraft classes ${plural(n, "it", "them")} and none is a security or data-loss defect, `
      + `${plural(n, "its fix merges", "their fixes merge")}, or ${ref} is reverted`;
  }
  const classes = [...new Set(defects.map(({ f }) => defectClass(f)!))];
  const what = n === 1 ? `a ${classes[0]} defect` : `${n} ${classes.join(" and ")} defects`;
  return `merges paused: ${what} in ${ref}, until ${plural(n, "its fix merges", "their fixes merge")} or ${ref} is reverted`;
}

/** The PR number a post-merge cause of `repo` names (`postmerge:<repo>#<n>`, or the bare `<repo>#<n>` of a trip stored before the marker), or null. */
export function postmergeCauseOf(e: string, repo: string): number | null {
  const body = e.startsWith(POSTMERGE_EVIDENCE) ? e.slice(POSTMERGE_EVIDENCE.length) : e;
  if (!body.startsWith(`${repo}#`)) return null;
  const n = Number(body.slice(repo.length + 1));
  return Number.isInteger(n) && n > 0 ? n : null;
}

type Closed = { kind: string; state: string; state_reason: string | null };
/** A follow-up item that carries the fix: an issue closed as completed, or a merged PR. */
const fixed = (i: Closed | undefined): boolean => !!i && (i.state === "MERGED" || (i.kind === "issue" && i.state === "CLOSED" && i.state_reason === "COMPLETED"));

/** The item that tracks a defect's fix: the follow-up issue filed for it, or the item it duplicates. */
const trackerFor = (f: Defect, index: number, reviewAt: string | null, followups: readonly Followup[]): number | null => {
  const row = followups.find((r) => r.review_at === reviewAt && r.finding === index);
  const n = row?.issue_number ?? row?.duplicate_of ?? trackerOf(f);
  return n == null ? null : Number(n);
};

/**
 * Whether the pause one post-merge review put on its repo is over: the PR was reverted, its latest review has no pausing defect (also
 * once its defects are classed as not pausing), or the item that tracks each pausing defect's fix (the follow-up issue filed for it, or
 * the item it duplicates) is fixed. A defect not classed yet keeps the pause, and so does a PR with no review on record (`findings`
 * null): nothing says what paused it. Pure.
 */
export function causeEnded(o: { findings: readonly Defect[] | null; reviewAt: string | null; followups: readonly Followup[]; items: ReadonlyMap<number, Closed>; reverted: boolean }): boolean {
  if (o.reverted) return true;
  if (o.findings === null) return false;
  return pausingDefects(o.findings).every(({ index, f }) => {
    if (defectClass(f) === undefined) return false;
    const tracker = trackerFor(f, index, o.reviewAt, o.followups);
    return tracker !== null && fixed(o.items.get(tracker));
  });
}

/** Whether a merged PR's title or body says it reverts `number`. */
export const reverts = (p: { title: string; body: string }, number: number): boolean => new RegExp(`#${number}(?!\\d)`).test(`${p.title}\n${p.body}`);

/**
 * Lifts, as the pipeline, each merge breaker of a post-merge review whose every cause ended: each post-merge cause by causeEnded, after
 * its defects without a class are classed (`judge`), each red-main cause by `mainEnded` (src/mainci/index.ts). A held trip, and any other
 * cause, keeps it. The clear compares the evidence it judged, so a cause added meanwhile keeps the trip until the next poll. A trip that
 * stays with only post-merge causes and holds gets a reason that names what each of them waits for now. Returns the keys lifted.
 */
export async function liftPostmergeTrips(db: Db, mainEnded: (repo: string, evidence: string) => boolean | null, log: (line: string) => void = () => {}, o: { judge?: BlockingJudge; now?: number; settle?: boolean } = {}): Promise<string[]> {
  const trips = [...(await loadTrips(db)).values()].flatMap((t) => { const k = parseTripKey(t.stage); return k?.stage === "merge" ? [{ t, repo: k.repo }] : []; });
  const causes = trips.map(({ t, repo }) => ({ t, repo, prs: t.evidence.map((e) => (e.startsWith(HELD_EVIDENCE) ? null : postmergeCauseOf(e, repo))) }));
  const judged = causes.filter((c) => c.prs.some((n) => n !== null));
  if (!judged.length) return [];
  const refs = judged.flatMap((c) => c.prs.flatMap((n) => (n === null ? [] : [{ repo: c.repo, number: n }])));
  const [stored, followups, revertPrs] = await db.together(() => Promise.all([loadPostmerge(db, refs), loadFollowups(db, refs), loadRevertPrs(db, [...new Set(judged.map((c) => c.repo))])]));
  const reverted = (repo: string, n: number): boolean => revertPrs.some((p) => p.repo === repo && reverts(p, n));
  const reviews = new Map<string, PostmergeRow>(stored);
  const toClass = refs.flatMap((r) => { const rv = reviews.get(`${r.repo}#${r.number}`); return rv && !reverted(r.repo, r.number) ? [rv] : []; });
  // The classes the readings started here find are read on a later poll (`settle`: in this call).
  for (const [k, rv] of await classifyStored(db, toClass, o.judge ?? modelBlockingJudge, log, { ...(o.now !== undefined ? { now: o.now } : {}), ...(o.settle ? { settle: true } : {}) })) reviews.set(k, rv);

  const trackers = refs.flatMap((r) => {
    const rv = reviews.get(`${r.repo}#${r.number}`), rows = followups.get(`${r.repo}#${r.number}`) ?? [];
    return pausingDefects(rv?.findings ?? null).flatMap(({ index, f }) => { const n = trackerFor(f, index, rv?.at ?? null, rows); return n === null ? [] : [{ repo: r.repo, number: n }]; });
  });
  const items = await loadItems(db, trackers, "card");
  const byRepo = new Map<string, Map<number, Closed>>();
  for (const x of items.values()) (byRepo.get(x.repo) ?? byRepo.set(x.repo, new Map()).get(x.repo)!).set(Number(x.number), x);
  const ended = (repo: string, n: number): boolean => {
    const rv = reviews.get(`${repo}#${n}`);
    return causeEnded({ findings: rv?.findings ?? null, reviewAt: rv?.at ?? null, followups: followups.get(`${repo}#${n}`) ?? [], items: byRepo.get(repo) ?? new Map(), reverted: reverted(repo, n) });
  };
  const over = (c: (typeof judged)[number]): boolean => c.t.evidence.every((e, i) => {
    if (e.startsWith(HELD_EVIDENCE)) return false;
    const n = c.prs[i];
    return n === null || n === undefined ? mainEnded(c.repo, e) === true : ended(c.repo, n);
  });
  const due = judged.filter(over);

  // A trip that stays names what each of its causes waits for now (its defects classed since it tripped, a cause that ended); one with a
  // cause whose review is not on record keeps the reason it has.
  const onRecord = (c: (typeof judged)[number]): boolean => c.prs.every((n) => n === null || reviews.has(`${c.repo}#${n}`));
  const renamed = judged.filter((c) => !due.includes(c) && onRecord(c) && c.t.evidence.every((e, i) => e.startsWith(HELD_EVIDENCE) || c.prs[i] !== null)).flatMap((c) => {
    const parts = c.t.evidence.flatMap((e, i) => {
      if (e.startsWith(HELD_EVIDENCE)) return [heldReason(e.slice(HELD_EVIDENCE.length) || "a person")];
      const n = c.prs[i]!;
      return ended(c.repo, n) ? [] : [tripReason(`${c.repo}#${n}`, pausingDefects(reviews.get(`${c.repo}#${n}`)?.findings ?? null))];
    });
    const reason = [...new Set(parts)].join(TRIP_REASON_SEPARATOR);
    return reason && reason !== c.t.reason ? [{ key: c.t.stage, reason, was: c.t }] : [];
  });
  await setTripReasons(db, renamed);

  if (!due.length) return [];
  const judgedEvidence = new Map(due.map(({ t }) => [t.stage, JSON.stringify(t.evidence)]));
  const lifted = await resumeTripsIf(db, [...judgedEvidence.keys()], "pipeline", (t) => JSON.stringify(t.evidence) === judgedEvidence.get(t.stage));
  for (const t of lifted) log(`post-merge: lifted ${t.key}: what paused it is classed as not pausing, fixed or reverted (${t.reason})`);
  return lifted.map((t) => t.key);
}
