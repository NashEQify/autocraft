// A regression or an off-purpose change that a post-merge review finds pauses no merges (src/postmerge/breaker.ts): AutoCraft fixes it
// itself. Once its follow-up issue is filed, the issue gets an implement workflow approved for merge, as work of the person whose
// approval the PR merged on (loadMergeApprovers), else of who approved Fix red main on the repo: their Task Runner runs it and the
// implementation merges on their approval, as AutoCraft's own fix-ups of an approved PR do. Each follow-up gets one start: an issue
// that ever had a workflow is left to the people working on it. Runs on the main-CI poll (src/mainci/index.ts), at most
// FOLLOWUP_STARTS_PER_PASS starts a poll and FOLLOWUP_STARTS_PER_DAY in 24 hours; the setting `postmerge_followup_implement` "off"
// stops the starts.
import { loadMainFixApprovals, readConfig, saveSettings, SETTINGS } from "../data/control/index.ts";
import { loadRevertPrs } from "../data/mirror/index.ts";
import { countFollowupStarts, loadPostmerge, loadUnstartedFollowups } from "../data/review/index.ts";
import { loadMergeApprovers, recordEvents, startWorkflows } from "../data/workflow/index.ts";
import type { Db } from "../db/index.ts";
import { stepsFor } from "../workflow/status.ts";
import { WEIGHT_NORMAL } from "../workflow/types.ts";
import { defectClass, FIXED_BY_AUTOCRAFT, reverts } from "./breaker.ts";

/** Decision: 3 starts per main-CI poll and 20 in 24 hours; the rest start on later polls, oldest review first. */
export const FOLLOWUP_STARTS_PER_PASS = 3;
export const FOLLOWUP_STARTS_PER_DAY = 20;
const DAY_MS = 24 * 3_600_000;

/** Switches the starts on or off (setting `postmerge_followup_implement`), audited as `postmerge-followup-implement`. */
export async function setFollowupImplement(db: Db, on: boolean, by: string): Promise<void> {
  await saveSettings(db, [{ key: SETTINGS.postmergeFollowupImplement.name, value: on ? "on" : "off" }], by, { action: "postmerge-followup-implement", target: "pipeline", details: { on } });
}

/** Whether the starts are on. */
export const followupImplementOn = async (db: Db): Promise<boolean> => (await readConfig(db, [SETTINGS.postmergeFollowupImplement.name])).postmergeFollowupImplement;

/** The history line of a follow-up AutoCraft started fixing. */
export const fixLine = (ref: string, cls: string, by: string, whose: "merge" | "mainfix"): string =>
  `AutoCraft started implementing this follow-up: the post-merge review of ${ref} found a ${cls} defect, which AutoCraft fixes while merges go on. `
  + `Approved for merge as work of ${by}, who ${whose === "merge" ? `approved ${ref}` : "approved Fix red main on the repository"}.`;

/**
 * Starts the implement workflow of each filed, open follow-up issue of a regression or off-purpose defect that never had a workflow,
 * when someone's approval covers it and the PR was not reverted, whether or not the repo's automatic work is on: the implementation is
 * the approver's work. Nothing starts while the pipeline is off or the setting is off, and no more than the caps allow. Returns the
 * issues started, as `repo#number`.
 */
export async function queueFollowupFixes(db: Db, log: (line: string) => void = () => {}, at: string = new Date().toISOString()): Promise<string[]> {
  const c = await readConfig(db, [SETTINGS.pipelineEnabled.name, SETTINGS.postmergeFollowupImplement.name]);
  if (!c.pipelineEnabled || !c.postmergeFollowupImplement) return [];
  const rows = await loadUnstartedFollowups(db);
  if (!rows.length) return [];
  const prs = [...new Map(rows.map((r) => [`${r.repo}#${r.number}`, { repo: r.repo, number: Number(r.number) }])).values()];
  const [reviews, approvers, revertPrs] = await db.together(() => Promise.all([loadPostmerge(db, prs), loadMergeApprovers(db, prs), loadRevertPrs(db, [...new Set(prs.map((p) => p.repo))])]));
  const seen = new Set<string>();
  const due = rows.flatMap((r) => {
    const ref = `${r.repo}#${r.number}`, issue = `${r.repo}#${r.issue_number}`;
    const rv = reviews.get(ref);
    const f = rv && rv.at === r.review_at ? rv.findings[Number(r.finding)] : undefined;
    const cls = f ? defectClass(f) : undefined;
    // A reverted PR's regression left the default branch with it.
    if (!cls || !FIXED_BY_AUTOCRAFT.has(cls) || seen.has(issue) || revertPrs.some((p) => p.repo === r.repo && reverts(p, Number(r.number)))) return [];
    seen.add(issue);
    return [{ repo: r.repo, issue: Number(r.issue_number), ref, cls }];
  });
  if (!due.length) return [];
  const fallback = await loadMainFixApprovals(db, [...new Set(due.filter((d) => !approvers.has(d.ref)).map((d) => d.repo))]);
  const covered = due.flatMap((d) => {
    const own = approvers.get(d.ref), by = own ?? fallback.get(d.repo)?.by ?? null;
    return by ? [{ ...d, by, whose: own ? "merge" as const : "mainfix" as const }] : [];
  });
  if (!covered.length) return [];
  const today = await countFollowupStarts(db, new Date(Date.parse(at) - DAY_MS).toISOString());
  const starts = covered.slice(0, Math.max(0, Math.min(FOLLOWUP_STARTS_PER_PASS, FOLLOWUP_STARTS_PER_DAY - today)));
  if (starts.length < covered.length) log(`post-merge: ${covered.length - starts.length} follow-up fixes wait for a later poll (at most ${FOLLOWUP_STARTS_PER_PASS} a poll and ${FOLLOWUP_STARTS_PER_DAY} in 24 hours; ${today} started in the last 24 hours)`);
  if (!starts.length) return [];
  return await db.write(async () => {
    const ids = await startWorkflows(db, starts.map((s) => ({
      repo: s.repo, number: s.issue, kind: "issue" as const, entry: "implement" as const, weight: WEIGHT_NORMAL, startedBy: s.by, startedVia: "cli" as const,
      approvedBy: s.by, approvedVia: "cli" as const, step: stepsFor("implement", true)[0]!, at,
    })));
    const started = starts.flatMap((s) => { const id = ids.get(`${s.repo}#${s.issue}`); return id === undefined ? [] : [{ s, id }]; });
    await recordEvents(db, started.map(({ s, id }) => ({ workflowId: id, repo: s.repo, number: s.issue, login: s.by, via: "cli" as const, kind: "started" as const, line: fixLine(s.ref, s.cls, s.by, s.whose), at })));
    for (const { s } of started) log(`post-merge: started implementing ${s.repo}#${s.issue}, the follow-up of a ${s.cls} defect in ${s.ref}, as approved work of ${s.by}`);
    return started.map(({ s }) => `${s.repo}#${s.issue}`);
  });
}
