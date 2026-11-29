// Once, at the release where a push GitHub refuses for changing CI workflow files without the Workflows permission is a hold that the
// permission's grant ends (src/fixup/push-error.ts, grantFixes): the fix-up and conflict-merge rows older code stored for such a refusal
// as a failed or refused try (the conflict step read GitHub's "[remote rejected]" as a moved branch) become superseded, so the step runs
// again, and a refusal that is still there is held as push-denied. The row does not keep GitHub's words; the failed push's audit row
// does: a row is one of these when a failed `fixup-push` or `conflict-push` audit row of the same PR, from the same head and within
// PUSH_ROW_MS of the row, quotes the refusal. One `workflows-refusals-superseded` audit row counts the rows.
// Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts); the
// WORKFLOWS_REFUSALS_DONE marker makes a second run change nothing.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { WORKFLOWS_REFUSAL } from "../core/rules.ts";
import { MIGRATION_LOGIN } from "./switch-off-unapproved.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const WORKFLOWS_REFUSALS_VERSION = 1;
export const WORKFLOWS_REFUSALS_DONE = "workflows_refusals_done";
/** The step records its row in the same moment as the push's audit row. */
const PUSH_ROW_MS = 5_000;

const AUDIT_SQL = "SELECT at, action, target, details FROM audit WHERE action IN ('fixup-push', 'conflict-push') AND details LIKE '%refusing to allow%'";
const TABLES = { "fixup-push": "fixups", "conflict-push": "conflict_merges" } as const;
const rowsSql = (table: string): string => `SELECT rowid AS id, repo, number, from_head, created_at FROM ${table} WHERE state IN ('failed', 'refused')`;

type AuditRow = { at: string; action: string; target: string | null; details: string | null };
type TryRow = { id: number | string; repo: string; number: number | string; from_head: string | null; created_at: string };

/** The rowids of each table's tries that a refused push of workflow files ended, by table. */
export function refusedTries(audits: readonly AuditRow[], tries: Record<string, readonly TryRow[]>): Record<string, number[]> {
  const pushes = new Map<string, number[]>();
  for (const a of audits) {
    const table = TABLES[a.action as keyof typeof TABLES], ref = /^(.+)#(\d+)$/.exec(a.target ?? "");
    if (!table || !ref) continue;
    let d: { state?: unknown; error?: unknown; from?: unknown };
    try { d = JSON.parse(a.details ?? "") as typeof d; } catch { continue; }
    if (d.state !== "failed" || typeof d.error !== "string" || typeof d.from !== "string" || !WORKFLOWS_REFUSAL.test(d.error)) continue;
    const key = `${table}\0${ref[1]}#${ref[2]}\0${d.from}`;
    (pushes.get(key) ?? pushes.set(key, []).get(key)!).push(Date.parse(a.at));
  }
  const out: Record<string, number[]> = {};
  for (const [table, rows] of Object.entries(tries)) {
    out[table] = rows.filter((r) => (pushes.get(`${table}\0${r.repo}#${r.number}\0${r.from_head}`) ?? []).some((at) => Math.abs(Date.parse(r.created_at) - at) <= PUSH_ROW_MS)).map((r) => Number(r.id));
  }
  return out;
}

const details = (rows: number): string => JSON.stringify({ rows, why: "fix-up and conflict-merge tries that GitHub refused for changing workflow files without the Workflows permission run again" });
const total = (found: Record<string, number[]>): number => Object.values(found).reduce((n, ids) => n + ids.length, 0);
const chunks = (ids: readonly number[]): number[][] => Array.from({ length: Math.ceil(ids.length / 500) }, (_, i) => ids.slice(i * 500, i * 500 + 500));

export function workflowsRefusalsSqlite(db: DatabaseSync): void {
  if (db.prepare("SELECT 1 FROM main.settings WHERE key = ?").get(WORKFLOWS_REFUSALS_DONE)) return;
  const audits = db.prepare(AUDIT_SQL.replace(" audit ", " main.audit ")).all() as AuditRow[];
  const found = audits.length ? refusedTries(audits, Object.fromEntries(Object.values(TABLES).map((t) => [t, db.prepare(rowsSql(`main.${t}`)).all() as TryRow[]]))) : {};
  for (const [table, ids] of Object.entries(found)) {
    for (const part of chunks(ids)) db.prepare(`UPDATE main.${table} SET state = 'superseded' WHERE rowid IN (${part.map(() => "?").join(", ")})`).run(...part);
  }
  if (total(found)) db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'workflows-refusals-superseded', NULL, ?)").run(new Date().toISOString(), MIGRATION_LOGIN, details(total(found)));
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(WORKFLOWS_REFUSALS_DONE);
}

export async function workflowsRefusalsPg(client: PgClient): Promise<void> {
  if ((await client.query("SELECT 1 FROM settings WHERE key = $1", [WORKFLOWS_REFUSALS_DONE])).rows.length) return;
  const audits = (await client.query(AUDIT_SQL)).rows as AuditRow[];
  const tries: Record<string, TryRow[]> = {};
  if (audits.length) for (const t of Object.values(TABLES)) tries[t] = (await client.query(rowsSql(t))).rows as TryRow[];
  const found = audits.length ? refusedTries(audits, tries) : {};
  for (const [table, ids] of Object.entries(found)) {
    for (const part of chunks(ids)) await client.query(`UPDATE ${table} SET state = 'superseded' WHERE rowid = ANY($1::bigint[])`, [part]);
  }
  if (total(found)) await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'workflows-refusals-superseded', NULL, $3)", [new Date().toISOString(), MIGRATION_LOGIN, details(total(found))]);
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [WORKFLOWS_REFUSALS_DONE]);
}
