// The item state machine's rows (`item_status`, src/core/status): one per item of the plan cache, written by the planner in the
// transaction of the plan cache, and the counts of the state changes it saw (`item_status_moves`). Shadow: nothing decides on them yet.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { allowedMove, type StateKind } from "../../core/status/states.ts";
import type { RefKey } from "./types.ts";

const refKey = (repo: string, number: number): RefKey => `${repo}#${number}`;

/** A stored row, as the planner writes it (src/core/status/derive.ts StatusRow). */
export type ItemStatusRow = {
  repo: string; number: number; kind: "pr" | "issue"; head: string | null;
  state: string; label: string; step: string | null; on: string | null; holder: string | null;
  executor: string | null; executorId: number | null; external: string | null; externalRef: string | null; scope: string | null;
  owner: string | null; who: string | null; delivered: string | null; waitCode: string | null; flags: string | null; flagDetail: string | null;
  detail: string | null; background: string | null;
  key: string; since: string; stepSince: string | null; deadlineAt: string | null; progressAt: string | null;
};

const MAP = {
  repo: "repo", number: "number", kind: "kind", head: "head", state: "state", label: "label", step: "step", on: "on_class", holder: "holder",
  executor: "executor", executorId: "executor_id", external: "external", externalRef: "external_ref", scope: "scope", owner: "owner", who: "who",
  delivered: "delivered", waitCode: "wait_code", flags: "flags", flagDetail: "flag_detail", detail: "detail", background: "background",
  key: "key", since: "since", stepSince: "step_since", deadlineAt: "deadline_at", progressAt: "progress_at",
} as const satisfies Record<keyof ItemStatusRow, string>;
type Field = keyof typeof MAP;
const FIELDS = Object.keys(MAP) as Field[];
const COLS = FIELDS.map((f) => MAP[f]);
type Db_ = { [F in Field as (typeof MAP)[F]]: ItemStatusRow[F] };

const toRow = (r: Db_): ItemStatusRow => {
  const o = Object.fromEntries(FIELDS.map((f) => [f, r[MAP[f]]])) as ItemStatusRow;
  return { ...o, number: Number(o.number), executorId: o.executorId === null ? null : Number(o.executorId) };
};
const toDb = (r: ItemStatusRow): Db_ => Object.fromEntries(FIELDS.map((f) => [MAP[f], r[f]])) as Db_;

/** Every stored row by `repo#number`. 1 statement; joins the pass's wave. */
export async function loadItemStatus(db: Db): Promise<Map<RefKey, ItemStatusRow>> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_status").select([...COLS]), { label: "planner.loadItemStatus" }) as Db_[];
  return new Map(rows.map((r) => [refKey(r.repo, Number(r.number)), toRow(r)]));
}

/** A Working row past its state's deadline or its progress deadline at `at`, as SQL. */
const lateExpr = (eb: kx.AnyEb, at: string, p = "") => eb.and([eb(`${p}label`, "=", "Working"), eb.or([
  eb.and([eb(`${p}deadline_at`, "is not", null), eb(`${p}deadline_at`, "<", at)]), eb.and([eb(`${p}progress_at`, "is not", null), eb(`${p}progress_at`, "<", at)]),
])]);

/** Rows in `states`, of the refs, flagged, or Delayed at `lateAt`; oldest `since` first. 1 statement. */
export async function loadItemStatusRows(db: Db, f: { states?: readonly string[]; refs?: readonly (readonly [string, number])[]; flagged?: boolean; lateAt?: string }): Promise<ItemStatusRow[]> {
  if (f.states?.length === 0 || f.refs?.length === 0) return [];
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_status as s").select(COLS.map((c) => `s.${c}`))
    .where((eb: kx.AnyEb) => {
      const or = [
        ...(f.states ? [eb("s.state", "in", [...f.states])] : []),
        ...(f.refs ? [kx.refIn(db, "s", f.refs)] : []),
        ...(f.flagged ? [eb("s.flags", "is not", null)] : []),
        ...(f.lateAt ? [lateExpr(eb, f.lateAt, "s.")] : []),
      ];
      return or.length ? eb.or(or) : eb.lit(true);
    })
    .orderBy("s.since").orderBy("s.repo").orderBy("s.number"), { label: "planner.loadItemStatusRows" }) as Db_[];
  return rows.map(toRow);
}

export type StatusHealth = {
  rows: number; stalled: number; flagged: number; delayed: number; oldest: string | null;
  /** Open items of tracked repos with no row. */
  missing: number;
  /** State changes the table does not allow, since `movesSince`. */
  disallowed: number;
};

/** Stalled, flagged and Delayed rows at `at`, open tracked items with no row, and disallowed moves since `movesSince`. 3 statements in one wave. */
export async function loadStatusHealth(db: Db, at: string, movesSince: string = new Date(Date.parse(at) - 86_400_000).toISOString()): Promise<StatusHealth> {
  const q = queryDb(db);
  const k = q.k as any;
  const [r, m, d] = await db.together(() => Promise.all([
    q.get(k.selectFrom("main.item_status").select((eb: any) => [
      eb.fn.countAll().as("n"),
      eb.fn.sum(eb.case().when("state", "=", "fault").then(1).else(0).end()).as("stalled"),
      eb.fn.sum(eb.case().when("flags", "is not", null).then(1).else(0).end()).as("flagged"),
      eb.fn.sum(eb.case().when(lateExpr(eb, at)).then(1).else(0).end()).as("delayed"),
      eb.fn.min(eb.case().when(eb.or([eb("state", "=", "fault"), eb("flags", "is not", null), lateExpr(eb, at)])).then(eb.ref("since")).end()).as("oldest"),
    ]), { label: "planner.loadStatusHealth" }) as Promise<{ n: number; stalled: number | null; flagged: number | null; delayed: number | null; oldest: string | null } | undefined>,
    q.get(k.selectFrom("main.items as i").innerJoin("main.tracked_repos as t", "t.name", "i.repo").select((eb: any) => eb.fn.countAll().as("n"))
      .where("i.state", "=", "OPEN")
      .where((eb: any) => eb.not(eb.exists(eb.selectFrom("main.item_status as s").select(eb.lit(1).as("one")).whereRef("s.repo", "=", "i.repo").whereRef("s.number", "=", "i.number")))),
    { label: "planner.statusMissing" }) as Promise<{ n: number } | undefined>,
    q.get(k.selectFrom("main.item_status_moves").select((eb: any) => eb.fn.sum("n").as("n")).where("allowed", "=", 0).where("day", ">=", movesSince.slice(0, 10)),
      { label: "planner.statusMoves" }) as Promise<{ n: number | null } | undefined>,
  ]));
  return {
    rows: Number(r?.n ?? 0), stalled: Number(r?.stalled ?? 0), flagged: Number(r?.flagged ?? 0), delayed: Number(r?.delayed ?? 0), oldest: r?.oldest ?? null,
    missing: Number(m?.n ?? 0), disallowed: Number(d?.n ?? 0),
  };
}

/** The state changes counted, by day, from and to, with the last item seen making each. */
export type StatusMove = { day: string; from: string; to: string; allowed: boolean; n: number; lastRef: string; lastAt: string };

/** The counted moves from `since` (a day), newest day first, disallowed first. 1 statement. */
export async function loadStatusMoves(db: Db, since: string): Promise<StatusMove[]> {
  const q = queryDb(db);
  const rows = await q.all((q.k as any).selectFrom("main.item_status_moves").selectAll().where("day", ">=", since.slice(0, 10))
    .orderBy("day", "desc").orderBy("allowed").orderBy("n", "desc"), { label: "planner.loadStatusMoves" }) as { day: string; from_state: string; to_state: string; allowed: number; n: number; last_ref: string; last_at: string }[];
  return rows.map((r) => ({ day: r.day, from: r.from_state, to: r.to_state, allowed: Number(r.allowed) === 1, n: Number(r.n), lastRef: r.last_ref, lastAt: r.last_at }));
}

export type StatusDiff = { changed: ItemStatusRow[]; gone: RefKey[]; moves: StatusMove[] };

/** The rows that differ from the stored ones, the stored refs with no row, and the state changes among them, counted for the day of `at`. */
export function diffItemStatus(rows: readonly ItemStatusRow[], stored: ReadonlyMap<RefKey, ItemStatusRow>, at: string = new Date().toISOString()): StatusDiff {
  const seen = new Set<RefKey>(), changed: ItemStatusRow[] = [], moves = new Map<string, StatusMove>();
  for (const r of rows) {
    const k = refKey(r.repo, r.number);
    seen.add(k);
    const old = stored.get(k);
    if (old && COLS.every((c) => toDb(old)[c] === toDb(r)[c])) continue;
    changed.push(r);
    if (!old || old.state === r.state) continue;
    const mk = `${old.state}>${r.state}`, m = moves.get(mk);
    if (m) { m.n++; m.lastRef = k; }
    else moves.set(mk, { day: at.slice(0, 10), from: old.state, to: r.state, allowed: allowedMove(old.state as StateKind, r.state as StateKind), n: 1, lastRef: k, lastAt: at });
  }
  return { changed, gone: [...stored.keys()].filter((k) => !seen.has(k)), moves: [...moves.values()] };
}

/** Writes the diff; inside the caller's transaction when one is open. */
export async function saveItemStatus(db: Db, d: StatusDiff): Promise<number> {
  if (!d.changed.length && !d.gone.length) return 0;
  const q = queryDb(db);
  const k = q.k as any;
  await db.write(async () => {
    for (const part of kx.batches(d.changed)) {
      await q.run(k.insertInto("main.item_status").values(part.map(toDb))
        .onConflict((oc: any) => oc.columns(["repo", "number"]).doUpdateSet(kx.excluded(COLS.filter((c) => c !== "repo" && c !== "number")))));
    }
    const pairs = d.gone.map((g) => { const i = g.lastIndexOf("#"); return [g.slice(0, i), Number(g.slice(i + 1))] as [string, number]; });
    for (const part of kx.chunks(pairs)) await q.run(k.deleteFrom("main.item_status").where(kx.tupleIn(db, ["repo", "number"], part, ["text", "bigint"])));
    if (d.moves.length) {
      await q.run(k.insertInto("main.item_status_moves")
        .values(d.moves.map((m) => ({ day: m.day, from_state: m.from, to_state: m.to, allowed: m.allowed ? 1 : 0, n: m.n, last_ref: m.lastRef, last_at: m.lastAt })))
        .onConflict((oc: any) => oc.columns(["day", "from_state", "to_state"]).doUpdateSet((eb: any) => ({
          n: eb("main.item_status_moves.n", "+", eb.ref("excluded.n")), last_ref: eb.ref("excluded.last_ref"), last_at: eb.ref("excluded.last_at"),
        }))));
    }
  });
  return d.changed.length + d.gone.length;
}
