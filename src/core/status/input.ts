// The status input of one plan row (derive.ts StateInput), made where the plan cache makes the row, from the same facts and actions.
import type { RetryWait } from "../plan.ts";
import type { ItemFacts, PrFacts, WaitKind } from "../plan.ts";
import type { WaitCode } from "../codes.ts";
import type { DueAction, StateInput } from "./derive.ts";

const workflowOf = (f: PrFacts | ItemFacts): StateInput["workflow"] => {
  const w = f.workflow;
  if (!w) return null;
  const may = "may" in f ? f.may.workflow : null;
  return {
    state: w.state ?? "running", startedBy: w.startedBy, approvedBy: may?.approvedBy ?? null, approved: w.approved,
    waitsForAuthor: !!w.authorAsk || !!may?.waitsForAuthor,
  };
};

const inTrain = (f: PrFacts | null): boolean => !!f && (f.integration || f.inActiveBatch || f.batch === "in-batch" || f.batch === "batch-checking");

const kindAt = (w: RetryWait | undefined, kind: "retry" | "hold"): number | undefined => (w?.kind === kind ? w.at : undefined);

/** When a timed wait of the PR ends (ms), from the facts that hold its time; null when the code has no time or the facts none. */
function untilOf(f: PrFacts | null, code: WaitCode | null, item: ItemFacts | null): number | null {
  if (code === "act-retry") return item?.close?.retry?.at ?? null;
  if (!f || code === null) return null;
  switch (code) {
    case "review-hold": case "review-failed": case "review-cap": return f.reviewHold?.until ?? null;
    case "followups": return f.followUps?.retry?.at ?? null;
    case "conflict-cap": case "conflict-retry": return f.conflict?.until ?? null;
    case "fix-retry": return f.fixup?.retry?.at ?? kindAt(f.operator?.fix?.retry, "retry") ?? kindAt(f.premergeRetry, "retry") ?? f.cifix?.retry?.at ?? null;
    case "infra-hold": return (f.conflict?.bucket === "infra" ? f.conflict.until : undefined) ?? f.fixup?.infra?.at ?? kindAt(f.operator?.fix?.retry, "hold") ?? kindAt(f.premergeRetry, "hold") ?? f.cifix?.infraHold?.at ?? null;
    case "ask-unsent": { const u = f.fixup?.unsent; return u && u !== "final" ? u.until : f.conflict?.until ?? null; }
    default: return null;
  }
}

/** `w`: the plan's own wait, also when the plan row drops it because some action may run (triage included). */
export function statusInputOf(
  o: { item: ItemFacts | null; itemState: string | null; pr: PrFacts | null; planState: string },
  actions: readonly DueAction[], w: { wait: string | null; waitKind: WaitKind | null; waitCode: WaitCode | null },
): StateInput {
  const f = (o.pr ?? o.item)!;
  return {
    repo: f.repo, number: f.number, kind: o.item?.kind ?? "pr", gh: o.pr?.ghState ?? (o.item?.open === false ? "CLOSED" : "OPEN"), planState: o.planState, itemState: o.itemState, hasPr: o.pr !== null,
    head: o.pr?.head ?? null,
    actions: actions.map((a) => (a.refused ? { kind: a.kind, refused: a.refused } : { kind: a.kind })), wait: w.wait, waitKind: w.waitKind, waitCode: w.waitCode,
    waitUntil: untilOf(o.pr, w.waitCode, o.item), workflow: workflowOf(f), ended: o.pr?.endedWorkflow ?? o.item?.endedWorkflow ?? null,
    train: inTrain(o.pr) || !!o.item?.integration, openPr: o.item?.openPr?.number ?? null,
  };
}
