// Once: the merge trip of texturecraft, paused for the data-loss defect the post-merge review of texturecraft#854 found, is marked
// held by a person (src/postmerge/breaker.ts HELD_EVIDENCE), so it lifts only by a person's resume and not when that defect's fix has
// merged. Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// POSTMERGE_HELD_DONE marker makes a second run change nothing, and a trip that is no longer active is left alone.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const POSTMERGE_HELD_VERSION = 1;
export const POSTMERGE_HELD_DONE = "postmerge_trip_held";

const KEY = "merge:texturecraft";
const CAUSES = ["texturecraft#854", "postmerge:texturecraft#854"];
/** The hold's evidence and reason; the same words as HELD_EVIDENCE and heldReason in src/postmerge/breaker.ts. */
const HELD = "held:an operator";
const REASON = "merges held by an operator until a person resumes them";
/** TRIP_REASON_SEPARATOR in src/data/control/trips.ts. */
const SEPARATOR = "; ";

type Row = { reason: string; evidence: string };

/** The trip's new reason and evidence, or null when it is not the trip to hold or holds already. */
function held(r: Row | undefined): Row | null {
  if (!r) return null;
  let evidence: unknown;
  try { evidence = JSON.parse(r.evidence); } catch { return null; }
  if (!Array.isArray(evidence) || !evidence.some((e) => CAUSES.includes(e)) || evidence.includes(HELD)) return null;
  return { reason: `${r.reason}${SEPARATOR}${REASON}`, evidence: JSON.stringify([...evidence, HELD]) };
}

const ROW = (main: string, p: string) => `SELECT reason, evidence FROM ${main}stage_trips WHERE stage = ${p} AND active = 1`;
const DONE = (main: string) => `SELECT 1 FROM ${main}settings WHERE key = '${POSTMERGE_HELD_DONE}'`;

export function postmergeHeldSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  const next = held(db.prepare(ROW("main.", "?")).get(KEY) as Row | undefined);
  if (next) db.prepare("UPDATE main.stage_trips SET reason = ?, evidence = ? WHERE stage = ? AND active = 1").run(next.reason, next.evidence, KEY);
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(POSTMERGE_HELD_DONE);
}

export async function postmergeHeldPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  const next = held((await client.query(ROW("", "$1"), [KEY])).rows[0] as Row | undefined);
  if (next) await client.query("UPDATE stage_trips SET reason = $1, evidence = $2 WHERE stage = $3 AND active = 1", [next.reason, next.evidence, KEY]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [POSTMERGE_HELD_DONE]);
}
