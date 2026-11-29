// `autocraft-server status`: the item states the planner derives in shadow (item_status): each item's label, machine state and
// fields; the Stalled, flagged and Delayed rows; the state changes the table does not allow.
import { loadItemStatusRows, loadStatusHealth, loadStatusMoves, type ItemStatusRow } from "../../data/planner/index.ts";
import { openDb } from "../../db/open.ts";
import { delayed, INVARIANTS, type Invariant } from "./derive.ts";

const hm = (iso: string | null): string => (iso ? iso.slice(0, 16).replace("T", " ") : "-");

/** One row: the label a person reads (with Delayed), then the machine state and its fields. */
const line = (r: ItemStatusRow, nowMs: number): string => {
  const late = delayed(r, nowMs) ? "Delayed" : r.label;
  const fields = [
    r.step && `step=${r.step}`, r.on && `on=${r.on}`, r.holder && `holder=${r.holder}`, r.executor && `executor=${r.executor}${r.executorId ? `:${r.executorId}` : ""}`,
    r.external && `external=${r.external}${r.externalRef ? `:${r.externalRef}` : ""}`, r.scope && `scope=${r.scope}`, r.owner && `owner=${r.owner}`,
    r.who && `who=${r.who}`, r.delivered && `delivered=${r.delivered}`, r.waitCode && `wait=${r.waitCode}`, r.background && `background=${r.background}`,
  ].filter(Boolean).join(" ");
  const times = `since ${hm(r.since)}${r.stepSince ? ` | step since ${hm(r.stepSince)}` : ""}${r.deadlineAt ? ` | deadline ${hm(r.deadlineAt)}` : ""}${r.progressAt ? ` | progress by ${hm(r.progressAt)}` : ""}`;
  const flags = r.flags ? ` | flags ${r.flags.split(",").map((f) => `${f} (${INVARIANTS[f as Invariant] ?? "?"})`).join(", ")}: ${r.flagDetail ?? "-"}` : "";
  return `${late.padEnd(18)} ${r.repo}#${r.number} [${r.state}] ${fields || "-"} | ${times}${flags} | ${r.detail ?? "-"}`;
};

/** `repo#n` or `owner/repo#n`. */
const refOf = (s: string): [string, number] | null => {
  const m = /^(.+)#(\d+)$/.exec(s);
  return m ? [m[1]!, Number(m[2])] : null;
};

export const commands = {
  status: {
    summary: "status [faults|moves|<repo#n>] [--json]: the item states derived in shadow; faults lists the Stalled, flagged and Delayed rows (exit 1 when any is Stalled or flagged); moves lists the state changes of the last day",
    run: async (args: string[]) => {
      const db = await openDb();
      const json = args.includes("--json"), what = args.find((a) => !a.startsWith("--")), now = Date.now(), at = new Date(now).toISOString();
      if (what === "moves") {
        const moves = await loadStatusMoves(db, new Date(now - 86_400_000).toISOString());
        if (json) console.log(JSON.stringify(moves, null, 2));
        else for (const m of moves) console.log(`${m.day} ${m.from} -> ${m.to}: ${m.n}${m.allowed ? "" : " (not in the table)"} | last ${m.lastRef} ${hm(m.lastAt)}`);
        process.exit(0);
      }
      if (what === "faults" || what === undefined) {
        const [h, rows] = await Promise.all([loadStatusHealth(db, at), loadItemStatusRows(db, { states: ["fault"], flagged: true, lateAt: at })]);
        if (json) console.log(JSON.stringify({ ...h, rows }, null, 2));
        else {
          console.log(`item status: ${h.rows} items, ${h.stalled} stalled, ${h.flagged} flagged, ${h.delayed} delayed, ${h.missing} open items with no row, ${h.disallowed} moves not in the table today`);
          for (const r of rows) console.log(line(r, now));
        }
        process.exit(h.stalled + h.flagged > 0 ? 1 : 0);
      }
      const ref = refOf(what);
      if (!ref) { console.error("usage: status [faults|moves|<repo#n>] [--json]"); process.exit(2); }
      const rows = await loadItemStatusRows(db, { refs: [ref] });
      if (json) console.log(JSON.stringify(rows[0] ?? null, null, 2));
      else console.log(rows[0] ? line(rows[0], now) : `${what}: no status row (not in the plan cache)`);
      process.exit(rows[0] ? 0 : 1);
    },
  },
};
