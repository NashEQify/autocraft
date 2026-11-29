// Classes the stored post-merge defects that have no class (reviews stored before the classes, or a reply that gave none), so the
// merge breaker can apply its rule to them (src/postmerge/breaker.ts). Jev reads the defect's text first; where Jev is unsure or
// unavailable, Haiku does, on a Task Runner (the post-merge step's calls go to whoever approved the merged PR, else any runner). The
// main-CI poll starts the readings and does not wait for them: their classes are stored when they come and read on a later poll. A
// defect neither could class keeps its review's pause and is read again after a backoff (classTryWaitMs); after CLASS_TRIES readings
// it stays unclassed, which pauses like a security defect, and its trip's reason says a person resumes the merges.
import { jevAvailable } from "../agents/jev.ts";
import { runModelStep, type ClaudeStep, type JevStep } from "../agents/step.ts";
import { loadItems } from "../data/mirror/index.ts";
import { saveFindingClasses, type PostmergeRow } from "../data/review/index.ts";
import type { Db } from "../db/index.ts";
import { jevRequestOf } from "../prompts/index.ts";
import { blockingOf, type Blocking, type BlockingClass } from "../premerge/types.ts";
import { blockingState, jevBlocking, parseBlockingReply, type BlockingAsk } from "./blocking-ask.ts";
import type { Finding } from "./parse.ts";

/** How long the Haiku call waits for a Task Runner to take it. */
const TAKE_WAIT_MS = 15_000;

/** Decision: 8 readings, 2, 4, 8 … minutes apart up to an hour (about 3.5 hours in all), then a person decides. */
export const CLASS_TRIES = 8;
/** The wait after a defect's `n`th reading before the next. */
export const classTryWaitMs = (n: number): number => Math.min(2 ** n, 60) * 60_000;

/** The readings started on a defect so far, and when the next may start. Stored on the finding. */
export type ClassTries = { n: number; next: string };
const triesOf = (f: { class_tries?: unknown }): ClassTries | null => {
  const t = f.class_tries as ClassTries | undefined;
  return t && typeof t.n === "number" && typeof t.next === "string" ? t : null;
};
/** An unclassed defect whose readings ran out: it pauses until a person resumes the merges. */
export const classGaveUp = (f: { severity?: unknown; blocking?: unknown; class_tries?: unknown }): boolean => unclassed(f) && (triesOf(f)?.n ?? 0) >= CLASS_TRIES;
/** An unclassed defect whose next reading may start at `now`. */
const readable = (f: { severity?: unknown; blocking?: unknown; class_tries?: unknown }, now: number): boolean => {
  if (!unclassed(f)) return false;
  const t = triesOf(f);
  return !t || (t.n < CLASS_TRIES && Date.parse(t.next) <= now);
};

/** Reviews (`repo#number@at`) whose readings run now in this process: a poll in between starts none for them. */
const reading = new Set<string>();

/** The two readings; tests replace them. `jev` gives undefined when unsure or unanswered, `haiku` undefined without a valid reply. */
export type BlockingJudge = {
  jev: (db: Db, a: BlockingAsk) => Promise<BlockingClass | null | undefined>;
  haiku: (db: Db, a: BlockingAsk) => Promise<Blocking | undefined>;
};

const JEV_STEP: JevStep<BlockingAsk, BlockingClass | null> = {
  provider: "jev", id: "postmerge.blocking.jev",
  request: (a) => ({ item: { ref: `${a.repo}#${a.number}` }, body: JSON.stringify({ ...jevRequestOf("postmerge.blocking.jev"), state: blockingState(a) }) }),
  parse: (answers, _a, ctx) => {
    const c = ctx.code === 0 ? jevBlocking(answers) : undefined;
    return c === undefined ? null : { value: c };
  },
};
const HAIKU_STEP: ClaudeStep<BlockingAsk, Blocking> = {
  provider: "claude", id: "postmerge.blocking.haiku",
  toPrompt: (a) => [a],
  parse: async (text) => {
    const b = parseBlockingReply(text);
    return b ? { value: b } : null;
  },
};

export const modelBlockingJudge: BlockingJudge = {
  jev: async (db, a) => {
    if (!await jevAvailable(db)) return undefined;
    const r = await runModelStep(db, JEV_STEP, a);
    return r.ok ? r.value : undefined;
  },
  haiku: async (db, a) => {
    const r = await runModelStep(db, HAIKU_STEP, a, { maxWaitMs: TAKE_WAIT_MS });
    return r.ok ? r.value : undefined;
  },
};

/** A defect the review stored without a valid class. */
export const unclassed = (f: { severity?: unknown; blocking?: unknown }): boolean => f.severity === "defect" && !blockingOf(f.blocking);

type Save = { repo: string; number: number; at: string; findings: Finding[] };

/** Reads the classes of the defects of one review marked `due` and stores those read; the review's findings with them, or null when none was read. */
async function readReview(db: Db, r: Save, due: ReadonlySet<number>, prTitle: string, judge: BlockingJudge, log: (line: string) => void): Promise<Save | null> {
  const ref = `${r.repo}#${r.number}`;
  let changed = false;
  const findings = await Promise.all(r.findings.map(async (f, i) => {
    if (!due.has(i)) return f;
    const a: BlockingAsk = { repo: r.repo, number: r.number, pr_title: prTitle, title: f.title, body: f.body, file: f.file };
    try {
      const c = await judge.jev(db, a);
      const b = c !== undefined ? { class: c, why: "Classed by Jev from the stored review text." } : await judge.haiku(db, a);
      if (!b) return f;
      changed = true;
      const { class_tries: _, ...rest } = f;
      return { ...rest, blocking: b };
    } catch (e) {
      log(`post-merge: classing a defect of ${ref} failed: ${String((e as Error).message ?? e).slice(0, 200)}`);
      return f;
    }
  }));
  if (!changed) return null;
  const saved = { ...r, findings };
  await saveFindingClasses(db, [saved] as never);
  log(`post-merge: classed the defects of ${ref}: ${findings.filter((f) => f.severity === "defect").map((f) => f.blocking?.class ?? "none").join(", ")}`);
  return saved;
}

/**
 * Starts the readings of the defects without a class of `reviews` whose next reading is due, recording the try on each first, and
 * stores the classes read (each review only while it is still the stored one). Returns the reviews whose stored findings changed now,
 * by `repo#number`. The readings run on without the caller; `settle` waits for them and returns their classes too. A failed reading
 * is logged and leaves its defect unclassed until its next try.
 */
export async function classifyStored(db: Db, reviews: readonly PostmergeRow[], judge: BlockingJudge = modelBlockingJudge, log: (line: string) => void = () => {}, o: { now?: number; settle?: boolean } = {}): Promise<Map<string, PostmergeRow>> {
  const now = o.now ?? Date.now();
  const keyOf = (r: PostmergeRow): string => `${r.repo}#${r.number}@${r.at}`;
  const due = reviews.filter((r) => !reading.has(keyOf(r)) && r.findings.some((f) => readable(f, now)));
  const out = new Map<string, PostmergeRow>();
  if (!due.length) return out;
  const prs = await loadItems(db, due.map((r) => ({ repo: r.repo, number: r.number })), "card");
  const claims = due.map((r) => {
    const read = new Set<number>();
    const findings = (r.findings as unknown as Finding[]).map((f, i) => {
      if (!readable(f, now)) return f;
      read.add(i);
      const n = (triesOf(f)?.n ?? 0) + 1;
      return { ...f, class_tries: { n, next: new Date(now + classTryWaitMs(n)).toISOString() } satisfies ClassTries };
    });
    return { r, read, save: { repo: r.repo, number: r.number, at: r.at, findings } as Save };
  });
  // The tries are stored before the readings start, so neither a restart nor a slow reading starts one again before its time.
  await saveFindingClasses(db, claims.map((c) => c.save) as never);
  for (const c of claims) out.set(`${c.r.repo}#${c.r.number}`, { ...c.r, findings: c.save.findings as never });
  const work = Promise.all(claims.map(async (c) => {
    const k = keyOf(c.r);
    reading.add(k);
    try {
      const title = [...prs.values()].find((i) => i.repo === c.r.repo && Number(i.number) === c.r.number)?.title ?? "";
      return { c, saved: await readReview(db, c.save, c.read, title, judge, log) };
    } finally {
      reading.delete(k);
    }
  }));
  if (!o.settle) {
    void work.catch((e) => log(`post-merge: classing defects failed: ${String((e as Error).message ?? e).slice(0, 200)}`));
    return out;
  }
  for (const { c, saved } of await work) if (saved) out.set(`${c.r.repo}#${c.r.number}`, { ...c.r, findings: saved.findings as never });
  return out;
}
