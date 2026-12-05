// The job workers (`job_workers`, src/jobworker/main.ts): each registers and beats into its own row, and removes it at its stop;
// today only the status command (`jobworker status`, src/jobworker/index.ts) reads them. The worker's metrics count the queued runs
// in the jobs table, and the runner does not read this table.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/** The channel a job worker listens on for jobs to claim; its poll every few seconds covers what it misses. */
export const JOBS_READY_CHANNEL = "jobs_ready";

/** A worker whose last beat is older than this is gone (its pod was killed): the next beat of any worker removes its row. */
export const JOB_WORKER_GONE_MS = 10 * 60_000;

/** A job worker's row. */
export type JobWorkerRow = {
  id: string; version: string | null; saved_version: number | null; started_at: string | null; beat_at: string | null;
  active: number | null; room: number | null; rss_mb: number | null; lag_ms: number | null; draining: boolean;
};

const COLS = ["version", "saved_version", "started_at", "beat_at", "active", "room", "rss_mb", "lag_ms", "draining"] as const;

/**
 * Writes worker `row.id`'s row (one upsert, its own row's lock), then removes the rows of workers whose beat is older than
 * JOB_WORKER_GONE_MS (one statement, those rows' locks): neither waits for anything but the rows it writes.
 */
export async function beatJobWorker(db: Db, row: JobWorkerRow): Promise<void> {
  const q = queryDb(db);
  const values = { ...row, draining: row.draining ? 1 : 0 };
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.insertInto("job_workers").values(values).onConflict((oc) => oc.column("id").doUpdateSet(kx.excluded([...COLS]))))));
  const gone = new Date(Date.parse(row.beat_at ?? new Date().toISOString()) - JOB_WORKER_GONE_MS).toISOString();
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("job_workers").where("beat_at", "<", gone).where("id", "<>", row.id))));
}

/** Removes worker `id`'s row (its stop). */
export async function removeJobWorker(db: Db, id: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 1, () => q.run(q.k.deleteFrom("job_workers").where("id", "=", id))));
}

/** Every job worker's row, by id. */
export async function loadJobWorkers(db: Db): Promise<JobWorkerRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("job_workers").select(["id", ...COLS]).orderBy("id"));
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({
    id: r.id, version: r.version, saved_version: num(r.saved_version), started_at: r.started_at, beat_at: r.beat_at,
    active: num(r.active), room: num(r.room), rss_mb: num(r.rss_mb), lag_ms: num(r.lag_ms), draining: Number(r.draining) === 1,
  }));
}

/** The queued jobs: the runs waiting for a worker to claim them. */
export async function countQueuedRuns(db: Db): Promise<number> {
  const q = queryDb(db);
  return Number((await q.get(q.k.selectFrom("jobs").select((eb) => eb.fn.countAll<number>().as("n")).where("state", "=", "queued")))?.n ?? 0);
}
