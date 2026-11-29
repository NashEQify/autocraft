// Once, at the release where only a named decision makes a review unsure: the open PRs that an unsure take or take-fix review stored
// before it (sure = 0 at the current head, no decision recorded) holds on a person's question that nobody answered get a fresh Opus
// review of their current head, under the new rules.
// - The old rows keep what they say. Their history rows of those PRs get `lifted_at`, so the unsure-sticks rule (src/data/review/unsure.ts)
//   no longer reads them and the fresh review decides; the current row is copied to the history first, as every review write does.
// - The re-review is asked the way "Review again" asks it: review_state.stale_at is set to now, which makes the latest review stale.
// - One `unsure-rereview` audit row records the count.
// A PR qualifies when no person has acted on it: no workflow a person started, approved, took over or stopped, and no answered
// decision of a person; and a person's question is open on it: a live row of the automatic merge rule that nobody answered, or an
// open decision; and its repo's switch is On, since the re-review is automatic work (the switch-off migration runs first). Should a
// runner of the release before still take a mark and store an unsure review of the old rules, that row stops sticking once a review of
// the new rules exists at its head (src/data/review/unsure.ts). Runs on SQLite with backfill() (src/db.ts) and on Postgres inside migratePg's transaction (src/db/pg-triggers.ts);
// the UNSURE_REREVIEW_DONE marker makes a second run change nothing. A database that never ran a job only gets the marker.
import type { DatabaseSync } from "node:sqlite";
import type { PgClient } from "./pg-triggers.ts";
import { MIGRATION_LOGIN } from "./switch-off-unapproved.ts";

/** Part of the Postgres stamp, so a database migrated before this code reaches the migration; the marker decides whether it runs. */
export const UNSURE_REREVIEW_VERSION = 1;
export const UNSURE_REREVIEW_DONE = "unsure_rereview_done";
const RULE_STARTER = "automatic merge rule";
const WHY = "reviewed again once at the release where only a named decision makes a review unsure: the stored unsure review asked a person a question the new rules would not ask";

/** The PRs to review again, as (repo, number). `m` is the schema prefix ("main." on SQLite). */
const QUALIFYING = (m: string) => `SELECT i.repo, i.number FROM ${m}items i
  JOIN ${m}tracked_repos t ON t.name = i.repo AND t.pipeline = 1
  JOIN ${m}opus_reviews o ON o.repo = i.repo AND o.number = i.number AND o.head_oid = i.head_oid
  WHERE i.kind = 'pr' AND i.state = 'OPEN' AND o.verdict IN ('take', 'take-fix') AND o.decision IS NULL
    AND (o.sure = 0 OR EXISTS (SELECT 1 FROM ${m}opus_review_history h WHERE h.repo = i.repo AND h.number = i.number AND h.head_oid = i.head_oid
      AND h.verdict IN ('take', 'take-fix') AND h.sure = 0 AND h.decision IS NULL AND h.lifted_at IS NULL))
    AND NOT EXISTS (SELECT 1 FROM ${m}item_workflows w WHERE w.repo = i.repo AND w.number = i.number
      AND (w.started_by <> '${RULE_STARTER}' OR w.approved_by IS NOT NULL OR w.taken_by IS NOT NULL OR w.stopped_by IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM ${m}decisions d WHERE d.repo = i.repo AND d.number = i.number AND d.answer IS NOT NULL AND COALESCE(d.answered_by, '') <> 'pipeline')
    AND (EXISTS (SELECT 1 FROM ${m}item_workflows w WHERE w.repo = i.repo AND w.number = i.number AND w.started_by = '${RULE_STARTER}' AND w.state = 'recommending')
      OR EXISTS (SELECT 1 FROM ${m}decisions d WHERE d.repo = i.repo AND d.number = i.number AND d.answer IS NULL))`;
const ONE_OF = (alias: string) => `EXISTS (SELECT 1 FROM q WHERE q.repo = ${alias}.repo AND q.number = ${alias}.number)`;
const COPY = (m: string) => `INSERT INTO ${m}opus_review_history (repo, number, head_oid, at, model, mode, verdict, sure, reason, risks, fixes, summary, why, public_review, claims, blocked_by, decision, doubts, trigger, job_id)
  SELECT repo, number, head_oid, at, model, mode, verdict, sure, reason, risks, fixes, summary, why, public_review, claims, blocked_by, decision, doubts, NULL, NULL FROM ${m}opus_reviews o
  WHERE ${ONE_OF("o")} AND NOT EXISTS (SELECT 1 FROM ${m}opus_review_history h WHERE h.repo = o.repo AND h.number = o.number AND h.head_oid = o.head_oid AND h.at = o.at)`;
const LIFT = (m: string, at: string) => `UPDATE ${m}opus_review_history SET lifted_at = ${at}
  WHERE ${ONE_OF("opus_review_history")} AND verdict IN ('take', 'take-fix') AND sure = 0 AND decision IS NULL AND lifted_at IS NULL`;
const MARK = (m: string, at: string) => `INSERT INTO ${m}review_state (repo, number, stale_at) SELECT repo, number, ${at} FROM q WHERE true
  ON CONFLICT (repo, number) DO UPDATE SET stale_at = excluded.stale_at`;
const DONE = (m: string) => `SELECT 1 FROM ${m}settings WHERE key = '${UNSURE_REREVIEW_DONE}'`;
const IN_USE = (m: string) => `SELECT 1 FROM ${m}jobs LIMIT 1`;
const details = (count: number) => JSON.stringify({ count, why: WHY });

export function unsureRereviewSqlite(db: DatabaseSync): void {
  if (db.prepare(DONE("main.")).get()) return;
  if (db.prepare(IN_USE("main.")).get()) {
    const at = new Date().toISOString();
    db.exec("DROP TABLE IF EXISTS temp.q");
    db.exec(`CREATE TEMP TABLE q AS ${QUALIFYING("main.")}`);
    const count = Number((db.prepare("SELECT count(*) AS n FROM temp.q").get() as { n: number }).n);
    if (count) {
      db.exec(COPY("main."));
      db.prepare(LIFT("main.", "?")).run(at);
      db.prepare(MARK("main.", "?")).run(at);
    }
    db.prepare("INSERT INTO main.audit (at, login, action, target, details) VALUES (?, ?, 'unsure-rereview', 'all', ?)").run(at, MIGRATION_LOGIN, details(count));
    db.exec("DROP TABLE temp.q");
  }
  db.prepare("INSERT INTO main.settings (key, value) VALUES (?, '1') ON CONFLICT (key) DO NOTHING").run(UNSURE_REREVIEW_DONE);
}

export async function unsureRereviewPg(client: PgClient): Promise<void> {
  if ((await client.query(DONE(""))).rows.length) return;
  if ((await client.query(IN_USE(""))).rows.length) {
    const at = new Date().toISOString();
    await client.query("DROP TABLE IF EXISTS pg_temp.q");
    await client.query(`CREATE TEMP TABLE q ON COMMIT DROP AS ${QUALIFYING("")}`);
    const count = Number((await client.query("SELECT count(*) AS n FROM q")).rows[0]?.n ?? 0);
    if (count) {
      await client.query(COPY(""));
      await client.query(LIFT("", "$1"), [at]);
      await client.query(MARK("", "$1"), [at]);
    }
    await client.query("INSERT INTO audit (at, login, action, target, details) VALUES ($1, $2, 'unsure-rereview', 'all', $3)", [at, MIGRATION_LOGIN, details(count)]);
  }
  await client.query("INSERT INTO settings (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [UNSURE_REREVIEW_DONE]);
}
