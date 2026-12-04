// The Merge train page's paste box (web/src/lib/pastedPrs.ts): every PR a pasted text names, each once, in any layout, and what it
// could not read or may not merge set apart.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPrs } from "../web/src/lib/pastedPrs.ts";

test("links and repo#N refs in any layout are read once each; other repos and words are set apart", () => {
  const text = `https://github.com/storytold/photocraft/pull/20076
    craft-libs#5302, https://github.com/storytold/craft-libs/pull/5302/files
    wordcraft#9 and some words`;
  const { prs, skipped } = readPrs(text, ["photocraft", "storytold/craft-libs"]);
  assert.deepEqual(prs, [{ repo: "photocraft", number: 20076 }, { repo: "storytold/craft-libs", number: 5302 }]);
  assert.equal(skipped.length, 4, "wordcraft#9 (not run by the sender), and, some, words");
  assert.ok(skipped[0]!.startsWith("wordcraft#9"));
});

test("a bare number needs the repo unless the sender runs one", () => {
  assert.deepEqual(readPrs("#12 13", ["photocraft"]).prs, [{ repo: "photocraft", number: 12 }, { repo: "photocraft", number: 13 }]);
  const two = readPrs("#12", ["photocraft", "craft-libs"]);
  assert.equal(two.prs.length, 0);
  assert.equal(two.skipped.length, 1);
});
