// One repo's merge train on the Work queue, as one quiet list: a line saying how many cars run and when the last lands, then a row per
// car (the car that lands next first) with its landing time, a short bar, one line on what it waits for and its PRs, then a row for the
// PRs waiting for the next car. A car opens to its checks and timeline. The PRs ejected in the last day and the last landed cars follow.
import { useId, useState } from "react";
import { CaretRightIcon, CheckCircleIcon, CircleDashedIcon, CircleNotchIcon, XCircleIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { CarLanding, NextCarLanding, QueueCarShape, QueueEntryShape, QueueResponse, QueueWaitShape } from "../../../api/v2";
import type { ItemState } from "../../../api/types";
import { clock, day } from "../../../lib/format";
import { useNow } from "../../../lib/useNow";
import { TextLink } from "../../../ui/atoms/TextLink";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { RowList } from "../../../ui/molecules/RowList";
import { CarDetail, Feed, waitLine } from "./CarDetail";

type Repo = QueueResponse["repos"][number];

/** PRs a closed car lists; the rest show as "N more" until it is opened. */
const MEMBERS_SHOWN = 3;
const stateOf = (s: string): ItemState => (s === "merged" || s === "closed" ? s : "open");
/** hh:mm today, the date before it on other days. */
const at = (iso: string, now: number) => (day(iso) === day(new Date(now).toISOString()) ? clock(iso) : `${day(iso)} ${clock(iso)}`);
const RED: ReadonlySet<QueueCarShape["phase"]> = new Set(["failed", "culprit", "fixing"]);
const share = (x: number) => Math.min(1, Math.max(0, x));

/** The car's state as a small icon; its words are in the row's status line. */
function PhaseIcon({ phase }: { phase: QueueCarShape["phase"] | "waiting" }) {
  const [Icon, cls] = phase === "green" ? [CheckCircleIcon, "text-ok"]
    : phase === "running" ? [CircleNotchIcon, "text-accent-ink"]
    : RED.has(phase as QueueCarShape["phase"]) ? [XCircleIcon, "text-bad"]
    : [CircleDashedIcon, "text-ink/50"];
  return <Icon aria-hidden weight="bold" className={cn("size-4 shrink-0", cls)} />;
}

/** "in 3 min" until the estimate, "now" once it is due. */
function inText(iso: string, now: number): string {
  const min = Math.ceil((Date.parse(iso) - now) / 60_000);
  return min > 0 ? t("in {n} min", { n: min }) : t("now");
}

/** A short bar from the car's CI start to its late case: the time gone filled, the stretch past the estimate a shade darker. */
function Bar({ c, l, now }: { c: QueueCarShape; l: CarLanding; now: number }) {
  const from = Date.parse(l.from), est = Date.parse(l.at), late = Math.max(Date.parse(l.late), est);
  const total = Math.max(1, late - from);
  const gone = share((now - from) / total), due = share((est - from) / total);
  const pct = Math.round(share((now - from) / Math.max(1, est - from)) * 100);
  return (
    <span
      role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      aria-label={t("Car {n} on its way to landing", { n: c.index })} aria-valuetext={t("{p}% of the time to its landing estimate", { p: pct })}
      className="relative hidden h-1 w-16 shrink-0 overflow-hidden rounded-full bg-ink/[0.1] sm:block"
    >
      <span aria-hidden className="absolute inset-y-0 right-0 bg-ink/[0.15]" style={{ left: `${due * 100}%` }} />
      <span aria-hidden className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${gone * 100}%` }} />
    </span>
  );
}

/** The right end of a row: "11:41" over "in 3 min · late ~11:47" (the late estimate, not a deadline), or why there is no time. */
function When({ l, now, none }: { l: CarLanding | null; now: number; none: string }) {
  if (!l) return <span className="shrink-0 text-xs text-ink/60">{none}</span>;
  const by = clock(l.late) !== clock(l.at) ? ` · ${t("late ~{time}", { time: clock(l.late) })}` : "";
  return (
    <span className="flex shrink-0 flex-col items-end leading-tight">
      <span className="num text-sm font-medium">~{clock(l.at)}</span>
      <span className="num text-2xs text-ink/55">{inText(l.at, now)}{by}</span>
    </span>
  );
}

/** The one line under a car: what it waits on, worded for the landing when its last check has not started yet. */
function statusLine(c: QueueCarShape): string {
  const l = c.lands;
  if (l?.via && l.last) return t("Waits on {name} (~{time}), then {last}", { name: l.via.name, time: clock(l.via.at), last: l.last });
  if (c.phase === "green") return t("Green; lands on the next pass");
  if (!l && !RED.has(c.phase)) return t("Built on a red car; waits for it to be fixed or split");
  return waitLine(c.wait);
}

function Members({ numbers, repo, byNumber, all, label }: { numbers: number[]; repo: string; byNumber: Map<number, QueueEntryShape>; all: boolean; label: string }) {
  const shown = all ? numbers : numbers.slice(0, MEMBERS_SHOWN);
  if (!numbers.length) return null;
  return (
    <ul aria-label={label} className="mt-1.5 flex flex-col gap-1">
      {shown.map((n) => {
        const e = byNumber.get(n);
        return (
          <li key={n} className="min-w-0">
            <ItemRef repo={repo} number={n} kind="pr" state={e ? stateOf(e.githubState) : "open"} draft={e?.draft} title={e?.title} github={false} size="sm" />
            {e?.redMain && <p className="pl-6 text-2xs text-warn">{t("red main")}</p>}
            {e?.refused && <p className="pl-6 text-2xs text-warn">{e.refused}</p>}
          </li>
        );
      })}
      {numbers.length > shown.length && <li className="pl-6 text-2xs text-ink/55">{t("{n} more", { n: numbers.length - shown.length })}</li>}
    </ul>
  );
}

/** A car as one row; its head opens the checks and timeline. */
function Car({ c, repo, byNumber, now }: { c: QueueCarShape; repo: string; byNumber: Map<number, QueueEntryShape>; now: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const red = RED.has(c.phase);
  const prs = c.members.length === 1 ? t("1 PR") : t("{n} PRs", { n: c.members.length });
  return (
    <li className="px-3 py-2.5">
      <button
        type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
        className="-mx-1 flex w-[calc(100%+0.5rem)] min-h-9 items-center gap-2.5 rounded px-1 text-left outline-none hover:bg-ink/[0.03] focus-visible:ring-2 focus-visible:ring-accent/60"
      >
        <PhaseIcon phase={c.phase} />
        <span className="text-sm font-medium">{t("Car {n}", { n: c.index })}</span>
        <span className="num text-xs text-ink/55">{prs}</span>
        <span className="flex-1" />
        {c.lands && <Bar c={c} l={c.lands} now={now} />}
        <When l={c.lands} now={now} none={red ? t("Does not land") : t("No time yet")} />
        <CaretRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-ink/45 transition-transform", open && "rotate-90")} />
      </button>
      <div className="pl-[26px]">
        <p className="mt-0.5 text-xs text-ink/65">{statusLine(c)}</p>
        <Members numbers={c.members} repo={repo} byNumber={byNumber} all={open} label={t("PRs in car {n}", { n: c.index })} />
        {open && <div id={id} className="mt-2.5 rounded border border-line bg-raised px-3 py-2"><CarDetail c={c} now={now} /></div>}
      </div>
    </li>
  );
}

/** Why the next car has not left yet. */
function waitText(w: QueueWaitShape, running: number): string {
  switch (w.kind) {
    case "now": return t("Leaves on the next pass");
    case "quiet":
    case "hold": return w.until ? t("Waiting for company until {time}", { time: clock(w.until) }) : t("Waiting for company");
    case "pace": return w.until ? t("Paced; leaves at {time}", { time: clock(w.until) }) : t("Paced; leaves soon");
    case "value":
    case "repin": return t("Waiting for the cars ahead");
    case "slots": return running === 1 ? t("Every CI run in use (1 car running)") : t("Every CI run in use ({n} cars running)", { n: running });
  }
}

/** The PRs in no car, as the row of the car they will leave in. */
function NextCar({ r, waiting, byNumber, now }: { r: Repo; waiting: QueueEntryShape[]; byNumber: Map<number, QueueEntryShape>; now: number }) {
  const running = r.cars.filter((c) => c.ciStartedAt !== null).length;
  const n: NextCarLanding | null = r.next;
  const lands: CarLanding | null = n?.leaves && n.at && n.late ? { from: n.leaves, at: n.at, late: n.late, last: null, via: null, cars: n.cars } : null;
  const why = r.wait ? waitText(r.wait, running) : null;
  const leaves = n?.leaves ? t("Leaves ~{time}", { time: clock(n.leaves) }) : null;
  return (
    <li className="px-3 py-2.5">
      <div className="flex min-h-9 items-center gap-2.5">
        <PhaseIcon phase="waiting" />
        <span className="text-sm font-medium text-ink/80">{t("Next car")}</span>
        <span className="num text-xs text-ink/55">{waiting.length === 1 ? t("1 PR") : t("{n} PRs", { n: waiting.length })}</span>
        <span className="flex-1" />
        <When l={lands} now={now} none={n?.leaves ? t("No landing time while a car is red") : t("No time yet")} />
        <span aria-hidden className="w-3.5 shrink-0" />
      </div>
      <div className="pl-[26px]">
        {(why || leaves) && <p className="mt-0.5 text-xs text-ink/65">{[leaves, why].filter(Boolean).join(" · ")}</p>}
        <Members numbers={waiting.map((e) => e.item.number)} repo={r.repo} byNumber={byNumber} all label={t("PRs waiting for the next car")} />
      </div>
    </li>
  );
}

/** The repo's train in one line: cars, PRs waiting, when the last car lands, and the red ones. */
function Summary({ r, waiting }: { r: Repo; waiting: number }) {
  const ats = r.cars.flatMap((c) => (c.lands ? [c.lands.at] : []));
  const last = ats.length ? ats.reduce((a, b) => (b > a ? b : a)) : null;
  const red = r.cars.filter((c) => RED.has(c.phase)).length;
  const parts = [
    r.cars.length === 1 ? t("1 car") : t("{n} cars", { n: r.cars.length }),
    t("{n} waiting", { n: waiting }),
    ...(last ? [t("last lands ~{time}", { time: clock(last) })] : []),
  ];
  return (
    <p className="num text-xs text-ink/60">
      {parts.join(" · ")}
      {red > 0 && <span className="text-bad"> · {red === 1 ? t("1 car red") : t("{n} cars red", { n: red })}</span>}
    </p>
  );
}

const SUB = "text-2xs font-medium uppercase tracking-wide text-ink/50";

export function MergeTrain({ r }: { r: Repo }) {
  const now = useNow(60_000);
  const byNumber = new Map(r.entries.map((e) => [e.item.number, e] as const));
  const inCar = new Set(r.cars.flatMap((c) => c.members));
  const waiting = r.entries.filter((e) => !inCar.has(e.item.number));
  return (
    <div className="flex flex-col gap-3">
      <Summary r={r} waiting={waiting.length} />
      {/* The car that lands next first: each car is built on the one above it. */}
      {r.cars.length + waiting.length > 0 && (
        <ol aria-label={t("Cars, the next to land first")} className="divide-y divide-line rounded border border-line bg-panel">
          {r.cars.map((c) => <Car key={c.id} c={c} repo={r.repo} byNumber={byNumber} now={now} />)}
          {waiting.length > 0 && <NextCar r={r} waiting={waiting} byNumber={byNumber} now={now} />}
        </ol>
      )}

      {r.ejected.length > 0 && (
        <div>
          <h3 className={SUB}>{t("Ejected")}</h3>
          <RowList className="mt-1.5">{r.ejected.map((x) => (
            <li key={x.item.number} className="flex flex-col gap-0.5 px-3 py-2">
              <ItemRef repo={x.item.repo} number={x.item.number} kind="pr" title={x.title} github={false} size="sm" />
              <p className="pl-6 text-2xs text-ink/60"><span className="num">{at(x.at, now)}</span> · {x.reason ?? t("Its car failed")}</p>
            </li>
          ))}</RowList>
        </div>
      )}

      {r.landed.length > 0 && (
        <div>
          <h3 className={SUB}>{t("Landed")}</h3>
          <RowList className="mt-1.5">{r.landed.map((c) => <Landed key={c.id} c={c} now={now} />)}</RowList>
        </div>
      )}
    </div>
  );
}

/** A landed car: when, its PR and its PRs; its timeline opens. */
function Landed({ c, now }: { c: Repo["landed"][number]; now: number }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="px-3 py-2">
      <div className="flex items-center gap-2.5 text-xs text-ink/60">
        <CheckCircleIcon aria-hidden weight="bold" className="size-4 shrink-0 text-merged" />
        <span className="num">{at(c.at, now)}</span>
        {c.pr !== null && c.prUrl && <TextLink href={c.prUrl} className="code" aria-label={t("Integration PR #{n} on GitHub", { n: c.pr })}>#{c.pr}</TextLink>}
        <span className="flex-1" />
        {c.feed.length > 0 && (
          <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className="inline-flex min-h-8 items-center gap-1 rounded px-1.5 outline-none hover:bg-ink/[0.04] hover:text-ink focus-visible:ring-2 focus-visible:ring-accent/60">
            {t("Timeline")}<CaretRightIcon aria-hidden className={cn("size-3 transition-transform", open && "rotate-90")} />
          </button>
        )}
      </div>
      <ul className="mt-1 flex flex-col gap-1 pl-[26px]">{c.members.map((m) => (
        <li key={m.item.number}><ItemRef repo={m.item.repo} number={m.item.number} kind="pr" state="merged" title={m.title} github={false} size="sm" /></li>
      ))}</ul>
      {open && <div id={id} className="mt-2 pl-[26px]"><Feed feed={c.feed} label={t("Timeline of the landed car")} /></div>}
    </li>
  );
}
