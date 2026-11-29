// A question that comes back after its cause closed it by itself at the same head is the same question to the people asked: it returns to
// their inbox and the item's state line, and nobody is pinged or alerted again, nor does a new comment or Discord message go out, while
// a notice of its chain was delivered within a day before it came back. A chain whose questions were never delivered (the cause closed
// the question before its ping went out, or the ping was given up), or whose last delivered notice is older, is notified as a new
// question. The notices key a question by questionAt(): the workflow's rec_at, or the time of the chain's last delivered question.
// No imports beyond types: the web build may use it.
import type { ClosedWaits, ItemWorkflow, Recommendation } from "./types.ts";

const DAY_MS = 86_400_000;

/** The name under which a question's cause closes by itself (ItemWorkflow.closedWaits): a plan wait, or a lane step's failures; null for the causes that settle for good. */
export const closeKey = (c: Recommendation["cause"]): string | null => (c?.code === "wait" ? c.wait : c?.code === "lane-failed" ? `lane:${c.lane}` : null);
/** The head a cause's close is recorded at: a lane step's failures at the head they failed at, every other cause at the question's head. */
export const closeHead = (c: Recommendation["cause"], head: string | null): string | null => (c?.code === "lane-failed" ? c.head : head);

type Asked = Pick<ItemWorkflow, "rec" | "recAt" | "recHead" | "closedWaits">;

/** The chain's last delivered notice, when the question came back for the cause that closed the earlier one, at the same head. */
function chainOf(wf: Asked): string | null {
  const c = wf.closedWaits, last = c?.last;
  if (!last || !wf.rec || wf.recAt === null) return null;
  const k = closeKey(wf.rec.cause);
  return k !== null && c.head === closeHead(wf.rec.cause, wf.recHead) && c.waits.includes(k) ? last.at : null;
}

/** The time the notices key the open question by: the chain's last delivered question when one was delivered within a day before this one. */
export function questionAt(wf: Asked): string | null {
  const at = chainOf(wf);
  return at !== null && Date.parse(wf.recAt!) - Date.parse(at) < DAY_MS ? at : wf.recAt;
}

/**
 * The chain record a question leaves when its cause closes it by itself: the time of the chain's last delivered question. `delivered`:
 * this question was pinged or alerted (or a command's reply showed it); if not, the earlier delivered one stays the chain's.
 */
export const closedChain = (wf: Asked, delivered: boolean): NonNullable<ClosedWaits["last"]> | undefined => {
  const at = delivered ? wf.recAt : chainOf(wf);
  return at === null ? undefined : { at };
};
