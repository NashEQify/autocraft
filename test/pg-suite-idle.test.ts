// A test's event loop may empty for a moment while it waits (an unref'd timer beside a promise that holds no handle). On
// Postgres (test/pg-suite.ts) its databases must outlive that moment: they are dropped only when the process exits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connectDb } from "./helpers/raw-db.ts";

test("a test's database survives a moment in which its event loop is empty", async () => {
  const db = await connectDb(":memory:");
  try {
    await db.script("CREATE TABLE idle_probe (v TEXT NOT NULL); INSERT INTO idle_probe (v) VALUES ('kept');");
    // Nothing holds the loop open while this waits: the timer is unref'd and the other promise has no handle.
    await Promise.race([new Promise<void>((r) => setTimeout(r, 0).unref()), new Promise<never>(() => {})]);
    // A ref'd wait, long enough for a drop started in that moment to finish, so a regression fails every time.
    await sleep(1000);
    assert.deepEqual(await db.prepare("SELECT v FROM idle_probe").all(), [{ v: "kept" }]);
  } finally {
    await db.close();
  }
});
