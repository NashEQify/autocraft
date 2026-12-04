// One repo's merge train on the Work queue: when its cars land, the default branch, the cars on it (the car that lands next nearest the
// branch) each with its landing estimate, the PRs waiting for the next car, the PRs ejected in the last day and the last landed cars.
import { GitBranchIcon } from "@phosphor-icons/react";
import { t } from "../../../../../src/i18n/index.ts";
import type { CarLanding, NextCarLanding, QueueCarShape, QueueEntryShape, QueueResponse, QueueWaitShape } from "../../../api/v2";
import type { ItemState } from "../../../api/types";
import { clock, day } from "../../../lib/format";
import { useNow } from "../../../lib/useNow";
import { Badge, type Tone } from "../../../ui/atoms/Badge";
import { TextLink } from "../../../ui/atoms/TextLink";
import { cn } from "../../../ui/cn";
import { ItemRef } from "../../../ui/molecules/ItemRef";
import { DisclosurePanel } from "../../../ui/molecules/DisclosurePanel";
import { RowList } from "../../../ui/molecules/RowList";
import { CarDetail, Feed } from "./CarDetail";

type Repo = QueueResponse["repos"][number];

const MINUTES_STEP = 5;
const stateOf = (s: string): ItemState => (s === "merged" || s === "closed" ? s : "open");
/** hh:mm today, the date before it on other days. */
const at = (iso: string, now: number) => (day(iso) === day(new Date(now).toISOString()) ? clock(iso) : `${day(iso)} ${clock(iso)}`);

const PHASE_TONE: Record<QueueCarShape["phase"], Tone> = { building: "neutral", running: "accent", green: "ok", failed: "bad", culprit: "bad", fixing: "bad" };
/** The rail from a stop's dot down to the next stop's; the last stop has none. */
const RAIL = "before:absolute before:left-[5px] before:top-2 before:-bottom-1 before:w-0.5 before:bg-line-strong last:before:hidden";
const DOT: Record<QueueCarShape["phase"], string> = { building: "border-ink/40 bg-panel", running: "border-accent-ink bg-accent", green: "border-ok bg-ok", failed: "border-bad bg-bad", culprit: "border-bad bg-bad", fixing: "border-bad bg-bad" };

function phaseText(c: QueueCarShape, now: number): string {
  switch (c.phase) {
    case "building": return t("Building");
    case "green": return t("Green, landing");
    case "failed": return c.failedJob ? t("Failed in {job}", { job: c.failedJob }) : t("Failed");
    case "culprit": return c.failedJob ? t("Failed in {job}, finding the culprit", { job: c.failedJob }) : t("Failed, finding the culprit");
    case "fixing": return c.failedJob ? t("Failed in {job}, model triage running", { job: c.failedJob }) : t("Failed, model triage running");
    case "running": {
      const left = c.ciEndsAt ? Math.ceil((Date.parse(c.ciEndsAt) - now) / 60_000 / MINUTES_STEP) * MINUTES_STEP : null;
      return left !== null && left > 0 ? t("CI running, about {n} min left", { n: left }) : t("CI running");
    }
  }
}

function waitText(w: QueueWaitShape, running: number): string {
  switch (w.kind) {
    case "now": return t("Next car starts now");
    case "quiet":
    case "hold": return w.until ? t("Waiting for company, starts by {time}", { time: clock(w.until) }) : t("Waiting for company");
    case "pace": return w.until ? t("Next car starts at {time}", { time: clock(w.until) }) : t("Next car starts soon");
    case "value":
    case "repin": return t("Waiting for the cars ahead");
    case "slots": return running === 1 ? t("1 car running") : t("{n} cars running", { n: running });
  }
}

const RED: ReadonlySet<QueueCarShape["phase"]> = new Set(["failed", "culprit", "fixing"]);
const share = (x: number) => Math.min(1, Math.max(0, x));

/** "in 3 min" until the estimate, "any moment" once it is due. */
function inText(iso: string, now: number): string {
  const min = Math.ceil((Date.parse(iso) - now) / 60_000);
  return min > 0 ? t("in {n} min", { n: min }) : t("any moment");
}

/** "Lands ~14:41" over "in 3 min · by 14:47" (the late case, when it is another minute). */
function Landing({ l, now }: { l: CarLanding; now: number }) {
  const by = clock(l.late) !== clock(l.at) ? ` · ${t("by {time}", { time: clock(l.late) })}` : "";
  return (
    <span className="ml-auto flex flex-col items-end text-right">
      <span className="num text-sm font-semibold">{t("Lands ~{time}", { time: clock(l.at) })}</span>
      <span className="num text-xs text-ink/60">{inText(l.at, now)}{by}</span>
    </span>
  );
}

/** From the car's CI start to its late case: the time gone filled, the stretch past the estimate shaded. */
function LandingBar({ c, l, now }: { c: QueueCarShape; l: CarLanding; now: number }) {
  const from = Date.parse(l.from), at = Date.parse(l.at), late = Math.max(Date.parse(l.late), at);
  const total = Math.max(1, late - from);
  const gone = share((now - from) / total), due = share((at - from) / total);
  const pct = Math.round(share((now - from) / Math.max(1, at - from)) * 100);
  return (
    <div
      role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      aria-label={t("Car {n} on its way to landing", { n: c.index })} aria-valuetext={t("{p}% of the time to its landing estimate", { p: pct })}
      className="relative mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink/[0.1]"
    >
      <div aria-hidden className="absolute inset-y-0 right-0 bg-ink/[0.18]" style={{ left: `${due * 100}%` }} />
      <div aria-hidden className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${gone * 100}%` }} />
    </div>
  );
}

/** What the landing waits on when its last check has not reported yet: "Waits on build (~14:39), then gate". */
function viaLine(l: CarLanding): string | undefined {
  return l.via && l.last ? t("Waits on {name} (~{time}), then {last}", { name: l.via.name, time: clock(l.via.at), last: l.last }) : undefined;
}

/** The repo's train in one line: cars, PRs waiting, and when the last car is expected to land. */
function Summary({ r, waiting }: { r: Repo; waiting: number }) {
  const ats = r.cars.flatMap((c) => (c.lands ? [c.lands.at] : []));
  const last = ats.length ? ats.reduce((a, b) => (b > a ? b : a)) : null;
  const red = r.cars.filter((c) => RED.has(c.phase)).length;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-sm text-ink/70">
      <span className="num">{r.cars.length === 1 ? t("1 car") : t("{n} cars", { n: r.cars.length })} · {t("{n} waiting", { n: waiting })}</span>
      {last && <span className="num">{r.cars.length === 1 ? t("Lands ~{time}", { time: clock(last) }) : t("Last car lands ~{time}", { time: clock(last) })}</span>}
      {red > 0 && <span className="text-bad">{red === 1 ? t("1 car red") : t("{n} cars red", { n: red })}</span>}
    </p>
  );
}

/** When the next car leaves and lands; null while no end time is known. */
function nextText(n: NextCarLanding): string | null {
  if (n.leaves === null) return null;
  if (n.at === null || n.late === null) return t("Next car leaves ~{time}; no landing time while a car below it is red", { time: clock(n.leaves) });
  return clock(n.late) !== clock(n.at)
    ? t("Next car leaves ~{leaves}, lands ~{at}, by {late}", { leaves: clock(n.leaves), at: clock(n.at), late: clock(n.late) })
    : t("Next car leaves ~{leaves}, lands ~{at}", { leaves: clock(n.leaves), at: clock(n.at) });
}

function Member({ e, number, repo }: { e: QueueEntryShape | undefined; number: number; repo: string }) {
  return (
    <li className="py-1">
      <ItemRef repo={repo} number={number} kind="pr" state={e ? stateOf(e.githubState) : "open"} draft={e?.draft} title={e?.title} github={false} />
      {e?.redMain && <Badge tone="warn" className="ml-6 mt-1">{t("red main")}</Badge>}
      {e?.refused && <p className="pl-6 text-sm text-warn">{e.refused}</p>}
    </li>
  );
}

/** A car on the stack: a dot on the rail, its number, phase and integration PR, then its PRs in build order. */
function Car({ c, repo, byNumber, now }: { c: QueueCarShape; repo: string; byNumber: Map<number, QueueEntryShape>; now: number }) {
  const l = c.lands;
  return (
    <li className={cn("relative pb-4 pl-6 last:pb-0", RAIL)}>
      <span aria-hidden className={cn("absolute left-0 top-1 size-3 rounded-full border-2", DOT[c.phase])} />
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1 text-sm">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-semibold">{t("Car {n}", { n: c.index })}</span>
          {c.pr !== null && c.prUrl && <TextLink href={c.prUrl} className="code text-xs" aria-label={t("Integration PR #{n} on GitHub", { n: c.pr })}>(#{c.pr})</TextLink>}
          <Badge tone={PHASE_TONE[c.phase]}>{phaseText(c, now)}</Badge>
        </span>
        {l ? <Landing l={l} now={now} /> : <span className="ml-auto text-xs text-ink/70">{RED.has(c.phase) ? t("Does not land as it is") : t("Built on a red car; does not land as it is")}</span>}
      </div>
      {l && <LandingBar c={c} l={l} now={now} />}
      <CarDetail c={c} now={now} line={l ? viaLine(l) : undefined} />
      {c.members.length > 0 && <ul aria-label={t("PRs in car {n}", { n: c.index })} className="mt-1">{c.members.map((n) => <Member key={n} e={byNumber.get(n)} number={n} repo={repo} />)}</ul>}
    </li>
  );
}

export function MergeTrain({ r }: { r: Repo }) {
  const now = useNow(60_000);
  const byNumber = new Map(r.entries.map((e) => [e.item.number, e] as const));
  const inCar = new Set(r.cars.flatMap((c) => c.members));
  const waiting = r.entries.filter((e) => !inCar.has(e.item.number));
  const running = r.cars.filter((c) => c.ciEndsAt !== null).length;
  return (
    <div className="flex flex-col gap-4">
      <Summary r={r} waiting={waiting.length} />
      {/* The default branch first, then the cars from the one that lands next: each is built on the one above it. */}
      <ol aria-label={t("Cars")} className="relative">
        <li className={cn("relative flex items-center gap-2 pb-4 pl-6 text-sm text-ink/70", r.cars.length > 0 && RAIL)}>
          <span aria-hidden className="absolute left-0 top-1 size-3 rounded-full border-2 border-ink/60 bg-panel" />
          <GitBranchIcon aria-hidden weight="bold" />
          <span>{t("Default branch")}</span>
        </li>
        {r.cars.map((c) => <Car key={c.id} c={c} repo={r.repo} byNumber={byNumber} now={now} />)}
        {r.cars.length === 0 && <li className="pl-6 text-sm text-ink/60">{t("No car running.")}</li>}
      </ol>

      {waiting.length > 0 && (
        <div>
          <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="font-semibold">{t("Waiting")}</span>
            <span className="num text-xs text-ink/50">{waiting.length}</span>
            {r.wait && <span className="text-ink/70">{waitText(r.wait, running)}</span>}
          </h3>
          {r.next && nextText(r.next) && <p className="num text-sm text-ink/70">{nextText(r.next)}</p>}
          <ul className="mt-1">{waiting.map((e) => <Member key={e.item.number} e={e} number={e.item.number} repo={r.repo} />)}</ul>
        </div>
      )}

      {r.ejected.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold">{t("Ejected")}</h3>
          <RowList className="mt-1">{r.ejected.map((x) => (
            <li key={x.item.number} className="flex flex-col gap-0.5 px-3 py-2">
              <ItemRef repo={x.item.repo} number={x.item.number} kind="pr" title={x.title} github={false} />
              <p className="pl-6 text-sm text-ink/70">{x.reason ?? t("Its car failed")} · <span className="num">{at(x.at, now)}</span></p>
            </li>
          ))}</RowList>
        </div>
      )}

      {r.landed.length > 0 && (
        <div>
          <h3 className="text-sm font-semibold">{t("Landed")}</h3>
          <RowList className="mt-1">{r.landed.map((c) => (
            <li key={c.id} className="flex flex-col gap-1 px-3 py-2">
              <p className="flex flex-wrap items-center gap-x-2 text-sm text-ink/70">
                <span className="num">{at(c.at, now)}</span>
                {c.pr !== null && c.prUrl && <TextLink href={c.prUrl} className="code text-xs" aria-label={t("Integration PR #{n} on GitHub", { n: c.pr })}>PR #{c.pr}</TextLink>}
              </p>
              <ul>{c.members.map((m) => (
                <li key={m.item.number} className="py-0.5"><ItemRef repo={m.item.repo} number={m.item.number} kind="pr" state="merged" title={m.title} github={false} /></li>
              ))}</ul>
              {c.feed.length > 0 && (
                <DisclosurePanel title={t("Timeline")} className="mt-1 border-0 bg-transparent">
                  <div className="px-1 py-2"><Feed feed={c.feed} label={t("Timeline of the landed car")} /></div>
                </DisclosurePanel>
              )}
            </li>
          ))}</RowList>
        </div>
      )}
    </div>
  );
}
