// The item state machine in two layers. People read one of a few labels (LABELS); underneath, every open item is in exactly one
// machine state of a closed set, and a state that is not terminal names who acts next, the events that end it, what re-checks it
// and by when it must have moved, or why it is parked; the types below refuse a state without them. What the work waits for, the
// step and the executor are fields of the row, not states. The planner derives each item's state in shadow (derive.ts); nothing
// decides on it yet. Plain data with type-only imports.

/** The step of the workflow a state is about. */
export const STEPS = ["triage", "review", "fix", "verify", "premerge", "merge", "implement", "followups", "act"] as const;
export type Step = (typeof STEPS)[number];

/**
 * What queued work waits for, each with a reference to its holder: `capacity` (a Task Runner, a build pod, a slot, the step's
 * jobs at once), `timer` (a backoff, a daily limit, a retry time; carries `until` when it is known), `breaker` (a circuit breaker).
 * `none`: nothing holds it; the planner is to start it on its next pass, so a `none` wait that lasts is a stall (invariant I3).
 */
export const ONS = ["capacity", "timer", "breaker", "none"] as const;
export type On = (typeof ONS)[number];

/** What carries running work: a job, a model call, a merge batch (car), or the item's own pre-approved merge leg. */
export const EXECUTORS = ["job", "call", "car", "leg"] as const;
export type Executor = (typeof EXECUTORS)[number];

/** What an `external` state waits for: CI, data GitHub has not given yet (the mergeable state, the mirror, access), another item. */
export const EXTERNAL_KINDS = ["ci", "github-data", "item"] as const;
export type ExternalKind = (typeof EXTERNAL_KINDS)[number];

/** What a hold covers: this item, its repo, a step, the instance. */
export const HOLD_SCOPES = ["item", "repo", "step", "instance"] as const;
export type HoldScope = (typeof HOLD_SCOPES)[number];

export const STATE_KINDS = ["unpicked", "queued", "running", "external", "author", "asking", "held", "backlog", "merged", "closed", "fault"] as const;
export type StateKind = (typeof STATE_KINDS)[number];
export type TerminalKind = "merged" | "closed";
/**
 * States with no deadline: nobody picked the item, a person parked it (hold, backlog), or it waits for its author, which ends on
 * their push or reply with no timer.
 */
export type ParkedKind = "unpicked" | "held" | "backlog" | "author";
export const TERMINAL: readonly StateKind[] = ["merged", "closed"] satisfies TerminalKind[];

/** What a person reads. `Delayed` is a flag on a Working row past its deadline, not a label. */
export const LABELS = ["Not started", "Working", "Waiting for author", "Needs answer", "On hold", "Backlog", "Merged", "Closed", "Stalled"] as const;
export type Label = (typeof LABELS)[number];
const LABEL_OF: Record<StateKind, Label> = {
  unpicked: "Not started", queued: "Working", running: "Working", external: "Working", author: "Waiting for author", asking: "Needs answer",
  held: "On hold", backlog: "Backlog", merged: "Merged", closed: "Closed", fault: "Stalled",
};
/** The label of a state; queued work a circuit breaker stops reads as a safety stop until breakers probe by themselves. */
export const labelOf = (state: StateKind, on: On | null): Label => (state === "queued" && on === "breaker" ? "On hold" : LABEL_OF[state]);

/** `maintainers`: any maintainer with write access to the item's repo, never one named person. */
export type Owner = "autocraft" | "external" | "author" | "maintainers" | "holder";

export type ExitEvent =
  | "command" | "auto-eligible" | "holder-freed" | "until" | "input-changed" | "executor-started" | "executor-ended" | "result" | "head-changed"
  | "push" | "reply" | "answer" | "cause-gone" | "resume" | "repair";
export type Exit = { on: ExitEvent; to: readonly StateKind[] };

/**
 * Exits valid from every state that is not terminal, declared once: GitHub merged or closed the item (a person merging by hand is
 * the commonest path), a hold, backlog or close command, an invariant that failed.
 */
export const GLOBAL_EXITS: readonly Exit[] = [
  { on: "result", to: ["merged", "closed"] }, { on: "command", to: ["held", "backlog", "closed"] }, { on: "repair", to: ["fault"] },
];

/** What makes the planner look at the state again. */
export type Recheck = "item-change" | "each-pass" | "heartbeat" | "poll" | "command";

/**
 * The facts a deadline is measured with. `started`: a person started or approved the item; `untilMs`: when a timer or a breaker's
 * probe ends; `stepMaxMs`: the running step's job limit.
 */
export type DeadlineCtx = { started: boolean; on: On | null; external: ExternalKind | null; untilMs: number | null; stepMaxMs: number | null };
/**
 * How long the state may last, and where its repair moves the item once that has passed (the repair itself is a later step). The
 * target's owner must be able to end the condition: a condition only AutoCraft can end never becomes a question (`notice`: who is
 * told once, per holder, while the row stays where it is and reads Delayed).
 */
export type Deadline = { afterMs: (c: DeadlineCtx) => number; then: (c: DeadlineCtx) => StateKind; repair: string; notice?: string };

type Live = { owner: Owner; exits: readonly [Exit, ...Exit[]]; recheck: Recheck; deadline: Deadline };
type Parked = Omit<Live, "deadline"> & { deadline: null; parked: string };
type Terminal = { terminal: true };
export type StateDef<K extends StateKind> = K extends TerminalKind ? Terminal : K extends ParkedKind ? Parked : Live;

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** Queued work waiting for capacity, of an item a person started or approved, and of one the automatic path took up. */
export const CAPACITY_STARTED_MS = 30 * MIN;
export const CAPACITY_AUTO_MS = 6 * HOUR;
/** A queued step nothing holds: planner passes come every few minutes (invariant I3). */
export const NO_HOLDER_MS = 30 * MIN;
/** A timer's end is a time; past it plus this the next pass should have taken the work up. A breaker or timer with no known end gets a day. */
const TIMER_MARGIN_MS = 15 * MIN;
const NO_END_MS = DAY;
const EXTERNAL_MS: Record<ExternalKind, number> = { ci: 2 * HOUR, "github-data": 30 * MIN, item: DAY };
/**
 * The progress deadline (invariant P): Working work of an item has finished a step, or changed owner, within this since the step
 * first became due at the head (`stepSince`), whatever resources it alternated between.
 */
export const PROGRESS_STARTED_MS = 6 * HOUR;
export const PROGRESS_AUTO_MS = 2 * DAY;

const capacityMs = (c: DeadlineCtx): number => (c.started ? CAPACITY_STARTED_MS : CAPACITY_AUTO_MS);

export const STATES: { [K in StateKind]: StateDef<K> } = {
  unpicked: {
    owner: "maintainers", recheck: "item-change", deadline: null,
    parked: "nobody started it and the automatic path does not cover it; it has no live workflow, no main step due and no job",
    exits: [{ on: "command", to: ["queued", "running", "external", "asking", "author"] }, { on: "auto-eligible", to: ["queued", "running", "external"] }],
  },
  queued: {
    owner: "autocraft", recheck: "each-pass",
    exits: [
      { on: "executor-started", to: ["running"] }, { on: "holder-freed", to: ["queued", "running"] }, { on: "until", to: ["queued", "running"] },
      { on: "input-changed", to: ["queued", "external", "asking", "author", "unpicked"] },
    ],
    deadline: {
      afterMs: (c) => (c.on === "capacity" ? capacityMs(c) : c.on === "timer" || c.on === "breaker" ? (c.untilMs === null ? NO_END_MS : TIMER_MARGIN_MS) : NO_HOLDER_MS),
      then: () => "queued",
      repair: "expire the queued job or call and widen the takers; the row stays queued and reads Delayed",
      notice: "one notice per holder: operators for capacity and breakers, the starter of started work",
    },
  },
  running: {
    owner: "autocraft", recheck: "heartbeat",
    exits: [{ on: "executor-ended", to: ["queued", "running", "external", "asking", "author", "unpicked"] }],
    // The runner stops a job at its step's limit; twice that and the executor row is lost.
    deadline: { afterMs: (c) => 2 * (c.stepMaxMs ?? HOUR), then: () => "queued", repair: "end the executor row and queue the step again" },
  },
  external: {
    owner: "external", recheck: "poll",
    exits: [{ on: "result", to: ["queued", "running", "asking", "author", "unpicked"] }, { on: "head-changed", to: ["queued", "running"] }],
    deadline: {
      afterMs: (c) => EXTERNAL_MS[c.external ?? "github-data"],
      // CI that will not pass after one rerun is a judgement the maintainers of a started item make; GitHub data that does not come
      // is AutoCraft's to repair (read again, update the branch), and a fault when that fails; an item follows the item it waits for.
      then: (c) => (c.external === "github-data" ? "fault" : c.started && c.external === "ci" ? "asking" : "external"),
      repair: "poll or rerun once; then ask the repo's maintainers about a started item's CI, or read GitHub again and fault",
    },
  },
  author: {
    owner: "author", recheck: "item-change", deadline: null,
    parked: "AutoCraft posted what the author must do; their push or reply ends it, with no timer; the row shows how long it has waited",
    exits: [{ on: "push", to: ["queued", "running"] }, { on: "reply", to: ["queued", "running", "asking"] }],
  },
  asking: {
    owner: "maintainers", recheck: "each-pass",
    exits: [{ on: "answer", to: ["queued", "running", "external", "author", "held", "backlog", "closed", "unpicked"] }, { on: "cause-gone", to: ["queued", "running", "external"] }],
    deadline: { afterMs: () => 3 * DAY, then: () => "asking", repair: "list it again for the repo's maintainers" },
  },
  held: {
    owner: "holder", recheck: "command", deadline: null, parked: "a person or a switch paused it; shown with who, since and its scope",
    exits: [{ on: "resume", to: ["queued", "running", "external", "asking", "author"] }],
  },
  backlog: {
    owner: "maintainers", recheck: "command", deadline: null, parked: "a maintainer said not now; shown with who and when",
    exits: [{ on: "command", to: ["queued", "running", "asking"] }],
  },
  merged: { terminal: true },
  closed: { terminal: true },
  fault: {
    owner: "autocraft", recheck: "each-pass",
    exits: [{ on: "repair", to: ["unpicked", "queued", "running", "external", "author", "asking", "held", "backlog"] }],
    deadline: { afterMs: () => 0, then: () => "fault", repair: "none tolerated: the health check lists it" },
  },
};

export const isTerminal = (s: StateKind): s is TerminalKind => (TERMINAL as readonly string[]).includes(s);
export const isParked = (s: StateKind): boolean => { const d = STATES[s] as Live | Parked | Terminal; return !("terminal" in d) && d.deadline === null; };

/** The deadline of a state that started at `sinceMs`, in ms; null for parked and terminal states. */
export function deadlineOf(state: StateKind, c: DeadlineCtx, sinceMs: number): number | null {
  const def = STATES[state] as Live | Parked | Terminal;
  if ("terminal" in def || def.deadline === null) return null;
  // A timer or breaker with a known end is due at that end plus the margin, wherever it started.
  if (state === "queued" && (c.on === "timer" || c.on === "breaker") && c.untilMs !== null) return Math.max(sinceMs, c.untilMs) + def.deadline.afterMs(c);
  return sinceMs + def.deadline.afterMs(c);
}

/** The state a deadline's repair moves the item to; null for parked and terminal states. */
export function deadlineTarget(state: StateKind, c: DeadlineCtx): StateKind | null {
  const def = STATES[state] as Live | Parked | Terminal;
  return "terminal" in def || def.deadline === null ? null : def.deadline.then(c);
}

/** `from → to` is an exit of the table: a declared or global exit, or one through `running` (passes sample, so running can be skipped). */
export function allowedMove(from: StateKind, to: StateKind): boolean {
  if (from === to) return true;
  const def = STATES[from] as Live | Parked | Terminal;
  if ("terminal" in def) return false;
  const direct = (d: Live | Parked) => [...d.exits, ...GLOBAL_EXITS].some((e) => e.to.includes(to));
  if (direct(def)) return true;
  return def.exits.some((e) => e.to.includes("running")) && direct(STATES.running);
}
